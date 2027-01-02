/**
 * ads.js — Dual-Platform-Werbemodul (Google AdMob in Capacitor-Apps + Google AdSense im Web)
 *
 * Greift ausschließlich für Nutzer ohne aktive Pro-Version (!isProUser).
 * - Ist isProUser === true: sämtliche Werbe-Skripte, Banner, Interstitials und
 *   Rewarded Videos bleiben auf beiden Plattformen vollständig deaktiviert.
 * - Natives App-Build (Capacitor iOS/Android): nutzt @capacitor-community/admob
 *   für Banner, Interstitials (ab Spieltag 3, jedes 2. Mal) und Rewarded Videos (30 Min.).
 * - Web-Version (Desktop & Mobile Browser): deaktiviert Rewarded Videos und
 *   Vollbild-Interstitials und bereitet ein DSGVO-konformes Google-AdSense-Banner
 *   in #adBannerContainer vor (lädt erst nach Einwilligung und echten IDs).
 *
 * Öffentliche API (global unter window.*):
 *   - isNativeApp()
 *   - updateAdBannerVisibility(tabName)
 *   - onMatchdayCompletedAd()
 *   - showMatchdayInterstitial()
 *   - watchRewardedUnlock(featureKey)
 *   - showAdConsentForm()
 *   - hasFeatureAccess(featureKey)
 *   - getRewardUnlockRemainingMs(featureKey)
 *   - isFeatureRewardable(featureKey)
 *   - initAds()
 */
(function (global) {
  "use strict";

  /* ===== Google AdSense Platzhalter für den Web-Betrieb ===== */
  // TODO Produktivbetrieb Web: Durch echte Publisher-/Slot-ID aus deinem AdSense-Konto ersetzen.
  // Solange "XXXX" enthalten ist, wird das AdSense-Skript nicht geladen und stattdessen der
  // dezente Creme/Gold-Hinweis-Banner angezeigt.
  const ADSENSE_CLIENT_ID = "ca-pub-XXXXXXXXXXXXXXXX";
  const ADSENSE_SLOT_ID = "XXXXXXXXXX";

  /* ===== Zentrale Konfiguration ===== */
  const AD_CONFIG = {
    // TODO v1.1 (Native App): Durch echte AdMob Ad-Unit-IDs aus deinem AdMob-Konto ersetzen
    bannerAdIdIos: "ca-app-pub-3940256099942544/2934735716",       // Google Test-Banner iOS
    bannerAdIdAndroid: "ca-app-pub-3940256099942544/6300978111",   // Google Test-Banner Android
    interstitialAdIdIos: "ca-app-pub-3940256099942544/4411468910", // Google Test-Interstitial iOS
    interstitialAdIdAndroid: "ca-app-pub-3940256099942544/1033173712",
    rewardedAdIdIos: "ca-app-pub-3940256099942544/1712485313",     // Google Test-Rewarded iOS
    rewardedAdIdAndroid: "ca-app-pub-3940256099942544/5224354917",
    isTesting: true,

    // Google AdSense (Web)
    adsenseClientId: ADSENSE_CLIENT_ID,
    adsenseSlotId: ADSENSE_SLOT_ID,

    // Sichtbare Tabs für das Sticky-Banner
    bannerAllowedTabs: ["dashboard", "kader", "rekorde"],

    // Frequency Capping (nur native App): Schonfrist Spieltag 1 & 2, ab Spieltag 3 jedes 2. Mal
    interstitialStartAtMatchday: 3,
    interstitialStep: 2,

    // Rewarded Video Unlock Dauer (nur native App): 30 Minuten
    rewardUnlockDurationMs: 30 * 60 * 1000,

    // Nur diese Analyse-Bereiche dürfen in der nativen App per Rewarded Video getestet werden.
    // 2. Karriere & unbegrenzte Saisons bleiben ausschließlich der Pro-Version vorbehalten.
    rewardableFeatures: ["comparison", "transfers", "potm", "hr"]
  };

  const STORAGE_KEYS = {
    completedMatchdays: "completedMatchdaysCount",
    rewardUnlocks: "ad_reward_unlocks_v1",
    proFlag: "isProUser",
    webAdConsent: "ad_consent_granted_v1"
  };

  let __adMobInitialized = false;
  let __nativeBannerShown = false;
  let __adsenseScriptLoaded = false;
  let __adsenseMounted = false;
  let __currentBannerTab = "dashboard";
  let __rewardTimer = null;

  /* ===== Plattform-Erkennung ===== */
  function isNativeApp() {
    try {
      return Boolean(
        global.Capacitor &&
        typeof global.Capacitor.isNativePlatform === "function" &&
        global.Capacitor.isNativePlatform() === true
      );
    } catch (_e) {
      return false;
    }
  }

  /* ===== Helfer ===== */
  function _t(key, fallback, vars) {
    if (typeof global.t === "function") {
      const val = global.t(key, vars);
      if (val && val !== key) return val;
    }
    let out = fallback || key;
    if (vars && typeof vars === "object") {
      Object.keys(vars).forEach(function (k) {
        out = out.replace(new RegExp("\\{" + k + "\\}", "g"), String(vars[k]));
      });
    }
    return out;
  }

  function _isGerman() {
    try {
      const lang = typeof global.getCurrentLanguage === "function"
        ? global.getCurrentLanguage()
        : (global.localStorage ? global.localStorage.getItem("app_language") : "de");
      return String(lang || "de").toLowerCase() === "de";
    } catch (_e) {
      return true;
    }
  }

  function _isPro() {
    if (typeof global.isProUser === "boolean") return global.isProUser;
    try {
      return global.localStorage.getItem(STORAGE_KEYS.proFlag) === "true";
    } catch (_e) {
      return false;
    }
  }

  function _getNativeAdMob() {
    try {
      if (isNativeApp()) {
        return (global.Capacitor.Plugins && global.Capacitor.Plugins.AdMob) || null;
      }
    } catch (_e) {}
    return null;
  }

  function _isIos() {
    try {
      if (global.Capacitor && typeof global.Capacitor.getPlatform === "function") {
        return global.Capacitor.getPlatform() === "ios";
      }
      return /iPad|iPhone|iPod/i.test((global.navigator && global.navigator.userAgent) || "");
    } catch (_e) {
      return false;
    }
  }

  function _isAdSenseConfigured() {
    const client = String(AD_CONFIG.adsenseClientId || "").trim();
    const slot = String(AD_CONFIG.adsenseSlotId || "").trim();
    return Boolean(
      client &&
      slot &&
      client.indexOf("XXXX") === -1 &&
      slot.indexOf("XXXX") === -1
    );
  }

  function _hasWebAdConsent() {
    try {
      return global.localStorage.getItem(STORAGE_KEYS.webAdConsent) === "true";
    } catch (_e) {
      return false;
    }
  }

  function _setWebAdConsent(granted) {
    try {
      global.localStorage.setItem(STORAGE_KEYS.webAdConsent, granted ? "true" : "false");
    } catch (_e) {}
  }

  function _toast(msg, ms) {
    if (typeof global.showToast === "function") {
      global.showToast(msg, ms || 2800);
    } else {
      console.log("[Ads]", msg);
    }
  }

  function _logAnalytics(name, params) {
    if (typeof global.trackEvent === "function") {
      global.trackEvent(name, params || {});
    }
  }

  function _loadRewardUnlocks() {
    try {
      const raw = global.localStorage.getItem(STORAGE_KEYS.rewardUnlocks);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ? parsed : {};
    } catch (_e) {
      return {};
    }
  }

  function _saveRewardUnlocks(map) {
    try {
      global.localStorage.setItem(STORAGE_KEYS.rewardUnlocks, JSON.stringify(map || {}));
    } catch (_e) {}
  }

  function _getCompletedMatchdaysCount() {
    try {
      const raw = parseInt(global.localStorage.getItem(STORAGE_KEYS.completedMatchdays) || "0", 10);
      return Number.isFinite(raw) && raw >= 0 ? raw : 0;
    } catch (_e) {
      return 0;
    }
  }

  function _setCompletedMatchdaysCount(count) {
    try {
      global.localStorage.setItem(STORAGE_KEYS.completedMatchdays, String(Math.max(0, count)));
    } catch (_e) {}
  }

  function _isAnyBlockingOverlayOpen() {
    const doc = global.document;
    if (!doc) return false;
    const overlayIds = ["onboardingScreen", "dbSettingsOverlay", "stxProOverlay", "stxLegalOverlay", "legalModal", "webAdConsentOverlay"];
    for (let i = 0; i < overlayIds.length; i++) {
      const el = doc.getElementById(overlayIds[i]);
      if (el && !el.classList.contains("hide")) return true;
    }
    return false;
  }

  function _scheduleExpiryRefresh() {
    if (__rewardTimer) {
      clearTimeout(__rewardTimer);
      __rewardTimer = null;
    }
    if (!isNativeApp()) return;
    const unlocks = _loadRewardUnlocks();
    const now = Date.now();
    let soonestMs = Infinity;
    AD_CONFIG.rewardableFeatures.forEach(function (k) {
      const exp = Number(unlocks[k]) || 0;
      if (exp > now && (exp - now) < soonestMs) {
        soonestMs = exp - now;
      }
    });
    if (soonestMs < Infinity) {
      __rewardTimer = setTimeout(function () {
        if (typeof global.syncProGatesUI === "function") global.syncProGatesUI();
        _scheduleExpiryRefresh();
      }, soonestMs + 250);
    }
  }

  /* ===== Google AdSense Helfer (ausschließlich Web & nach DSGVO-Einwilligung) ===== */
  function _loadAdSenseScript() {
    if (_isPro() || isNativeApp() || !_isAdSenseConfigured() || !_hasWebAdConsent()) return false;
    if (__adsenseScriptLoaded) return true;
    const doc = global.document;
    if (!doc || !doc.head) return false;

    const existing = doc.querySelector('script[data-careerxi-adsense="1"]');
    if (existing) {
      __adsenseScriptLoaded = true;
      return true;
    }

    const script = doc.createElement("script");
    script.async = true;
    script.crossOrigin = "anonymous";
    script.dataset.careerxiAdsense = "1";
    script.src = "https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=" +
      encodeURIComponent(AD_CONFIG.adsenseClientId);
    doc.head.appendChild(script);
    __adsenseScriptLoaded = true;
    return true;
  }

  function _clearAdSenseBanner(bannerEl) {
    if (!bannerEl) return;
    bannerEl.classList.remove("has-adsense");
    const inner = bannerEl.querySelector(".ad-banner-inner");
    if (inner) {
      const ins = inner.querySelector("ins.adsbygoogle");
      if (ins && ins.parentNode) ins.parentNode.removeChild(ins);
    }
    const labelEl = bannerEl.querySelector("[data-ad-banner-text]");
    if (labelEl) {
      labelEl.style.display = "";
      labelEl.textContent = _t("ads.bannerPlaceholder", "Anzeige • Werbefrei mit Kader Pro →");
    }
    __adsenseMounted = false;
  }

  function _syncWebAdSenseBanner(bannerEl, shouldShow) {
    if (!bannerEl) return;

    // Pro-Nutzer oder ausgeblendeter Tab: AdSense nicht laden und entfernen
    if (!shouldShow || _isPro()) {
      _clearAdSenseBanner(bannerEl);
      return;
    }

    // Ohne echte AdSense-IDs oder ohne DSGVO-Einwilligung: dezenten Hinweis-Banner zeigen
    if (!_isAdSenseConfigured() || !_hasWebAdConsent()) {
      _clearAdSenseBanner(bannerEl);
      return;
    }

    // Echte AdSense-IDs + DSGVO-Einwilligung vorhanden -> Script laden & Slot einhängen
    _loadAdSenseScript();
    const inner = bannerEl.querySelector(".ad-banner-inner");
    const labelEl = bannerEl.querySelector("[data-ad-banner-text]");
    if (!inner) return;

    if (!__adsenseMounted || !inner.querySelector("ins.adsbygoogle")) {
      if (labelEl) labelEl.style.display = "none";
      const ins = global.document.createElement("ins");
      ins.className = "adsbygoogle";
      ins.style.display = "block";
      ins.style.width = "100%";
      ins.style.height = "50px";
      ins.setAttribute("data-ad-client", AD_CONFIG.adsenseClientId);
      ins.setAttribute("data-ad-slot", AD_CONFIG.adsenseSlotId);
      ins.setAttribute("data-ad-format", "auto");
      ins.setAttribute("data-full-width-responsive", "true");
      inner.appendChild(ins);
      bannerEl.classList.add("has-adsense");
      __adsenseMounted = true;
      try {
        (global.adsbygoogle = global.adsbygoogle || []).push({});
      } catch (err) {
        console.warn("[Ads] AdSense push failed:", err);
      }
    }
  }

  /* ===== Initialisierung (AdMob im nativen Build / AdSense-Vorbereitung im Web) ===== */
  async function initAds() {
    const doc = global.document;
    if (doc) {
      const bindAdTrigger = function (el) {
        if (!el || el.dataset.bound) return;
        el.dataset.bound = "1";
        el.addEventListener("click", function () {
          if (_isPro()) return;
          // Klicks auf ein aktives Live-AdSense-Banner nicht abfangen
          if (el.classList.contains("has-adsense")) return;
          if (typeof global.openStxProModal === "function") {
            global.openStxProModal("settings");
          }
        });
      };
      bindAdTrigger(doc.getElementById("adBannerContainer"));
      bindAdTrigger(doc.getElementById("adSkyscraperLeft"));
      bindAdTrigger(doc.getElementById("adSkyscraperRight"));
    }

    if (isNativeApp() && !_isPro()) {
      const AdMob = _getNativeAdMob();
      if (AdMob && !__adMobInitialized && typeof AdMob.initialize === "function") {
        try {
          await AdMob.initialize({
            requestTrackingAuthorization: true,
            initializeForTesting: AD_CONFIG.isTesting
          });
          __adMobInitialized = true;
        } catch (err) {
          console.warn("[Ads] AdMob init failed:", err);
        }
      }
    }

    _scheduleExpiryRefresh();
    updateAdBannerVisibility(__currentBannerTab);
  }

  /* ===== 1. Sticky Banner (50px über der Bottom-Navigation) ===== */
  async function updateAdBannerVisibility(tabName) {
    if (typeof tabName === "string" && tabName.trim()) {
      __currentBannerTab = tabName.trim().toLowerCase();
    }

    const doc = global.document;
    const bannerEl = doc ? doc.getElementById("adBannerContainer") : null;
    const body = doc ? doc.body : null;
    const hiddenByTab = AD_CONFIG.bannerAllowedTabs.indexOf(__currentBannerTab) === -1;
    const hiddenByOverlay = _isAnyBlockingOverlayOpen();
    const shouldShow = !_isPro() && !hiddenByTab && !hiddenByOverlay;

    if (bannerEl) {
      bannerEl.classList.toggle("hide", !shouldShow);
      bannerEl.setAttribute("aria-hidden", shouldShow ? "false" : "true");
    }

    if (body) {
      body.classList.toggle("has-ad-banner", shouldShow);
    }

    // Desktop-Skyscraper-Ads synchron zum Banner & Pro-Status steuern (nur Web >= 1280px via CSS)
    if (doc) {
      const showSky = shouldShow && !isNativeApp();
      const isDe = _isGerman();
      ["adSkyscraperLeft", "adSkyscraperRight"].forEach(function (id) {
        const skyEl = doc.getElementById(id);
        if (!skyEl) return;
        skyEl.classList.toggle("hide", !showSky);
        skyEl.setAttribute("aria-hidden", showSky ? "false" : "true");
        skyEl.setAttribute("aria-label", isDe ? "Anzeige" : "Ad");
        const badgeEl = skyEl.querySelector("[data-ad-sky-badge]");
        if (badgeEl) badgeEl.textContent = isDe ? "Anzeige" : "Ad";
        const ctaEl = skyEl.querySelector("[data-ad-sky-cta]");
        if (ctaEl && !skyEl.classList.contains("has-adsense")) {
          ctaEl.innerHTML = isDe
            ? "Werbefrei mit<strong>Kader Pro →</strong>"
            : "Ad-free with<strong>Kader Pro →</strong>";
        }
      });
    }

    if (isNativeApp()) {
      // Natives Capacitor AdMob Banner synchronisieren
      const AdMob = _getNativeAdMob();
      if (AdMob) {
        if (shouldShow && !__nativeBannerShown && typeof AdMob.showBanner === "function") {
          try {
            await AdMob.showBanner({
              adId: _isIos() ? AD_CONFIG.bannerAdIdIos : AD_CONFIG.bannerAdIdAndroid,
              adSize: "BANNER",
              position: "BOTTOM_CENTER",
              margin: 64,
              isTesting: AD_CONFIG.isTesting
            });
            __nativeBannerShown = true;
          } catch (err) {
            console.warn("[Ads] showBanner failed:", err);
          }
        } else if (!shouldShow && __nativeBannerShown) {
          try {
            if (typeof AdMob.hideBanner === "function") await AdMob.hideBanner();
            __nativeBannerShown = false;
          } catch (err) {
            console.warn("[Ads] hideBanner failed:", err);
          }
        }
      }
      if (bannerEl) {
        const labelEl = bannerEl.querySelector("[data-ad-banner-text]");
        if (labelEl) {
          labelEl.textContent = _t("ads.bannerPlaceholder", "Anzeige • Werbefrei mit Kader Pro →");
        }
      }
    } else {
      // Web-Modus: Google AdSense erst nach Consent & echten IDs einhängen, sonst Hinweis-Banner
      _syncWebAdSenseBanner(bannerEl, shouldShow);
    }

    return shouldShow;
  }

  /* ===== 2. Interstitial nach Spieltag-Abschluss (nur native App) ===== */
  async function showMatchdayInterstitial() {
    if (_isPro()) return false;
    if (!isNativeApp()) return false;

    const AdMob = _getNativeAdMob();
    if (AdMob && typeof AdMob.prepareInterstitial === "function" && typeof AdMob.showInterstitial === "function") {
      try {
        await AdMob.prepareInterstitial({
          adId: _isIos() ? AD_CONFIG.interstitialAdIdIos : AD_CONFIG.interstitialAdIdAndroid,
          isTesting: AD_CONFIG.isTesting
        });
        await AdMob.showInterstitial();
        _logAnalytics("ad_interstitial_shown", { placement: "matchday_completed" });
        return true;
      } catch (err) {
        console.warn("[Ads] Interstitial failed:", err);
        return false;
      }
    }

    return false;
  }

  function onMatchdayCompletedAd() {
    const nextCount = _getCompletedMatchdaysCount() + 1;
    _setCompletedMatchdaysCount(nextCount);

    if (_isPro()) {
      return { count: nextCount, shown: false, reason: "pro_user" };
    }

    // Im Web-Modus keine Vollbild-Interstitials nach Spieltag-Abschluss anzeigen
    if (!isNativeApp()) {
      return { count: nextCount, shown: false, reason: "web_no_interstitial" };
    }

    // Schonfrist: Spieltag 1 & 2 keine Vollbild-Werbung.
    // Ab Spieltag 3 nach jedem 2. abgeschlossenen Spieltag (3, 5, 7, ...).
    const pastGrace = nextCount >= AD_CONFIG.interstitialStartAtMatchday;
    const hitsStep = ((nextCount - AD_CONFIG.interstitialStartAtMatchday) % AD_CONFIG.interstitialStep) === 0;
    const shouldShow = pastGrace && hitsStep;

    if (!shouldShow) {
      return { count: nextCount, shown: false, reason: pastGrace ? "frequency_cap" : "grace_period" };
    }

    setTimeout(function () {
      showMatchdayInterstitial();
    }, 350);

    return { count: nextCount, shown: true, reason: "shown" };
  }

  /* ===== 3. Rewarded Video (30-Min.-Testzugang, nur native App) ===== */
  function isFeatureRewardable(featureKey) {
    if (!isNativeApp()) return false;
    return AD_CONFIG.rewardableFeatures.indexOf(featureKey) !== -1;
  }

  function getRewardUnlockRemainingMs(featureKey) {
    if (!isFeatureRewardable(featureKey)) return 0;
    const unlocks = _loadRewardUnlocks();
    const expiresAt = Number(unlocks[featureKey]) || 0;
    return Math.max(0, expiresAt - Date.now());
  }

  function hasFeatureAccess(featureKey) {
    if (_isPro()) return true;
    if (!isFeatureRewardable(featureKey)) return false;
    return getRewardUnlockRemainingMs(featureKey) > 0;
  }

  function _grantTemporaryUnlock(featureKey) {
    const unlocks = _loadRewardUnlocks();
    const expiresAt = Date.now() + AD_CONFIG.rewardUnlockDurationMs;
    unlocks[featureKey] = expiresAt;
    _saveRewardUnlocks(unlocks);
    _scheduleExpiryRefresh();
    if (typeof global.syncProGatesUI === "function") global.syncProGatesUI();
    _logAnalytics("rewarded_unlock_granted", { feature: featureKey, minutes: 30 });
    return expiresAt;
  }

  async function watchRewardedUnlock(featureKey) {
    if (_isPro()) {
      return { ok: true, reason: "already_pro" };
    }

    if (!isNativeApp()) {
      return { ok: false, reason: "web_disabled" };
    }

    if (!isFeatureRewardable(featureKey)) {
      console.warn("[Ads] Feature ist nicht per Video freischaltbar:", featureKey);
      return { ok: false, reason: "pro_only" };
    }

    const AdMob = _getNativeAdMob();
    if (AdMob && typeof AdMob.prepareRewardVideoAd === "function" && typeof AdMob.showRewardVideoAd === "function") {
      try {
        await AdMob.prepareRewardVideoAd({
          adId: _isIos() ? AD_CONFIG.rewardedAdIdIos : AD_CONFIG.rewardedAdIdAndroid,
          isTesting: AD_CONFIG.isTesting
        });
        const reward = await AdMob.showRewardVideoAd();
        if (reward) {
          const expiresAt = _grantTemporaryUnlock(featureKey);
          _toast(_t("ads.rewardGranted", "Freigeschaltet! Du kannst diesen Bereich jetzt 30 Min. testen."), 3200);
          return { ok: true, featureKey: featureKey, expiresAt: expiresAt };
        }
        return { ok: false, reason: "dismissed" };
      } catch (err) {
        console.warn("[Ads] Rewarded video failed:", err);
        _toast(_t("ads.rewardError", "Video konnte nicht geladen werden. Bitte versuche es später erneut."), 3000);
        return { ok: false, reason: "error" };
      }
    }

    return { ok: false, reason: "unavailable" };
  }

  /* ===== 4. DSGVO-Consent-Dialog (AdMob UMP in der App + Consent-Box im Web) ===== */
  function _openWebConsentDialog() {
    const doc = global.document;
    if (!doc || !doc.body) {
      return Promise.resolve({ ok: false, reason: "no_dom" });
    }
    const isDe = _isGerman();
    const currentlyGranted = _hasWebAdConsent();

    return new Promise(function (resolve) {
      let overlay = doc.getElementById("webAdConsentOverlay");
      if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);

      overlay = doc.createElement("div");
      overlay.id = "webAdConsentOverlay";
      overlay.setAttribute("role", "dialog");
      overlay.setAttribute("aria-modal", "true");
      overlay.style.cssText = [
        "position:fixed", "inset:0", "z-index:2900",
        "background:rgba(28,27,24,0.48)",
        "backdrop-filter:blur(4px)", "-webkit-backdrop-filter:blur(4px)",
        "display:flex", "align-items:center", "justify-content:center",
        "padding:20px"
      ].join(";");

      const card = doc.createElement("div");
      card.style.cssText = [
        "width:100%", "max-width:440px",
        "background:#F9F6F0", "color:#1C1B18",
        "border:1px solid #E8E1D5", "border-radius:22px",
        "padding:22px", "box-shadow:0 20px 52px rgba(28,27,24,0.24)",
        "font-family:inherit"
      ].join(";");

      const title = doc.createElement("h3");
      title.textContent = isDe ? "Werbe- & Datenschutz-Einstellungen" : "Ad & Privacy Settings";
      title.style.cssText = "margin:0 0 10px;font-size:18px;font-weight:800;color:#1C1B18;";

      const desc = doc.createElement("p");
      desc.textContent = isDe
        ? "In der kostenlosen Web-Version kann Google AdSense (Google Ireland Limited) Cookies und technische Informationen zur Auslieferung von Anzeigen verwenden. Deine Entscheidung kannst du hier jederzeit ändern. In Kader Pro bleibt sämtliche Werbung deaktiviert."
        : "In the free web version, Google AdSense (Google Ireland Limited) may use cookies and technical signals to deliver ads. You can change your choice at any time. In Kader Pro, all advertising remains disabled.";
      desc.style.cssText = "margin:0 0 14px;font-size:13.5px;line-height:1.52;color:#5E5448;";

      const status = doc.createElement("div");
      status.textContent = isDe
        ? ("Aktueller Status: " + (currentlyGranted ? "Einwilligung erteilt" : "Nicht eingewilligt"))
        : ("Current status: " + (currentlyGranted ? "Consent granted" : "Not granted"));
      status.style.cssText = [
        "display:inline-flex", "padding:5px 11px", "border-radius:999px",
        "font-size:12px", "font-weight:700", "margin-bottom:16px",
        currentlyGranted
          ? "background:rgba(62,99,77,0.12);color:#3E634D;border:1px solid rgba(62,99,77,0.28)"
          : "background:#F2EDE4;color:#5E5448;border:1px solid #E8E1D5"
      ].join(";");

      const btnRow = doc.createElement("div");
      btnRow.style.cssText = "display:flex;flex-direction:column;gap:8px;";

      const acceptBtn = doc.createElement("button");
      acceptBtn.type = "button";
      acceptBtn.textContent = isDe ? "Zustimmen & Werbung erlauben" : "Accept & allow ads";
      acceptBtn.style.cssText = "width:100%;padding:12px 16px;border:none;border-radius:12px;background:#3E634D;color:#FFFFFF;font-family:inherit;font-size:14px;font-weight:700;cursor:pointer;";

      const declineBtn = doc.createElement("button");
      declineBtn.type = "button";
      declineBtn.textContent = isDe ? "Ablehnen / Einwilligung widerrufen" : "Decline / revoke consent";
      declineBtn.style.cssText = "width:100%;padding:11px 16px;border:1px solid #E2D9CB;border-radius:12px;background:#FFFFFF;color:#1C1B18;font-family:inherit;font-size:13.5px;font-weight:700;cursor:pointer;";

      const closeBtn = doc.createElement("button");
      closeBtn.type = "button";
      closeBtn.textContent = isDe ? "Abbrechen" : "Cancel";
      closeBtn.style.cssText = "width:100%;padding:9px 14px;border:none;border-radius:12px;background:transparent;color:#7D7469;font-family:inherit;font-size:13px;font-weight:700;cursor:pointer;";

      function close(res) {
        if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
        updateAdBannerVisibility(__currentBannerTab);
        resolve(res);
      }

      acceptBtn.onclick = function () {
        _setWebAdConsent(true);
        _logAnalytics("ad_consent_updated", { native: false, granted: true });
        _toast(
          isDe
            ? (_isAdSenseConfigured()
                ? "Einwilligung gespeichert. Web-Anzeigen werden aktualisiert."
                : "Einwilligung gespeichert. Live-Anzeigen starten, sobald echte AdSense-IDs hinterlegt sind.")
            : (_isAdSenseConfigured()
                ? "Consent saved. Web ads are updating."
                : "Consent saved. Live ads will start once real AdSense IDs are configured."),
          3200
        );
        close({ ok: true, granted: true, native: false });
      };

      declineBtn.onclick = function () {
        _setWebAdConsent(false);
        _clearAdSenseBanner(doc.getElementById("adBannerContainer"));
        _logAnalytics("ad_consent_updated", { native: false, granted: false });
        _toast(
          isDe
            ? "Einwilligung widerrufen. Es werden keine AdSense-Skripte geladen."
            : "Consent revoked. No AdSense scripts will be loaded.",
          3000
        );
        close({ ok: true, granted: false, native: false });
      };

      closeBtn.onclick = function () {
        close({ ok: false, reason: "cancelled", native: false });
      };

      overlay.addEventListener("click", function (ev) {
        if (ev.target === overlay) close({ ok: false, reason: "cancelled", native: false });
      });

      btnRow.appendChild(acceptBtn);
      btnRow.appendChild(declineBtn);
      btnRow.appendChild(closeBtn);
      card.appendChild(title);
      card.appendChild(desc);
      card.appendChild(status);
      card.appendChild(btnRow);
      overlay.appendChild(card);
      doc.body.appendChild(overlay);
    });
  }

  async function showAdConsentForm() {
    if (isNativeApp()) {
      const AdMob = _getNativeAdMob();
      if (AdMob && typeof AdMob.showPrivacyOptionsForm === "function") {
        try {
          await AdMob.showPrivacyOptionsForm();
          _logAnalytics("ad_consent_form_opened", { native: true });
          return { ok: true, native: true };
        } catch (err) {
          console.warn("[Ads] Privacy options form failed:", err);
          _toast(_isGerman()
            ? "Werbe-Einstellungen konnten gerade nicht geöffnet werden."
            : "Ad settings could not be opened right now.", 3000);
          return { ok: false, reason: "error" };
        }
      }
      _toast(_isGerman()
        ? "Werbe-Einstellungen sind in der App-Store-Version verfügbar."
        : "Ad privacy settings are available in the store build.", 3000);
      return { ok: false, reason: "unavailable", native: true };
    }

    // Web-Version: DSGVO-Consent-Dialog für Google AdSense öffnen
    _logAnalytics("ad_consent_form_opened", { native: false });
    return _openWebConsentDialog();
  }

  /* ===== Exporte ===== */
  global.ADSENSE_CLIENT_ID = ADSENSE_CLIENT_ID;
  global.ADSENSE_SLOT_ID = ADSENSE_SLOT_ID;
  global.AD_CONFIG = AD_CONFIG;
  global.isNativeApp = isNativeApp;
  global.initAds = initAds;
  global.updateAdBannerVisibility = updateAdBannerVisibility;
  global.onMatchdayCompletedAd = onMatchdayCompletedAd;
  global.showMatchdayInterstitial = showMatchdayInterstitial;
  global.watchRewardedUnlock = watchRewardedUnlock;
  global.showAdConsentForm = showAdConsentForm;
  global.hasFeatureAccess = hasFeatureAccess;
  global.getRewardUnlockRemainingMs = getRewardUnlockRemainingMs;
  global.isFeatureRewardable = isFeatureRewardable;

  if (global.document && global.document.readyState === "loading") {
    global.document.addEventListener("DOMContentLoaded", initAds);
  }
})(typeof window !== "undefined" ? window : globalThis);
