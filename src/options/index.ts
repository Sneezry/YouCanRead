import { applyI18nToDocument, t } from "../shared/i18n.js";
import {
  formatContextMenuTitle,
  getTargetLanguage,
  getTargetLanguageLabel,
  TARGET_LANGUAGES
} from "../shared/languages.js";
import {
  CACHE_SIZE_PRESETS_MB,
  formatCacheBytes,
  getPersistentCache,
  normalizeCacheMaxSizeMb
} from "../shared/persistentCache.js";
import { BackgroundTransportError, sendRuntimeMessage } from "../shared/runtimeMessaging.js";
import {
  clearAllSessionTranslationCaches,
  DEFAULT_SETTINGS,
  getDeviceFlowState,
  getSettings,
  saveSettings,
  SETTINGS_KEY
} from "../shared/storage.js";
import {
  clearTokenUsageStore,
  formatCompactTokens,
  formatExactTokens,
  getTokenUsageStore,
  TOKEN_USAGE_STORAGE_KEY
} from "../shared/tokenStats.js";
import {
  getStyleCacheBehaviorHint,
  getStyleCacheBehaviorLabel,
  getTranslationStyleHint,
  getTranslationStyleLabel,
  normalizeStyleCacheBehavior,
  normalizeTranslationStyle,
  STYLE_CACHE_BEHAVIORS,
  TRANSLATION_STYLES
} from "../shared/translationStyle.js";
import { playTranslationSound } from "../shared/translationSound.js";
import type {
  BackgroundRequest,
  CacheDomainsSnapshot,
  DeviceFlowState,
  DomainCacheSummary,
  ExtensionSettings,
  PersistentCacheStats,
  StyleCacheBehavior,
  TokenUsageStore,
  TranslationStyle
} from "../shared/types.js";
import {
  applyAuthUiToElements,
  DEFAULT_VERIFICATION_URI,
  formatRemainingDeviceTime,
  getExpiredDeviceCodeMessage,
  resolveAuthUiViewModel,
  type AuthUiElements,
  type AuthUiPhase,
  type AvatarLoadState
} from "./authUi.js";

const menuPreviewEl = document.getElementById("menu-preview") as HTMLSpanElement;

const authStageEl = document.getElementById("auth-stage") as HTMLDivElement;
const authLoadingEl = document.getElementById("auth-loading") as HTMLDivElement;
const authSignedOutEl = document.getElementById("auth-signed-out") as HTMLDivElement;
const authDeviceFlowEl = document.getElementById("auth-device-flow") as HTMLDivElement;
const authSignedInEl = document.getElementById("auth-signed-in") as HTMLDivElement;
const authErrorEl = document.getElementById("auth-error") as HTMLParagraphElement;

const btnLoginEl = document.getElementById("btn-github-login") as HTMLButtonElement;
const btnLoginLabelEl = document.getElementById("btn-github-login-label") as HTMLSpanElement;
const btnOpenVerifyEl = document.getElementById("btn-open-verify") as HTMLButtonElement;
const btnCancelLoginEl = document.getElementById("btn-cancel-login") as HTMLButtonElement;
const btnLogoutEl = document.getElementById("btn-github-logout") as HTMLButtonElement;

const deviceCodeEl = document.getElementById("device-code") as HTMLElement;
const deviceExpiryEl = document.getElementById("device-expiry") as HTMLSpanElement;
const deviceStatusEl = document.getElementById("device-status") as HTMLParagraphElement;

const userAvatarEl = document.getElementById("user-avatar") as HTMLImageElement;
const userAvatarFallbackEl = document.getElementById("user-avatar-fallback") as HTMLSpanElement;
const userNameEl = document.getElementById("user-name") as HTMLSpanElement;
const userProviderEl = document.getElementById("user-provider") as HTMLSpanElement;

const authUiElements: AuthUiElements = {
  authStageEl,
  authLoadingEl,
  authSignedOutEl,
  authDeviceFlowEl,
  authSignedInEl,
  authErrorEl,
  deviceCodeEl,
  deviceExpiryEl,
  deviceStatusEl,
  userAvatarEl,
  userAvatarFallbackEl,
  userNameEl,
  userProviderEl
};

const selectModelEl = document.getElementById("select-model") as HTMLSelectElement;
const btnRefreshModelsEl = document.getElementById("btn-refresh-models") as HTMLButtonElement;
const modelStatusEl = document.getElementById("model-status") as HTMLParagraphElement;

const selectLanguageEl = document.getElementById("select-language") as HTMLSelectElement;
const languageStatusEl = document.getElementById("language-status") as HTMLParagraphElement;

const selectStyleEl = document.getElementById("select-style") as HTMLSelectElement;
const styleHintEl = document.getElementById("style-hint") as HTMLSpanElement;
const styleStatusEl = document.getElementById("style-status") as HTMLParagraphElement;

const selectStyleCacheBehaviorEl = document.getElementById(
  "select-style-cache-behavior"
) as HTMLSelectElement;
const styleCacheBehaviorHintEl = document.getElementById(
  "style-cache-behavior-hint"
) as HTMLSpanElement;
const styleCacheBehaviorStatusEl = document.getElementById(
  "style-cache-behavior-status"
) as HTMLParagraphElement;

const soundControls = (["completion", "progress"] as const).map((sound) => ({
  sound,
  setting: `${sound}SoundEnabled` as const,
  toggle: document.getElementById(`${sound}-sound`) as HTMLInputElement,
  preview: document.getElementById(`preview-${sound}-sound`) as HTMLButtonElement,
  status: document.getElementById(`${sound}-sound-status`) as HTMLParagraphElement
}));

const selectCacheLimitEl = document.getElementById("select-cache-limit") as HTMLSelectElement;
const cacheUsageSummaryEl = document.getElementById("cache-usage-summary") as HTMLSpanElement;
const cacheStatusEl = document.getElementById("cache-status") as HTMLParagraphElement;

const cacheSitesSummaryEl = document.getElementById("cache-sites-summary") as HTMLSpanElement;

const usageSummaryEl = document.getElementById("usage-summary") as HTMLSpanElement;

let currentVerificationUri = DEFAULT_VERIFICATION_URI;
let currentUserCode = "";
let currentAuthPhase: AuthUiPhase = "loading";
let currentDeviceState: DeviceFlowState = { status: "idle" };
let lastRenderedSettings: ExtensionSettings | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollGeneration = 0;
let expiryTimer: ReturnType<typeof setInterval> | null = null;
const avatarState: AvatarLoadState = { failedUrl: "" };
let cacheEnabled = true;

userAvatarEl.addEventListener("error", () => {
  if (currentAuthPhase !== "signed-in") return;
  const failedSrc = userAvatarEl.getAttribute("src") || "";
  if (failedSrc) {
    avatarState.failedUrl = failedSrc;
  }
  userAvatarEl.removeAttribute("src");
  userAvatarEl.alt = "";
  userAvatarEl.hidden = true;
  userAvatarFallbackEl.hidden = false;
});

userAvatarEl.addEventListener("load", () => {
  const loadedSrc = userAvatarEl.getAttribute("src") || "";
  if (loadedSrc && avatarState.failedUrl === loadedSrc) {
    avatarState.failedUrl = "";
  }
});

async function callBackground<T>(req: BackgroundRequest): Promise<T> {
  try {
    return await sendRuntimeMessage<T>(req);
  } catch (error) {
    if (error instanceof BackgroundTransportError) {
      // Fallback directly to chrome.storage if the MV3 Service Worker is temporarily wedged
      // so the options UI remains responsive for settings & usage inspection.
      switch (req.type) {
        case "GET_SETTINGS":
          return (await getSettings()) as unknown as T;
        case "GET_DEVICE_FLOW_STATE":
          return (await getDeviceFlowState()) as unknown as T;
        case "GET_TOKEN_USAGE":
          return (await getTokenUsageStore()) as unknown as T;
        case "CLEAR_TOKEN_USAGE":
          return (await clearTokenUsageStore()) as unknown as T;
        case "SET_MODEL":
          return (await saveSettings({ selectedModel: req.modelId })) as unknown as T;
        case "SET_TARGET_LANGUAGE": {
          const lang = getTargetLanguage(req.languageCode);
          const next = await saveSettings({ targetLanguage: lang.code });
          try {
            await chrome.contextMenus?.update("youcanread-translate-page", {
              title: formatContextMenuTitle(lang.code)
            });
          } catch {
            // Context menu sync will catch up once SW restarts
          }
          return next as unknown as T;
        }
        case "SET_TRANSLATION_STYLE": {
          const style = normalizeTranslationStyle(req.style);
          return (await saveSettings({ translationStyle: style })) as unknown as T;
        }
        case "SET_STYLE_CACHE_BEHAVIOR": {
          const behavior = normalizeStyleCacheBehavior(req.behavior);
          return (await saveSettings({ styleCacheBehavior: behavior })) as unknown as T;
        }
        case "GET_CACHE_STATS": {
          const s = await getSettings();
          return (await getPersistentCache().getStats(s.cacheMaxSizeMb)) as unknown as T;
        }
        case "GET_CACHE_DOMAINS": {
          const s = await getSettings();
          const persistent = getPersistentCache();
          const [stats, domains] = await Promise.all([
            persistent.getStats(s.cacheMaxSizeMb),
            persistent.listDomains()
          ]);
          return { stats, domains } as unknown as T;
        }
        case "SET_CACHE_MAX_SIZE_MB": {
          const limitMb = normalizeCacheMaxSizeMb(req.maxSizeMb);
          const next = await saveSettings({ cacheMaxSizeMb: limitMb });
          if (limitMb === 0) {
            await clearAllSessionTranslationCaches();
          }
          const stats = await getPersistentCache().enforceLimit(next.cacheMaxSizeMb);
          return { settings: next, stats } as unknown as T;
        }
        default:
          break;
      }
    }
    throw error;
  }
}

function showStatus(
  el: HTMLParagraphElement,
  message: string,
  tone: "muted" | "ok" | "error" = "muted",
  autoHideMs = 0
): void {
  el.textContent = message;
  el.className =
    tone === "error"
      ? "ui-error"
      : tone === "ok"
        ? "ui-status ui-status--ok"
        : "ui-status";
  el.hidden = !message;
  if (autoHideMs > 0) {
    setTimeout(() => {
      if (el.textContent === message) {
        el.hidden = true;
      }
    }, autoHideMs);
  }
}

function showAuthError(message: string): void {
  authErrorEl.textContent = message;
  authErrorEl.hidden = !message;
}

function stopPollingDeviceState(): void {
  pollGeneration++;
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function stopExpiryCountdown(): void {
  if (expiryTimer) {
    clearInterval(expiryTimer);
    expiryTimer = null;
  }
}

function startExpiryCountdown(expiresAt: number | null): void {
  stopExpiryCountdown();
  if (expiresAt === null) return;

  const updateExpiry = () => {
    if (currentAuthPhase !== "device-flow") {
      stopExpiryCountdown();
      return;
    }
    const now = Date.now();
    if (now >= expiresAt) {
      stopExpiryCountdown();
      stopPollingDeviceState();
      const expiredState: DeviceFlowState = {
        status: "error",
        error: getExpiredDeviceCodeMessage()
      };
      if (lastRenderedSettings) {
        renderSettings(lastRenderedSettings, expiredState);
      }
      return;
    }
    const remainingText = formatRemainingDeviceTime(expiresAt, now);
    deviceExpiryEl.textContent = remainingText;
    deviceExpiryEl.hidden = !remainingText;
  };

  updateExpiry();
  expiryTimer = setInterval(updateExpiry, 1000);
}

function renderLanguageOptions(selectedCode: string): void {
  if (selectLanguageEl.options.length === 0) {
    for (const lang of TARGET_LANGUAGES) {
      const option = document.createElement("option");
      option.value = lang.code;
      const label = getTargetLanguageLabel(lang.code);
      option.textContent = label === lang.nativeName ? label : `${label} (${lang.nativeName})`;
      selectLanguageEl.appendChild(option);
    }
  }
  selectLanguageEl.value = selectedCode;
  menuPreviewEl.textContent = formatContextMenuTitle(selectedCode);
}

function renderStyleOptions(selectedStyle: TranslationStyle): void {
  const normalized = normalizeTranslationStyle(selectedStyle);
  if (selectStyleEl.options.length === 0) {
    for (const opt of TRANSLATION_STYLES) {
      const option = document.createElement("option");
      option.value = opt.id;
      option.textContent = getTranslationStyleLabel(opt.id);
      selectStyleEl.appendChild(option);
    }
  }
  selectStyleEl.value = normalized;
  styleHintEl.textContent = getTranslationStyleHint(normalized);
}

function renderStyleCacheBehaviorOptions(selectedBehavior: StyleCacheBehavior): void {
  const normalized = normalizeStyleCacheBehavior(selectedBehavior);
  if (selectStyleCacheBehaviorEl.options.length === 0) {
    for (const opt of STYLE_CACHE_BEHAVIORS) {
      const option = document.createElement("option");
      option.value = opt.id;
      option.textContent = getStyleCacheBehaviorLabel(opt.id);
      selectStyleCacheBehaviorEl.appendChild(option);
    }
  }
  selectStyleCacheBehaviorEl.value = normalized;
  styleCacheBehaviorHintEl.textContent = getStyleCacheBehaviorHint(normalized);
}

function renderCacheDomainsSummary(domains: DomainCacheSummary[]): void {
  const count = domains.length;
  if (!cacheEnabled && count === 0) {
    cacheSitesSummaryEl.textContent = t("optionsCacheDisabled");
  } else if (count === 0) {
    cacheSitesSummaryEl.textContent = t("optionsCacheSitesEmpty");
  } else if (count === 1) {
    cacheSitesSummaryEl.textContent = t("optionsCacheSitesCountOne");
  } else {
    cacheSitesSummaryEl.textContent = t("optionsCacheSitesCountMany", formatExactTokens(count));
  }
}

function formatCachePresetLabel(mb: number): string {
  if (mb === 0) return t("optionsCacheOff");
  if (mb === 50) return t("optionsCacheRecommended", mb);
  return `${mb} MB`;
}

function renderCacheLimitOptions(selectedMb: number): void {
  const normalized = normalizeCacheMaxSizeMb(selectedMb);
  if (selectCacheLimitEl.options.length === 0) {
    for (const preset of CACHE_SIZE_PRESETS_MB) {
      const opt = document.createElement("option");
      opt.value = String(preset);
      opt.textContent = formatCachePresetLabel(preset);
      selectCacheLimitEl.appendChild(opt);
    }
  }
  const hasOption = Array.from(selectCacheLimitEl.options).some(
    (o) => Number(o.value) === normalized
  );
  if (!hasOption) {
    const custom = document.createElement("option");
    custom.value = String(normalized);
    custom.textContent = formatCachePresetLabel(normalized);
    selectCacheLimitEl.appendChild(custom);
  }
  selectCacheLimitEl.value = String(normalized);
}

function renderCacheStats(stats: PersistentCacheStats): void {
  renderCacheLimitOptions(stats.maxSizeMb);
  cacheEnabled = stats.enabled && stats.maxBytes > 0;

  if (!cacheEnabled) {
    cacheUsageSummaryEl.textContent = t("optionsCacheDisabled");
    return;
  }

  cacheUsageSummaryEl.textContent = t("optionsCacheUsed", [
    formatCacheBytes(stats.totalBytes),
    stats.maxSizeMb
  ]);
}

async function refreshCacheStats(): Promise<void> {
  try {
    const snapshot = await callBackground<CacheDomainsSnapshot>({ type: "GET_CACHE_DOMAINS" });
    renderCacheStats(snapshot.stats);
    renderCacheDomainsSummary(snapshot.domains);
  } catch {
    // Ignore transient refresh errors
  }
}

function renderTokenUsageSummary(store: TokenUsageStore): void {
  const { totals } = store;
  const pageCount = Object.keys(store.pages).length;
  const hasData = totals.requestCount > 0 || pageCount > 0;

  if (!hasData) {
    usageSummaryEl.textContent = t("optionsUsageEmpty");
    usageSummaryEl.removeAttribute("title");
    return;
  }

  const compactTotal = formatCompactTokens(totals.totalTokens);
  usageSummaryEl.textContent =
    pageCount === 1
      ? t("optionsUsageSummaryOne", compactTotal)
      : t("optionsUsageSummaryMany", [compactTotal, formatExactTokens(pageCount)]);
  usageSummaryEl.title = `${formatExactTokens(totals.totalTokens)} tokens`;
}

async function refreshTokenUsage(): Promise<void> {
  try {
    const store = await callBackground<TokenUsageStore>({ type: "GET_TOKEN_USAGE" });
    renderTokenUsageSummary(store);
  } catch {
    // Ignore transient refresh errors
  }
}

function renderSettings(settings: ExtensionSettings, deviceState?: DeviceFlowState): void {
  lastRenderedSettings = settings;
  renderLanguageOptions(settings.targetLanguage);
  renderStyleOptions(settings.translationStyle);
  renderStyleCacheBehaviorOptions(settings.styleCacheBehavior);
  for (const { setting, toggle } of soundControls) {
    toggle.checked = settings[setting];
    toggle.disabled = false;
  }
  renderCacheLimitOptions(settings.cacheMaxSizeMb);

  const effectiveDeviceState = deviceState ?? currentDeviceState;
  const view = resolveAuthUiViewModel(settings.auth, effectiveDeviceState);
  const preserveDeviceStatus =
    view.phase === "device-flow" &&
    currentAuthPhase === "device-flow" &&
    view.userCode === currentUserCode;

  if (view.phase !== "signed-in") {
    avatarState.failedUrl = "";
  }

  currentAuthPhase = view.phase;
  currentUserCode = view.userCode;
  currentVerificationUri = view.verificationUri;

  if (view.phase === "signed-in") {
    currentDeviceState = { status: "idle" };
    stopPollingDeviceState();
    stopExpiryCountdown();
  } else if (view.phase === "device-flow") {
    currentDeviceState = {
      status: "pending",
      userCode: view.userCode,
      verificationUri: view.verificationUri,
      expiresAt: view.expiresAt ?? undefined
    };
  } else {
    currentDeviceState = view.errorMessage
      ? { status: "error", error: view.errorMessage }
      : { status: "idle" };
    stopPollingDeviceState();
    stopExpiryCountdown();
  }

  applyAuthUiToElements(authUiElements, view, avatarState, { preserveDeviceStatus });

  if (view.phase === "device-flow") {
    startExpiryCountdown(view.expiresAt);
  }

  selectModelEl.innerHTML = "";
  if (view.phase !== "signed-in") {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = t("optionsModelSignInFirst");
    selectModelEl.appendChild(opt);
    selectModelEl.disabled = true;
    btnRefreshModelsEl.disabled = true;
    return;
  }

  btnRefreshModelsEl.disabled = false;
  if (settings.cachedModels.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = t("optionsModelNoneAvailable");
    selectModelEl.appendChild(opt);
    selectModelEl.disabled = true;
    return;
  }

  selectModelEl.disabled = false;
  for (const model of settings.cachedModels) {
    const opt = document.createElement("option");
    opt.value = model.id;
    opt.textContent = model.vendor ? `${model.name} (${model.vendor})` : model.name;
    selectModelEl.appendChild(opt);
  }
  if (settings.selectedModel) {
    selectModelEl.value = settings.selectedModel;
  }
}

function startPollingDeviceState(): void {
  stopPollingDeviceState();
  const gen = pollGeneration;
  pollTimer = setInterval(() => {
    void (async () => {
      try {
        const state = await callBackground<DeviceFlowState>({ type: "GET_DEVICE_FLOW_STATE" });
        if (gen !== pollGeneration) return;
        if (state.status === "authorized" || state.status === "error" || state.status === "idle") {
          stopPollingDeviceState();
          const settledGen = pollGeneration;
          const settings = await callBackground<ExtensionSettings>({ type: "GET_SETTINGS" });
          if (settledGen !== pollGeneration) return;
          if (state.status === "authorized") {
            renderSettings(settings, { status: "idle" });
          } else {
            renderSettings(settings, state);
          }
        }
      } catch {
        // Retry on next tick
      }
    })();
  }, 1500);
}

btnLoginEl.addEventListener("click", () => {
  void (async () => {
    btnLoginEl.disabled = true;
    btnLoginLabelEl.textContent = t("optionsSigningIn");
    showAuthError("");
    try {
      const flow = await callBackground<{
        userCode: string;
        verificationUri: string;
        expiresAt: number;
      }>({ type: "START_GITHUB_LOGIN" });

      const settings = await callBackground<ExtensionSettings>({ type: "GET_SETTINGS" });
      renderSettings(settings, {
        status: "pending",
        userCode: flow.userCode,
        verificationUri: flow.verificationUri,
        expiresAt: flow.expiresAt
      });
      if (currentAuthPhase === "device-flow") {
        startPollingDeviceState();
      }
    } catch (error) {
      showAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      btnLoginEl.disabled = false;
      btnLoginLabelEl.textContent = t("optionsSignInGitHub");
    }
  })();
});

btnOpenVerifyEl.addEventListener("click", () => {
  void (async () => {
    let copied = false;
    if (currentUserCode && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(currentUserCode);
        copied = true;
      } catch {
        // Ignore clipboard failure
      }
    }
    deviceStatusEl.textContent = copied
      ? t("authDeviceStatusCopied")
      : t("authDeviceStatusOpened");
    window.open(currentVerificationUri, "_blank", "noopener,noreferrer");
  })();
});

btnCancelLoginEl.addEventListener("click", () => {
  void (async () => {
    btnCancelLoginEl.disabled = true;
    stopPollingDeviceState();
    stopExpiryCountdown();
    try {
      await callBackground({ type: "CANCEL_GITHUB_LOGIN" });
      const settings = await callBackground<ExtensionSettings>({ type: "GET_SETTINGS" });
      renderSettings(settings, { status: "idle" });
    } catch (error) {
      const fallbackSettings = lastRenderedSettings ?? DEFAULT_SETTINGS;
      renderSettings(fallbackSettings, {
        status: "error",
        error: error instanceof Error ? error.message : String(error)
      });
    } finally {
      btnCancelLoginEl.disabled = false;
    }
  })();
});

btnLogoutEl.addEventListener("click", () => {
  void (async () => {
    btnLogoutEl.disabled = true;
    stopPollingDeviceState();
    stopExpiryCountdown();
    avatarState.failedUrl = "";
    try {
      const next = await callBackground<ExtensionSettings>({ type: "LOGOUT_GITHUB" });
      renderSettings(next, { status: "idle" });
      showStatus(modelStatusEl, "");
    } catch (error) {
      showAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      btnLogoutEl.disabled = false;
    }
  })();
});

btnRefreshModelsEl.addEventListener("click", () => {
  void (async () => {
    btnRefreshModelsEl.disabled = true;
    showStatus(modelStatusEl, t("optionsModelsRefreshing"));
    try {
      const next = await callBackground<ExtensionSettings>({ type: "REFRESH_MODELS" });
      renderSettings(next);
      showStatus(
        modelStatusEl,
        next.cachedModels.length === 1
          ? t("optionsModelsUpdatedOne")
          : t("optionsModelsUpdatedMany", next.cachedModels.length),
        "ok",
        2000
      );
    } catch (error) {
      showStatus(modelStatusEl, error instanceof Error ? error.message : String(error), "error");
    } finally {
      btnRefreshModelsEl.disabled = false;
    }
  })();
});

selectModelEl.addEventListener("change", () => {
  void (async () => {
    const modelId = selectModelEl.value;
    if (!modelId) return;
    try {
      await callBackground<ExtensionSettings>({ type: "SET_MODEL", modelId });
      showStatus(modelStatusEl, "");
    } catch (error) {
      showStatus(modelStatusEl, error instanceof Error ? error.message : String(error), "error");
    }
  })();
});

selectLanguageEl.addEventListener("change", () => {
  void (async () => {
    const languageCode = selectLanguageEl.value;
    try {
      const next = await callBackground<ExtensionSettings>({
        type: "SET_TARGET_LANGUAGE",
        languageCode
      });
      menuPreviewEl.textContent = formatContextMenuTitle(next.targetLanguage);
      showStatus(languageStatusEl, "");
    } catch (error) {
      showStatus(languageStatusEl, error instanceof Error ? error.message : String(error), "error");
    }
  })();
});

selectStyleEl.addEventListener("change", () => {
  void (async () => {
    const style = normalizeTranslationStyle(selectStyleEl.value);
    styleHintEl.textContent = getTranslationStyleHint(style);
    try {
      const next = await callBackground<ExtensionSettings>({
        type: "SET_TRANSLATION_STYLE",
        style
      });
      renderStyleOptions(next.translationStyle);
      showStatus(styleStatusEl, "");
    } catch (error) {
      showStatus(styleStatusEl, error instanceof Error ? error.message : String(error), "error");
    }
  })();
});

selectStyleCacheBehaviorEl.addEventListener("change", () => {
  void (async () => {
    const behavior = normalizeStyleCacheBehavior(selectStyleCacheBehaviorEl.value);
    styleCacheBehaviorHintEl.textContent = getStyleCacheBehaviorHint(behavior);
    try {
      const next = await callBackground<ExtensionSettings>({
        type: "SET_STYLE_CACHE_BEHAVIOR",
        behavior
      });
      renderStyleCacheBehaviorOptions(next.styleCacheBehavior);
      showStatus(styleCacheBehaviorStatusEl, "");
    } catch (error) {
      showStatus(
        styleCacheBehaviorStatusEl,
        error instanceof Error ? error.message : String(error),
        "error"
      );
    }
  })();
});

for (const { sound, setting, toggle, preview, status } of soundControls) {
  preview.addEventListener("click", async () => {
    preview.disabled = true;
    showStatus(status, "");
    try {
      await playTranslationSound(sound);
    } catch (error) {
      console.warn("YouCanRead could not preview translation audio:", error);
      showStatus(status, t("optionsSoundPreviewError"), "error");
    } finally {
      preview.disabled = false;
    }
  });

  toggle.addEventListener("change", async () => {
    toggle.disabled = true;
    try {
      const next = await saveSettings({ [setting]: toggle.checked });
      toggle.checked = next[setting];
      showStatus(status, "");
    } catch (error) {
      toggle.checked = (lastRenderedSettings ?? DEFAULT_SETTINGS)[setting];
      showStatus(status, error instanceof Error ? error.message : String(error), "error");
    } finally {
      toggle.disabled = false;
    }
  });
}

selectCacheLimitEl.addEventListener("change", () => {
  void (async () => {
    const maxSizeMb = normalizeCacheMaxSizeMb(Number(selectCacheLimitEl.value));
    selectCacheLimitEl.disabled = true;
    try {
      const result = await callBackground<{
        settings: ExtensionSettings;
        stats: PersistentCacheStats;
      }>({
        type: "SET_CACHE_MAX_SIZE_MB",
        maxSizeMb
      });
      renderCacheStats(result.stats);
      await refreshCacheStats();
      showStatus(cacheStatusEl, "");
    } catch (error) {
      showStatus(
        cacheStatusEl,
        error instanceof Error ? error.message : String(error),
        "error",
        3500
      );
    } finally {
      selectCacheLimitEl.disabled = false;
    }
  })();
});

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes[TOKEN_USAGE_STORAGE_KEY]) {
    void refreshTokenUsage();
    void refreshCacheStats();
  }
  if (changes[SETTINGS_KEY]) {
    void (async () => {
      try {
        const nextSettings = await getSettings();
        const prevPhase = currentAuthPhase;
        if (nextSettings.auth?.accessToken) {
          renderSettings(nextSettings, { status: "idle" });
        } else if (prevPhase === "signed-in") {
          renderSettings(nextSettings, { status: "idle" });
          showStatus(modelStatusEl, "");
        } else {
          renderSettings(nextSettings, currentDeviceState);
        }
      } catch {
        // Ignore transient sync errors
      }
    })();
  }
});

async function init(): Promise<void> {
  applyI18nToDocument(document);
  try {
    const [settings, deviceState, usageStore, cacheSnapshot] = await Promise.all([
      callBackground<ExtensionSettings>({ type: "GET_SETTINGS" }),
      callBackground<DeviceFlowState>({ type: "GET_DEVICE_FLOW_STATE" }),
      callBackground<TokenUsageStore>({ type: "GET_TOKEN_USAGE" }),
      callBackground<CacheDomainsSnapshot>({ type: "GET_CACHE_DOMAINS" })
    ]);
    renderSettings(settings, deviceState);
    renderTokenUsageSummary(usageStore);
    renderCacheStats(cacheSnapshot.stats);
    renderCacheDomainsSummary(cacheSnapshot.domains);
    if (currentAuthPhase === "device-flow") {
      startPollingDeviceState();
    }
  } catch (error) {
    renderSettings(DEFAULT_SETTINGS, {
      status: "error",
      error: error instanceof Error ? error.message : String(error)
    });
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    void refreshCacheStats();
  }
});

void init();
