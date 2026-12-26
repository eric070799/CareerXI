/**
 * ads.js — Modulares AdMob- & Freischalt-Modul (vorbereitet für @capacitor-community/admob)
 *
 * Greift ausschließlich für Nutzer ohne aktive Pro-Version (!isProUser).
 * Im normalen Browser (ohne natives Capacitor-Plugin) werden dezente
 * Creme/Gold-Testplatzhalter bzw. Simulationen angezeigt.
 *
 * Öffentliche API (global unter window.*):
 *   - updateAdBannerVisibility(tabName)
 *   - onMatchdayCompletedAd()
 *   - showMatchdayInterstitial()
 *   - watchRewardedUnlock(featureKey)
 *   - hasFeatureAccess(featureKey)
 *   - getRewardUnlockRemainingMs(featureKey)
 *   - initAds()
 */
(function (global) {
  "use strict";

  /* ===== Konfiguration ===== */
  const AD_CONFIG = {
    // TODO v1.1: Durch echte AdMob Ad-Unit-IDs aus deinem AdMob-Konto ersetzen
    bannerAdIdIos: "ca-app-pub-3940256099942544/2934735716",       // Google Test-Banner iOS
    bannerAdIdAndroid: "ca-app-pub-3940256099942544/6300978111",   // Google Test-Banner Android
    interstitialAdIdIos: "ca-app-pub-3940256099942544/4411468910", // Google Test-Interstitial iOS
    interstitialAdIdAndroid: "ca-app-pub-3940256099942544/1033173712",
    rewardedAdIdIos: "ca-app-pub-3940256099942544/1712485313",     // Google Test-Rewarded iOS
    rewardedAdIdAndroid: "ca-app-pub-3940256099942544/5224354917",
    isTesting: true,

    // Sichtbare Tabs für das 50px-Sticky-Banner
    bannerAllowedTabs: ["dashboard", "kader", "rekorde"],

    // Frequency Capping: Schonfrist für Spieltag 1 & 2, ab Spieltag 3 jedes 2. Mal (3, 5, 7, ...)
    interstitialStartAtMatchday: 3,
    interstitialStep: 2,

    // Rewarded Video Unlock Dauer: 30 Minuten
    rewardUnlockDurationMs: 30 * 60 * 1000,

    // Nur diese Analyse-Bereiche dürfen per Rewarded Video temporär getestet werden.
    // 2. Karriere (multi_career) & unbegrenzte Saisons (unlimited_seasons / season_limit)
    // bleiben ausschließlich der Pro-Version vorbehalten!
    rewardableFeatures: ["comparison", "transfers", "potm", "hr"]
  };

  const STORAGE_KEYS = {
    completedMatchdays: "completedMatchdaysCount",
    rewardUnlocks: "ad_reward_unlocks_v1",
    proFlag: "isProUser"
  };

  let __adMobInitialized = false;
  let __nativeBannerShown = false;
  let __currentBannerTab = "dashboard";
  let __rewardTimer = null;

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
      if (global.Capacitor && typeof global.Capacitor.isNativePlatform === "function" && global.Capacitor.isNativePlatform()) {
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
      return /iPad|iPhone|iPod/i.test(global.navigator && global.navigator.userAgent || "");
    } catch (_e) {
      return false;
    }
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
    const overlayIds = ["onboardingScreen", "dbSettingsOverlay", "stxProOverlay", "stxLegalOverlay", "legalModal"];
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

  /* ===== Initialisierung für @capacitor-community/admob ===== */
  async function initAds() {
    const doc = global.document;
    if (doc) {
      const bannerEl = doc.getElementById("adBannerContainer");
      if (bannerEl && !bannerEl.dataset.bound) {
        bannerEl.dataset.bound = "1";
        bannerEl.addEventListener("click", function () {
          if (_isPro()) return;
          if (typeof global.openStxProModal === "function") {
            global.openStxProModal("settings");
          }
        });
      }
    }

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
      const labelEl = bannerEl.querySelector("[data-ad-banner-text]");
      if (labelEl) {
        labelEl.textContent = _t("ads.bannerPlaceholder", "Anzeige • Werbefrei mit Kader Pro →");
      }
    }

    if (body) {
      body.classList.toggle("has-ad-banner", shouldShow);
    }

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

    return shouldShow;
  }

  /* ===== 2. Interstitial nach Spieltag-Abschluss (Frequency Capping) ===== */
  async function showMatchdayInterstitial() {
    if (_isPro()) return false;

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

    // Browser-Fallback (ohne natives AdMob-Plugin)
    console.log("[Ads] Test-Interstitial angezeigt (Spieltag abgeschlossen)");
    _logAnalytics("ad_interstitial_shown", { placement: "matchday_completed", simulated: true });
    _toast(_t("ads.interstitialTest", "Test-Anzeige nach Spieltag (in Kader Pro werbefrei)."), 3000);
    return true;
  }

  function onMatchdayCompletedAd() {
    const nextCount = _getCompletedMatchdaysCount() + 1;
    _setCompletedMatchdaysCount(nextCount);

    if (_isPro()) {
      return { count: nextCount, shown: false, reason: "pro_user" };
    }

    // Schonfrist: Spieltag 1 & 2 keine Vollbild-Werbung.
    // Ab Spieltag 3 nach jedem 2. abgeschlossenen Spieltag (3, 5, 7, ...).
    const pastGrace = nextCount >= AD_CONFIG.interstitialStartAtMatchday;
    const hitsStep = ((nextCount - AD_CONFIG.interstitialStartAtMatchday) % AD_CONFIG.interstitialStep) === 0;
    const shouldShow = pastGrace && hitsStep;

    if (!shouldShow) {
      return { count: nextCount, shown: false, reason: pastGrace ? "frequency_cap" : "grace_period" };
    }

    // Kurz verzögert nach dem erfolgreichen Speichern und der Bestätigung anzeigen
    setTimeout(function () {
      showMatchdayInterstitial();
    }, 350);

    return { count: nextCount, shown: true, reason: "shown" };
  }

  /* ===== 3. Rewarded Video (30-Min.-Testzugang) & Feature-Zugriff ===== */
  function isFeatureRewardable(featureKey) {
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
    // Multi-Save (2. Karriere), unbegrenzte Saisons & Backup sind exklusiv Pro!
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
    if (!isFeatureRewardable(featureKey)) {
      console.warn("[Ads] Feature ist nicht per Video freischaltbar:", featureKey);
      return { ok: false, reason: "pro_only" };
    }

    if (_isPro()) {
      return { ok: true, reason: "already_pro" };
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

    // Browser-Fallback: simuliert ein erfolgreich abgeschlossenes Rewarded Video
    console.log("[Ads] Test-Rewarded-Video abgeschlossen für:", featureKey);
    const expiresAt = _grantTemporaryUnlock(featureKey);
    _toast(_t("ads.rewardGranted", "Freigeschaltet! Du kannst diesen Bereich jetzt 30 Min. testen."), 3200);
    return { ok: true, featureKey: featureKey, expiresAt: expiresAt, simulated: true };
  }

  /* ===== 4. Consent-Widerruf / Werbe-Einstellungen (@capacitor-community/admob UMP) ===== */
  async function showAdConsentForm() {
    const isDe = (typeof global.getCurrentLanguage === "function"
      ? global.getCurrentLanguage()
      : (global.localStorage ? global.localStorage.getItem("app_language") : "de")) === "de";

    const AdMob = _getNativeAdMob();
    if (AdMob && typeof AdMob.showPrivacyOptionsForm === "function") {
      try {
        await AdMob.showPrivacyOptionsForm();
        _logAnalytics("ad_consent_form_opened", { native: true });
        return { ok: true, native: true };
      } catch (err) {
        console.warn("[Ads] Privacy options form failed:", err);
        _toast(isDe
          ? "Werbe-Einstellungen konnten gerade nicht geöffnet werden."
          : "Ad settings could not be opened right now.", 3000);
        return { ok: false, reason: "error" };
      }
    }

    // Browser-Fallback (noch kein natives Capacitor-AdMob-Plugin aktiv)
    console.log("[Ads] showAdConsentForm() (Browser-Vorschau)");
    _logAnalytics("ad_consent_form_opened", { native: false });
    _toast(isDe
      ? "Werbe-Einstellungen sind in der App-Store-Version verfügbar. Aktuell werden keine personalisierten Werbe-IDs verarbeitet."
      : "Ad privacy settings are available in the store build. No personalized advertising IDs are currently processed.", 3400);
    return { ok: true, simulated: true };
  }

  /* ===== Exporte ===== */
  global.AD_CONFIG = AD_CONFIG;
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
