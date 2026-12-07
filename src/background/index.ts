import { t } from "../shared/i18n.js";
import {
  getTargetLanguage,
  getTargetLanguageLabel
} from "../shared/languages.js";
import {
  getPersistentCache,
  normalizeCacheMaxSizeMb,
  SLIDING_REFRESH_MIN_INTERVAL_MS
} from "../shared/persistentCache.js";
import { contextStageToProgress } from "../shared/progress.js";
import { KEEPALIVE_PORT_NAME } from "../shared/runtimeMessaging.js";
import {
  clearAllSessionTranslationCaches,
  clearSessionCachesForDomain,
  ensureInitialSettings,
  getCachedBriefFromSession,
  getDeviceFlowState,
  getMergedOriginUiIdentityCacheFromSession,
  getMergedRouteIdentityCacheFromSession,
  getMostRecentBriefFromSession,
  getOriginGlossaryFromSession,
  getOriginUiCacheFromSession,
  getOriginUiIdentityCacheFromSession,
  getRouteIdentityCacheFromSession,
  getSettings,
  mergeOriginGlossaryInSession,
  mergeOriginUiCacheInSession,
  mergeOriginUiIdentityCacheInSession,
  mergeRouteIdentityCacheInSession,
  pickDefaultModel,
  saveSettings,
  setCachedBriefInSession,
  setCachedCopilotSession,
  setDeviceFlowState
} from "../shared/storage.js";
import {
  clearTokenUsageStore,
  getTokenUsageStore,
  recordTokenUsageEvent
} from "../shared/tokenStats.js";
import {
  getFallbackTranslationStyles,
  getStyleCacheSuffix,
  normalizeStyleCacheBehavior,
  normalizeTranslationStyle
} from "../shared/translationStyle.js";
import type {
  BackgroundRequest,
  BackgroundResponse,
  ContentMessage,
  ModelOption,
  PageDigest,
  TranslationBrief,
  TranslationStyle,
  TriggerTranslationMode
} from "../shared/types.js";
import {
  extractDomainFromCacheKey,
  extractDomainFromUrl,
  extractOriginSafe,
  extractRouteSignature,
  normalizeCacheDomain
} from "../shared/urlRoute.js";
import { analyzePageContext } from "./contextAnalyzer.js";
import {
  CONTEXT_MENU_ID,
  ContextMenuController,
  resolveContextMenuMode
} from "./contextMenuController.js";
import {
  fetchAvailableModels,
  fetchGitHubUser,
  pollDeviceAccessToken,
  requestDeviceCode,
  resolveInferenceSession
} from "./githubAuth.js";
import { TabProgressTracker } from "./tabProgressTracker.js";
import { translateBatch } from "./translator.js";

const BRIEF_URL_CACHE_MAX_ENTRIES = 50;
const BRIEF_DEFERRED_TIMEOUT_MS = 90_000;
const SW_KEEPALIVE_INTERVAL_MS = 20_000;

interface CachedBriefEntry {
  brief: TranslationBrief;
  lastUsedAt: number;
}

interface BriefDeferred {
  promise: Promise<TranslationBrief | null>;
  resolve: (brief: TranslationBrief | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface SessionPageMeta {
  url: string;
  title: string;
  targetLanguage: string;
}

const sessionControllers = new Map<string, AbortController>();
const tabSessionIds = new Map<number, Set<string>>();
const sessionBriefDeferreds = new Map<string, BriefDeferred>();
const sessionPageMeta = new Map<string, SessionPageMeta>();
const briefUrlCache = new Map<string, CachedBriefEntry>();

let activeLoginAbort: AbortController | null = null;
let activeSwTasks = 0;
let swKeepaliveTimer: ReturnType<typeof setInterval> | null = null;

function pulseSwKeepalive(): void {
  try {
    if (typeof chrome !== "undefined" && typeof chrome.runtime?.getPlatformInfo === "function") {
      chrome.runtime.getPlatformInfo(() => {
        void chrome.runtime.lastError;
      });
      return;
    }
    if (typeof chrome !== "undefined" && chrome.storage?.session?.get) {
      void chrome.storage.session.get("__ycr_keepalive__").catch(() => {});
    }
  } catch {
    // Ignore keepalive pulse error
  }
}

async function withSwKeepalive<T>(task: () => Promise<T>): Promise<T> {
  activeSwTasks++;
  if (activeSwTasks === 1 && !swKeepaliveTimer) {
    swKeepaliveTimer = setInterval(pulseSwKeepalive, SW_KEEPALIVE_INTERVAL_MS);
  }
  try {
    return await task();
  } finally {
    activeSwTasks = Math.max(0, activeSwTasks - 1);
    if (activeSwTasks === 0 && swKeepaliveTimer) {
      clearInterval(swKeepaliveTimer);
      swKeepaliveTimer = null;
    }
  }
}

const tabProgressTracker = new TabProgressTracker({
  onStateChange: (tabId) => {
    void contextMenuController.syncForTab(tabId);
  }
});

const contextMenuController = new ContextMenuController({
  getTargetLanguage: async () => (await getSettings()).targetLanguage,
  getTabState: (tabId) => tabProgressTracker.getTabState(tabId)
});

function briefKey(tabId: number | undefined, sessionId: string): string {
  return `${tabId ?? "none"}:${sessionId}`;
}

function getOrCreateBriefDeferred(tabId: number | undefined, sessionId: string): BriefDeferred {
  const key = briefKey(tabId, sessionId);
  const existing = sessionBriefDeferreds.get(key);
  if (existing) return existing;

  let resolveFn!: (brief: TranslationBrief | null) => void;
  const promise = new Promise<TranslationBrief | null>((resolve) => {
    resolveFn = resolve;
  });
  const timer = setTimeout(() => {
    resolveFn(null);
    sessionBriefDeferreds.delete(key);
  }, BRIEF_DEFERRED_TIMEOUT_MS);

  const deferred: BriefDeferred = { promise, resolve: resolveFn, timer };
  sessionBriefDeferreds.set(key, deferred);
  return deferred;
}

function settleBriefDeferred(
  tabId: number | undefined,
  sessionId: string,
  brief: TranslationBrief | null
): void {
  const key = briefKey(tabId, sessionId);
  const deferred = sessionBriefDeferreds.get(key);
  if (!deferred) return;
  clearTimeout(deferred.timer);
  deferred.resolve(brief);
}

function getSessionAbortSignal(sessionId: string, tabId?: number): AbortSignal {
  let controller = sessionControllers.get(sessionId);
  if (!controller) {
    controller = new AbortController();
    sessionControllers.set(sessionId, controller);
    if (typeof tabId === "number") {
      let set = tabSessionIds.get(tabId);
      if (!set) {
        set = new Set();
        tabSessionIds.set(tabId, set);
      }
      set.add(sessionId);
    }
  }
  return controller.signal;
}

function abortSession(sessionId: string): void {
  const controller = sessionControllers.get(sessionId);
  if (controller) {
    controller.abort();
    sessionControllers.delete(sessionId);
  }
  sessionPageMeta.delete(sessionId);
  for (const [key, deferred] of sessionBriefDeferreds) {
    if (key.endsWith(`:${sessionId}`)) {
      clearTimeout(deferred.timer);
      deferred.resolve(null);
      sessionBriefDeferreds.delete(key);
    }
  }
  void tabProgressTracker.clearSession(sessionId);
}

function rememberSessionPageMeta(sessionId: string, meta: SessionPageMeta): void {
  if (!sessionId || !meta.url) return;
  sessionPageMeta.delete(sessionId);
  sessionPageMeta.set(sessionId, meta);
  if (sessionPageMeta.size > 100) {
    const oldest = sessionPageMeta.keys().next().value;
    if (oldest) sessionPageMeta.delete(oldest);
  }
}

function abortTabSessions(tabId: number): void {
  const sessions = tabSessionIds.get(tabId);
  if (sessions) {
    for (const sid of sessions) {
      abortSession(sid);
    }
    tabSessionIds.delete(tabId);
  }
  void tabProgressTracker.clearTab(tabId);
}

function buildUiCacheKey(
  origin: string,
  targetLanguage: string,
  modelId: string,
  translationStyle?: TranslationStyle
): string | null {
  const safeOrigin = extractOriginSafe(origin);
  if (!safeOrigin) return null;
  return `${safeOrigin}::${targetLanguage}::${modelId || "default"}${getStyleCacheSuffix(translationStyle)}`;
}

function buildRouteIdentityScopeKey(
  routeKey: string,
  targetLanguage: string,
  modelId: string,
  translationStyle?: TranslationStyle
): string | null {
  const trimmed = routeKey.trim();
  if (!trimmed) return null;
  return `${trimmed}::${targetLanguage}::${modelId || "default"}${getStyleCacheSuffix(translationStyle)}`;
}

async function sendTabMessageWithInjection(tabId: number, message: ContentMessage): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, message);
    return;
  } catch {
    // Tab may have been open before the extension loaded; inject content script into all frames
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["content.js"]
    });
    await chrome.tabs.sendMessage(tabId, message);
  }
}

function resolveSelectedModel(
  selectedModelId: string,
  cachedModels: ModelOption[],
  provider: "copilot" | "github-models"
): ModelOption {
  const found = cachedModels.find((m) => m.id === selectedModelId);
  if (found) return found;
  const fallbackId = selectedModelId || pickDefaultModel(cachedModels) || "gpt-4.1";
  return {
    id: fallbackId,
    name: fallbackId,
    provider,
    endpoint: "chat-completions",
    supportsTools: true
  };
}

async function startTabTranslation(
  tabId: number,
  options: { mode: TriggerTranslationMode; openOptionsOnAuthMissing: boolean }
): Promise<{ ok: true } | { ok: false; error: string }> {
  const settings = await getSettings();

  if (!settings.auth?.accessToken) {
    if (options.openOptionsOnAuthMissing) {
      await chrome.runtime.openOptionsPage();
      void tabProgressTracker.report({
        tabId,
        sessionId: `auth_missing_${Date.now()}`,
        status: "error",
        message: t("errorLoginRequired")
      });
    }
    return { ok: false, error: t("errorLoginRequired") };
  }

  let selectedModel = settings.selectedModel;
  if (!selectedModel) {
    try {
      const { models, session } = await fetchAvailableModels(settings.auth);
      selectedModel = pickDefaultModel(models);
      await saveSettings({
        auth: {
          ...settings.auth,
          provider: session.provider,
          apiBaseUrl: session.apiBaseUrl
        },
        cachedModels: models,
        selectedModel
      });
    } catch {
      if (options.openOptionsOnAuthMissing) {
        await chrome.runtime.openOptionsPage();
      }
      void tabProgressTracker.report({
        tabId,
        sessionId: `model_missing_${Date.now()}`,
        status: "error",
        message: t("errorModelRequired")
      });
      return { ok: false, error: t("errorModelRequired") };
    }
  }

  if (!selectedModel) {
    if (options.openOptionsOnAuthMissing) {
      await chrome.runtime.openOptionsPage();
    }
    return { ok: false, error: t("errorModelRequired") };
  }

  const targetLang = getTargetLanguage(settings.targetLanguage);
  const sessionId =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `sess_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  getOrCreateBriefDeferred(tabId, sessionId);

  try {
    await sendTabMessageWithInjection(tabId, {
      type: "TRIGGER_PAGE_TRANSLATION",
      targetLanguage: targetLang.code,
      targetLanguageLabel: getTargetLanguageLabel(targetLang.code),
      modelId: selectedModel,
      translationStyle: settings.translationStyle,
      styleCacheBehavior: settings.styleCacheBehavior,
      sessionId,
      mode: options.mode
    });
    return { ok: true };
  } catch {
    settleBriefDeferred(tabId, sessionId, null);
    // Restricted browser pages (chrome://, edge://, chrome web store) cannot run content scripts
    return { ok: false, error: t("errorUnsupportedPage") };
  }
}

async function handleContextMenuClick(tab?: chrome.tabs.Tab): Promise<void> {
  if (!tab?.id) return;
  const tabId = tab.id;
  const tabState = await tabProgressTracker.getTabState(tabId);
  const mode = resolveContextMenuMode(tabState);

  if (mode === "view-original") {
    abortTabSessions(tabId);
    await chrome.tabs
      .sendMessage(tabId, { type: "RESTORE_PAGE_ORIGINAL" } as ContentMessage)
      .catch(() => {});
    return;
  }

  if (mode === "cancel") {
    abortTabSessions(tabId);
    await chrome.tabs
      .sendMessage(tabId, { type: "CANCEL_PAGE_TRANSLATION" } as ContentMessage)
      .catch(() => {});
    return;
  }

  await startTabTranslation(tabId, {
    mode: "toggle",
    openOptionsOnAuthMissing: true
  });
}

async function startGitHubLoginFlow(): Promise<{
  userCode: string;
  verificationUri: string;
  expiresAt: number;
}> {
  if (activeLoginAbort) {
    activeLoginAbort.abort();
    activeLoginAbort = null;
  }

  const device = await requestDeviceCode();
  const expiresAt = Date.now() + device.expiresIn * 1000;

  await setDeviceFlowState({
    status: "pending",
    userCode: device.userCode,
    verificationUri: device.verificationUri,
    expiresAt
  });

  const controller = new AbortController();
  activeLoginAbort = controller;

  void withSwKeepalive(async () => {
    try {
      const accessToken = await pollDeviceAccessToken(
        device.deviceCode,
        device.interval,
        expiresAt,
        controller.signal
      );

      const user = await fetchGitHubUser(accessToken);
      const session = await resolveInferenceSession(accessToken, { forceRefresh: true });
      const authState = {
        accessToken,
        user,
        provider: session.provider,
        apiBaseUrl: session.apiBaseUrl
      };

      const { models } = await fetchAvailableModels(authState);
      const currentSettings = await getSettings();
      const selectedModel = pickDefaultModel(models, currentSettings.selectedModel);

      await saveSettings({
        auth: authState,
        cachedModels: models,
        selectedModel
      });

      await setDeviceFlowState({ status: "authorized" });
    } catch (error) {
      if (controller.signal.aborted) {
        await setDeviceFlowState({ status: "idle" });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      await setDeviceFlowState({ status: "error", error: message });
    } finally {
      if (activeLoginAbort === controller) {
        activeLoginAbort = null;
      }
    }
  });

  return {
    userCode: device.userCode,
    verificationUri: device.verificationUri,
    expiresAt
  };
}

function rememberBriefInMemory(urlKey: string, brief: TranslationBrief, now = Date.now()): void {
  briefUrlCache.delete(urlKey);
  briefUrlCache.set(urlKey, { brief, lastUsedAt: now });
  while (briefUrlCache.size > BRIEF_URL_CACHE_MAX_ENTRIES) {
    const oldestKey = briefUrlCache.keys().next().value;
    if (!oldestKey) break;
    briefUrlCache.delete(oldestKey);
  }
}

function getBriefFromMemory(urlKey: string, maxSizeMb: number): TranslationBrief | null {
  const cached = briefUrlCache.get(urlKey);
  if (!cached) return null;
  const now = Date.now();
  // Refresh in-memory LRU position and periodically refresh persistent LRU recency
  briefUrlCache.delete(urlKey);
  briefUrlCache.set(urlKey, cached);
  if (maxSizeMb > 0 && now - cached.lastUsedAt >= SLIDING_REFRESH_MIN_INTERVAL_MS) {
    cached.lastUsedAt = now;
    void getPersistentCache().getBrief(urlKey, maxSizeMb).catch(() => {});
  }
  return cached.brief;
}

function getFallbackBriefFromMemory(
  fallbackUrlKeys: string[],
  maxSizeMb: number
): TranslationBrief | null {
  let bestKey = "";
  let best: CachedBriefEntry | null = null;
  for (const key of fallbackUrlKeys) {
    const entry = briefUrlCache.get(key);
    if (!entry) continue;
    if (!best || entry.lastUsedAt > best.lastUsedAt) {
      best = entry;
      bestKey = key;
    }
  }
  if (!best) return null;
  const now = Date.now();
  if (maxSizeMb > 0 && now - best.lastUsedAt >= SLIDING_REFRESH_MIN_INTERVAL_MS) {
    best.lastUsedAt = now;
    void getPersistentCache().getBrief(bestKey, maxSizeMb).catch(() => {});
  }
  return best.brief;
}

function clearBriefMemoryForDomain(domain: string): void {
  const target = normalizeCacheDomain(domain);
  if (!target) return;
  for (const key of Array.from(briefUrlCache.keys())) {
    if (extractDomainFromCacheKey(key) === target) {
      briefUrlCache.delete(key);
    }
  }
}

async function broadcastCacheInvalidated(domain?: string): Promise<void> {
  if (typeof chrome === "undefined" || typeof chrome.tabs?.query !== "function") return;
  const target = domain ? normalizeCacheDomain(domain) : "";
  const message: ContentMessage = target
    ? { type: "CACHE_INVALIDATED", domain: target }
    : { type: "CACHE_INVALIDATED" };
  try {
    const tabs = await chrome.tabs.query({});
    await Promise.allSettled(
      tabs
        .filter((tab) => {
          if (typeof tab.id !== "number") return false;
          if (!target || !tab.url) return true;
          const tabDomain = extractDomainFromUrl(tab.url);
          return !tabDomain || tabDomain === target;
        })
        .map((tab) => chrome.tabs.sendMessage(tab.id!, message).catch(() => {}))
    );
  } catch {
    // Non-fatal best-effort notification
  }
}

async function resolveCachedBrief(params: {
  routeKey: string;
  targetLanguage: string;
  translationStyle: TranslationStyle;
  allowFallback: boolean;
  maxSizeMb: number;
}): Promise<TranslationBrief | null> {
  const { routeKey, targetLanguage, translationStyle, allowFallback, maxSizeMb } = params;
  const primaryKey = `${routeKey}::${targetLanguage}${getStyleCacheSuffix(translationStyle)}`;

  const primaryMem = getBriefFromMemory(primaryKey, maxSizeMb);
  if (primaryMem) {
    return primaryMem;
  }

  const fallbackKeys = allowFallback
    ? getFallbackTranslationStyles(translationStyle).map(
        (style) => `${routeKey}::${targetLanguage}${getStyleCacheSuffix(style)}`
      )
    : [];

  if (maxSizeMb > 0) {
    const persistentResult = await getPersistentCache().getBriefWithFallback(
      primaryKey,
      fallbackKeys,
      maxSizeMb
    );
    if (persistentResult) {
      if (!persistentResult.isFallback) {
        rememberBriefInMemory(primaryKey, persistentResult.brief);
      }
      return persistentResult.brief;
    }
    if (allowFallback) {
      const memFallback = getFallbackBriefFromMemory(fallbackKeys, maxSizeMb);
      if (memFallback) return memFallback;
    }
    return null;
  }

  const sessionPrimary = await getCachedBriefFromSession(primaryKey);
  if (sessionPrimary) {
    rememberBriefInMemory(primaryKey, sessionPrimary);
    return sessionPrimary;
  }
  if (allowFallback) {
    const memFallback = getFallbackBriefFromMemory(fallbackKeys, 0);
    if (memFallback) return memFallback;
    const sessionFallback = await getMostRecentBriefFromSession(fallbackKeys);
    if (sessionFallback) return sessionFallback;
  }
  return null;
}

async function handlePreparePageContext(
  tabId: number | undefined,
  sessionId: string,
  targetLanguage: string,
  digest: PageDigest,
  reason: "initial" | "spa-navigation" = "initial",
  requestedStyle?: TranslationStyle
): Promise<TranslationBrief> {
  const settings = await getSettings();
  if (!settings.auth?.accessToken) {
    throw new Error(t("errorLoginRequired"));
  }

  const translationStyle = normalizeTranslationStyle(requestedStyle ?? settings.translationStyle);
  const allowStyleFallback = settings.styleCacheBehavior === "reuse";

  rememberSessionPageMeta(sessionId, {
    url: digest.url,
    title: digest.title,
    targetLanguage
  });

  const routeSig = extractRouteSignature(digest.url);
  const urlKey = `${routeSig.normalizedKey}::${targetLanguage}${getStyleCacheSuffix(translationStyle)}`;
  const cachedBrief = await resolveCachedBrief({
    routeKey: routeSig.normalizedKey,
    targetLanguage,
    translationStyle,
    allowFallback: allowStyleFallback,
    maxSizeMb: settings.cacheMaxSizeMb
  });
  if (cachedBrief) {
    settleBriefDeferred(tabId, sessionId, cachedBrief);
    return cachedBrief;
  }

  const persistent = getPersistentCache();

  const model = resolveSelectedModel(
    settings.selectedModel,
    settings.cachedModels,
    settings.auth.provider
  );
  const signal = getSessionAbortSignal(sessionId, tabId);
  getOrCreateBriefDeferred(tabId, sessionId);

  const originGlossaryKey = routeSig.origin ? `${routeSig.origin}::${targetLanguage}` : null;
  const knownGlossary = originGlossaryKey
    ? settings.cacheMaxSizeMb > 0
      ? await persistent.getOriginGlossary(originGlossaryKey, settings.cacheMaxSizeMb)
      : await getOriginGlossaryFromSession(originGlossaryKey)
    : [];

  try {
    const brief = await analyzePageContext({
      auth: settings.auth,
      model,
      targetLanguage,
      translationStyle,
      digest,
      knownGlossary,
      initialInitiator: reason === "spa-navigation" ? "agent" : "user",
      signal,
      onUsage: (usage) => {
        void recordTokenUsageEvent({
          sessionId,
          stage: "context",
          model,
          targetLanguage,
          url: digest.url,
          title: digest.title,
          usage
        });
      },
      onProgress: (event) => {
        if (typeof tabId === "number") {
          const targetLang = getTargetLanguage(targetLanguage);
          void tabProgressTracker.report({
            tabId,
            sessionId,
            status: "progress",
            message: event.message,
            progress: contextStageToProgress(event.stage),
            targetLanguage: targetLang.code,
            targetLanguageLabel: getTargetLanguageLabel(targetLang.code),
            pageState: "translating"
          });
          void chrome.tabs
            .sendMessage(tabId, {
              type: "CONTEXT_PROGRESS",
              sessionId,
              stage: event.stage,
              message: event.message,
              terms: event.terms
            } as ContentMessage)
            .catch(() => {});
        }
      }
    });
    rememberBriefInMemory(urlKey, brief);
    if (settings.cacheMaxSizeMb > 0) {
      void persistent.putBrief(urlKey, brief, settings.cacheMaxSizeMb);
      if (originGlossaryKey && brief.glossary.length > 0) {
        void persistent.mergeOriginGlossary(
          originGlossaryKey,
          brief.glossary,
          settings.cacheMaxSizeMb
        );
      }
    } else {
      void setCachedBriefInSession(urlKey, brief);
      if (originGlossaryKey && brief.glossary.length > 0) {
        void mergeOriginGlossaryInSession(originGlossaryKey, brief.glossary);
      }
    }
    settleBriefDeferred(tabId, sessionId, brief);
    return brief;
  } catch (error) {
    settleBriefDeferred(tabId, sessionId, null);
    throw error;
  }
}

async function handleGetTabContext(
  tabId: number | undefined,
  sessionId: string,
  targetLanguage: string,
  tabUrl?: string,
  requestedStyle?: TranslationStyle
): Promise<TranslationBrief | null> {
  const deferred = sessionBriefDeferreds.get(briefKey(tabId, sessionId));
  if (deferred) {
    const resolved = await deferred.promise;
    if (resolved) return resolved;
  }

  // Fallback for sub-frames when SW restarted after the top frame persisted its brief
  if (tabUrl) {
    const settings = await getSettings();
    const translationStyle = normalizeTranslationStyle(
      requestedStyle ?? settings.translationStyle
    );
    const routeSig = extractRouteSignature(tabUrl);
    return resolveCachedBrief({
      routeKey: routeSig.normalizedKey,
      targetLanguage,
      translationStyle,
      allowFallback: settings.styleCacheBehavior === "reuse",
      maxSizeMb: settings.cacheMaxSizeMb
    });
  }

  return null;
}

async function handleMessage(
  request: BackgroundRequest,
  sender: chrome.runtime.MessageSender
): Promise<BackgroundResponse> {
  switch (request.type) {
    case "GET_SETTINGS": {
      const settings = await getSettings();
      return { ok: true, data: settings };
    }

    case "START_GITHUB_LOGIN": {
      const data = await startGitHubLoginFlow();
      return { ok: true, data };
    }

    case "CANCEL_GITHUB_LOGIN": {
      if (activeLoginAbort) {
        activeLoginAbort.abort();
        activeLoginAbort = null;
      }
      await setDeviceFlowState({ status: "idle" });
      return { ok: true };
    }

    case "GET_DEVICE_FLOW_STATE": {
      const state = await getDeviceFlowState();
      if (state.status === "pending") {
        if (typeof state.expiresAt === "number" && Date.now() >= state.expiresAt) {
          const expired = {
            status: "error" as const,
            error: t("errorDeviceCodeExpired")
          };
          await setDeviceFlowState(expired);
          return { ok: true, data: expired };
        }
        if (!activeLoginAbort) {
          const reset = { status: "idle" as const };
          await setDeviceFlowState(reset);
          return { ok: true, data: reset };
        }
      }
      return { ok: true, data: state };
    }

    case "LOGOUT_GITHUB": {
      if (activeLoginAbort) {
        activeLoginAbort.abort();
        activeLoginAbort = null;
      }
      await setCachedCopilotSession(null);
      await setDeviceFlowState({ status: "idle" });
      const next = await saveSettings({
        auth: null,
        cachedModels: [],
        selectedModel: ""
      });
      return { ok: true, data: next };
    }

    case "REFRESH_MODELS": {
      const next = await withSwKeepalive(async () => {
        const settings = await getSettings();
        if (!settings.auth?.accessToken) {
          throw new Error(t("errorSignInFirst"));
        }
        const { models, session } = await fetchAvailableModels(settings.auth);
        const selectedModel = pickDefaultModel(models, settings.selectedModel);
        return saveSettings({
          auth: {
            ...settings.auth,
            provider: session.provider,
            apiBaseUrl: session.apiBaseUrl
          },
          cachedModels: models,
          selectedModel
        });
      });
      return { ok: true, data: next };
    }

    case "SET_MODEL": {
      const next = await saveSettings({ selectedModel: request.modelId });
      return { ok: true, data: next };
    }

    case "SET_TARGET_LANGUAGE": {
      const lang = getTargetLanguage(request.languageCode);
      const next = await saveSettings({ targetLanguage: lang.code });
      await contextMenuController.syncForActiveTab();
      return { ok: true, data: next };
    }

    case "SET_TRANSLATION_STYLE": {
      const style = normalizeTranslationStyle(request.style);
      const next = await saveSettings({ translationStyle: style });
      return { ok: true, data: next };
    }

    case "SET_STYLE_CACHE_BEHAVIOR": {
      const behavior = normalizeStyleCacheBehavior(request.behavior);
      const next = await saveSettings({ styleCacheBehavior: behavior });
      return { ok: true, data: next };
    }

    case "SET_CACHE_MAX_SIZE_MB": {
      const limitMb = normalizeCacheMaxSizeMb(request.maxSizeMb);
      const next = await saveSettings({ cacheMaxSizeMb: limitMb });
      if (limitMb === 0) {
        briefUrlCache.clear();
        await clearAllSessionTranslationCaches();
      }
      const stats = await getPersistentCache().enforceLimit(next.cacheMaxSizeMb);
      if (limitMb === 0) {
        void broadcastCacheInvalidated();
      }
      return { ok: true, data: { settings: next, stats } };
    }

    case "GET_CACHE_STATS": {
      const settings = await getSettings();
      const stats = await getPersistentCache().getStats(settings.cacheMaxSizeMb);
      return { ok: true, data: stats };
    }

    case "GET_CACHE_DOMAINS": {
      const settings = await getSettings();
      const persistent = getPersistentCache();
      const [stats, domains] = await Promise.all([
        persistent.getStats(settings.cacheMaxSizeMb),
        persistent.listDomains()
      ]);
      return { ok: true, data: { stats, domains } };
    }

    case "GET_DOMAIN_CACHE_INFO": {
      const summary = await getPersistentCache().getDomainSummary(request.domain);
      return { ok: true, data: summary };
    }

    case "CLEAR_DOMAIN_CACHE": {
      const targetDomain = normalizeCacheDomain(request.domain);
      const settings = await getSettings();
      const persistent = getPersistentCache();
      if (!targetDomain) {
        const [stats, domains] = await Promise.all([
          persistent.getStats(settings.cacheMaxSizeMb),
          persistent.listDomains()
        ]);
        return { ok: true, data: { domain: "", deletedCount: 0, stats, domains } };
      }
      clearBriefMemoryForDomain(targetDomain);
      const [sessionRemoved, persistentResult] = await Promise.all([
        clearSessionCachesForDomain(targetDomain),
        persistent.clearDomain(targetDomain, settings.cacheMaxSizeMb)
      ]);
      const domains = await persistent.listDomains();
      void broadcastCacheInvalidated(targetDomain);
      return {
        ok: true,
        data: {
          domain: targetDomain,
          deletedCount: persistentResult.deletedCount + sessionRemoved,
          stats: persistentResult.stats,
          domains
        }
      };
    }

    case "CLEAR_PERSISTENT_CACHE": {
      const settings = await getSettings();
      briefUrlCache.clear();
      await clearAllSessionTranslationCaches();
      const stats = await getPersistentCache().clearAll(settings.cacheMaxSizeMb);
      void broadcastCacheInvalidated();
      return { ok: true, data: stats };
    }

    case "OPEN_OPTIONS_PAGE": {
      await chrome.runtime.openOptionsPage();
      return { ok: true };
    }

    case "PREPARE_PAGE_CONTEXT": {
      const brief = await withSwKeepalive(() =>
        handlePreparePageContext(
          sender.tab?.id,
          request.sessionId,
          request.targetLanguage,
          request.digest,
          request.reason ?? "initial",
          request.translationStyle
        )
      );
      return { ok: true, data: brief };
    }

    case "GET_TAB_CONTEXT": {
      const brief = await handleGetTabContext(
        sender.tab?.id,
        request.sessionId,
        request.targetLanguage,
        sender.tab?.url,
        request.translationStyle
      );
      return { ok: true, data: brief };
    }

    case "GET_ORIGIN_UI_CACHE": {
      const settings = await getSettings();
      const translationStyle = normalizeTranslationStyle(
        request.translationStyle ?? settings.translationStyle
      );
      const cacheKey = buildUiCacheKey(
        request.origin,
        request.targetLanguage,
        settings.selectedModel,
        translationStyle
      );
      if (!cacheKey) {
        return { ok: true, data: {} };
      }
      const entries = await getOriginUiCacheFromSession(cacheKey);
      return { ok: true, data: entries };
    }

    case "SAVE_ORIGIN_UI_CACHE": {
      const settings = await getSettings();
      const translationStyle = normalizeTranslationStyle(
        request.translationStyle ?? settings.translationStyle
      );
      const cacheKey = buildUiCacheKey(
        request.origin,
        request.targetLanguage,
        settings.selectedModel,
        translationStyle
      );
      if (cacheKey) {
        await mergeOriginUiCacheInSession(cacheKey, request.entries);
      }
      return { ok: true };
    }

    case "GET_IDENTITY_CACHE": {
      const settings = await getSettings();
      const modelId = settings.selectedModel || "default";
      const translationStyle = normalizeTranslationStyle(
        request.translationStyle ?? settings.translationStyle
      );
      const allowFallback = settings.styleCacheBehavior === "reuse";
      const routeScopeKey = buildRouteIdentityScopeKey(
        request.routeKey,
        request.targetLanguage,
        modelId,
        translationStyle
      );
      const originScopeKey = buildUiCacheKey(
        request.origin,
        request.targetLanguage,
        modelId,
        translationStyle
      );

      const fallbackStyles = allowFallback ? getFallbackTranslationStyles(translationStyle) : [];
      const fallbackRouteKeys = fallbackStyles
        .map((s) => buildRouteIdentityScopeKey(request.routeKey, request.targetLanguage, modelId, s))
        .filter((k): k is string => Boolean(k));
      const fallbackOriginKeys = fallbackStyles
        .map((s) => buildUiCacheKey(request.origin, request.targetLanguage, modelId, s))
        .filter((k): k is string => Boolean(k));

      if (settings.cacheMaxSizeMb > 0) {
        const persistent = getPersistentCache();
        const [routeResult, originResult] = await Promise.all([
          routeScopeKey
            ? persistent.getRouteEntriesWithFallback(
                routeScopeKey,
                fallbackRouteKeys,
                settings.cacheMaxSizeMb
              )
            : Promise.resolve({ primary: [], fallback: [] }),
          originScopeKey
            ? persistent.getOriginUiEntriesWithFallback(
                originScopeKey,
                fallbackOriginKeys,
                settings.cacheMaxSizeMb
              )
            : Promise.resolve({ primary: [], fallback: [] })
        ]);
        return {
          ok: true,
          data: {
            modelId,
            translationStyle,
            routeEntries: routeResult.primary,
            originUiEntries: originResult.primary,
            fallbackRouteEntries: routeResult.fallback,
            fallbackOriginUiEntries: originResult.fallback
          }
        };
      }

      const [routeEntries, originUiEntries, fallbackRouteEntries, fallbackOriginUiEntries] =
        await Promise.all([
          routeScopeKey ? getRouteIdentityCacheFromSession(routeScopeKey) : Promise.resolve([]),
          originScopeKey
            ? getOriginUiIdentityCacheFromSession(originScopeKey)
            : Promise.resolve([]),
          fallbackRouteKeys.length > 0
            ? getMergedRouteIdentityCacheFromSession(fallbackRouteKeys)
            : Promise.resolve([]),
          fallbackOriginKeys.length > 0
            ? getMergedOriginUiIdentityCacheFromSession(fallbackOriginKeys)
            : Promise.resolve([])
        ]);

      return {
        ok: true,
        data: {
          modelId,
          translationStyle,
          routeEntries,
          originUiEntries,
          fallbackRouteEntries,
          fallbackOriginUiEntries
        }
      };
    }

    case "SAVE_IDENTITY_CACHE": {
      const settings = await getSettings();
      const modelId = settings.selectedModel || "default";
      const translationStyle = normalizeTranslationStyle(
        request.translationStyle ?? settings.translationStyle
      );
      const routeScopeKey = buildRouteIdentityScopeKey(
        request.routeKey,
        request.targetLanguage,
        modelId,
        translationStyle
      );
      const originScopeKey = buildUiCacheKey(
        request.origin,
        request.targetLanguage,
        modelId,
        translationStyle
      );
      const safeOrigin = extractOriginSafe(request.origin);

      if (settings.cacheMaxSizeMb > 0) {
        const persistent = getPersistentCache();
        await Promise.all([
          routeScopeKey && request.routeEntries.length > 0
            ? persistent.mergeRouteEntries(
                routeScopeKey,
                request.routeEntries,
                settings.cacheMaxSizeMb
              )
            : Promise.resolve(),
          originScopeKey && request.originUiEntries.length > 0
            ? persistent.mergeOriginUiEntries(
                originScopeKey,
                request.originUiEntries,
                settings.cacheMaxSizeMb
              )
            : Promise.resolve(),
          safeOrigin && request.routeEntries.length > 0
            ? persistent.indexContentFromIdentityEntries({
                origin: safeOrigin,
                targetLanguage: request.targetLanguage,
                modelId,
                translationStyle,
                entries: request.routeEntries,
                maxSizeMb: settings.cacheMaxSizeMb
              })
            : Promise.resolve(),
          request.cacheHits && request.cacheHits.count > 0
            ? persistent.recordCacheHits(
                request.cacheHits.count,
                request.cacheHits.chars,
                settings.cacheMaxSizeMb
              )
            : Promise.resolve()
        ]);
      } else {
        await Promise.all([
          routeScopeKey && request.routeEntries.length > 0
            ? mergeRouteIdentityCacheInSession(routeScopeKey, request.routeEntries)
            : Promise.resolve(),
          originScopeKey && request.originUiEntries.length > 0
            ? mergeOriginUiIdentityCacheInSession(originScopeKey, request.originUiEntries)
            : Promise.resolve()
        ]);
      }
      return { ok: true };
    }

    case "LOOKUP_CONTENT_CACHE": {
      const settings = await getSettings();
      if (settings.cacheMaxSizeMb <= 0 || request.items.length === 0) {
        return { ok: true, data: { hits: {}, fallbackIds: [] } };
      }
      const safeOrigin = extractOriginSafe(request.origin);
      if (!safeOrigin) {
        return { ok: true, data: { hits: {}, fallbackIds: [] } };
      }
      const modelId = settings.selectedModel || "default";
      const translationStyle = normalizeTranslationStyle(
        request.translationStyle ?? settings.translationStyle
      );
      const fallbackStyles =
        settings.styleCacheBehavior === "reuse"
          ? getFallbackTranslationStyles(translationStyle)
          : [];
      const result = await getPersistentCache().lookupContentEntriesWithFallback({
        origin: safeOrigin,
        targetLanguage: request.targetLanguage,
        modelId,
        translationStyle,
        fallbackStyles,
        items: request.items,
        maxSizeMb: settings.cacheMaxSizeMb
      });
      return { ok: true, data: result };
    }

    case "TRANSLATE_BATCH": {
      const translations = await withSwKeepalive(async () => {
        const settings = await getSettings();
        if (!settings.auth?.accessToken) {
          throw new Error(t("errorLoginRequired"));
        }
        const model = resolveSelectedModel(
          settings.selectedModel,
          settings.cachedModels,
          settings.auth.provider
        );
        const translationStyle = normalizeTranslationStyle(
          request.payload.translationStyle ?? settings.translationStyle
        );
        const signal = getSessionAbortSignal(request.payload.sessionId, sender.tab?.id);
        const savedMeta = sessionPageMeta.get(request.payload.sessionId);
        const resolvedUrl =
          request.payload.pageUrl || savedMeta?.url || sender.tab?.url || "";
        const resolvedTitle =
          request.payload.pageTitle || savedMeta?.title || sender.tab?.title || "";
        if (request.payload.pageUrl) {
          rememberSessionPageMeta(request.payload.sessionId, {
            url: request.payload.pageUrl,
            title: resolvedTitle,
            targetLanguage: request.payload.targetLanguage
          });
        }
        return translateBatch({
          auth: settings.auth,
          model,
          payload: {
            ...request.payload,
            translationStyle
          },
          signal,
          onUsage: (usage) => {
            void recordTokenUsageEvent({
              sessionId: request.payload.sessionId,
              stage: "translation",
              model,
              targetLanguage: request.payload.targetLanguage,
              url: resolvedUrl,
              title: resolvedTitle,
              usage
            });
          }
        });
      });
      return { ok: true, data: translations };
    }

    case "GET_TOKEN_USAGE": {
      const store = await getTokenUsageStore();
      return { ok: true, data: store };
    }

    case "CLEAR_TOKEN_USAGE": {
      const store = await clearTokenUsageStore();
      return { ok: true, data: store };
    }

    case "ABORT_SESSION": {
      abortSession(request.sessionId);
      return { ok: true };
    }

    case "REPORT_TAB_PROGRESS": {
      await tabProgressTracker.report({
        tabId: sender.tab?.id,
        sessionId: request.sessionId,
        status: request.status,
        message: request.message,
        progress: request.progress,
        targetLanguage: request.targetLanguage,
        targetLanguageLabel: request.targetLanguageLabel,
        pageState: request.pageState
      });
      return { ok: true };
    }

    case "CLEAR_TAB_PROGRESS": {
      await tabProgressTracker.clearTab(sender.tab?.id, request.sessionId);
      return { ok: true };
    }

    case "GET_TAB_PROGRESS": {
      const state = await tabProgressTracker.getTabState(request.tabId);
      return { ok: true, data: state };
    }

    case "TRIGGER_TAB_TRANSLATION": {
      const result = await startTabTranslation(request.tabId, {
        mode: request.mode ?? "start",
        openOptionsOnAuthMissing: false
      });
      return result.ok ? { ok: true } : { ok: false, error: result.error };
    }

    case "CANCEL_TAB_TRANSLATION": {
      abortTabSessions(request.tabId);
      await chrome.tabs
        .sendMessage(request.tabId, { type: "CANCEL_PAGE_TRANSLATION" } as ContentMessage)
        .catch(() => {});
      return { ok: true };
    }

    case "RESTORE_TAB_ORIGINAL": {
      abortTabSessions(request.tabId);
      await chrome.tabs
        .sendMessage(request.tabId, { type: "RESTORE_PAGE_ORIGINAL" } as ContentMessage)
        .catch(() => {});
      return { ok: true };
    }
  }
}

chrome.runtime.onInstalled.addListener((details) => {
  void (async () => {
    if (details?.reason === "install") {
      await ensureInitialSettings();
    }
    await contextMenuController.initialize();
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void contextMenuController.initialize();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === CONTEXT_MENU_ID) {
    void handleContextMenuClick(tab);
  }
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  void contextMenuController.syncForActivatedTab(activeInfo.tabId);
});

chrome.windows?.onFocusChanged?.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE || windowId < 0) return;
  void contextMenuController.syncForActiveTab(windowId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  abortTabSessions(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    abortTabSessions(tabId);
  }
});

chrome.runtime.onConnect?.addListener((port) => {
  if (port.name !== KEEPALIVE_PORT_NAME) return;
  port.onMessage.addListener((msg: unknown) => {
    if (msg && typeof msg === "object" && (msg as { type?: string }).type === "ping") {
      try {
        port.postMessage({ type: "pong", ts: Date.now() });
      } catch {
        // Port already closed
      }
    }
  });
});

chrome.runtime.onMessage.addListener(
  (
    request: BackgroundRequest,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response: BackgroundResponse) => void
  ) => {
    handleMessage(request, sender)
      .then(sendResponse)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        sendResponse({ ok: false, error: message });
      });
    return true;
  }
);
