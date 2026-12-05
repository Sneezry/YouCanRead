import { formatContextMenuTitle, getTargetLanguage } from "../shared/languages.js";
import { getPersistentCache, normalizeCacheMaxSizeMb } from "../shared/persistentCache.js";
import { KEEPALIVE_PORT_NAME } from "../shared/runtimeMessaging.js";
import {
  getCachedBriefFromSession,
  getDeviceFlowState,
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
import type {
  BackgroundRequest,
  BackgroundResponse,
  ContentMessage,
  ModelOption,
  PageDigest,
  TranslationBrief
} from "../shared/types.js";
import { extractOriginSafe, extractRouteSignature } from "../shared/urlRoute.js";
import { analyzePageContext } from "./contextAnalyzer.js";
import {
  fetchAvailableModels,
  fetchGitHubUser,
  pollDeviceAccessToken,
  requestDeviceCode,
  resolveInferenceSession
} from "./githubAuth.js";
import { contextStageToProgress, ProgressNotifier } from "./progressNotifier.js";
import { translateBatch } from "./translator.js";

const CONTEXT_MENU_ID = "youcanread-translate-page";
const BRIEF_CACHE_TTL_MS = 30 * 60 * 1000;
const BRIEF_DEFERRED_TIMEOUT_MS = 90_000;
const SW_KEEPALIVE_INTERVAL_MS = 20_000;

interface CachedBriefEntry {
  brief: TranslationBrief;
  createdAt: number;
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

const progressNotifier = new ProgressNotifier({
  isEnabled: async () => (await getSettings()).enableNotifications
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
  void progressNotifier.clearSession(sessionId);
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
  void progressNotifier.clearTab(tabId);
}

function buildUiCacheKey(origin: string, targetLanguage: string, modelId: string): string | null {
  const safeOrigin = extractOriginSafe(origin);
  if (!safeOrigin) return null;
  return `${safeOrigin}::${targetLanguage}::${modelId || "default"}`;
}

function buildRouteIdentityScopeKey(
  routeKey: string,
  targetLanguage: string,
  modelId: string
): string | null {
  const trimmed = routeKey.trim();
  if (!trimmed) return null;
  return `${trimmed}::${targetLanguage}::${modelId || "default"}`;
}

async function syncContextMenu(): Promise<void> {
  const settings = await getSettings();
  const title = formatContextMenuTitle(settings.targetLanguage);
  await new Promise<void>((resolve) => {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create(
        {
          id: CONTEXT_MENU_ID,
          title,
          contexts: ["page", "selection", "link", "image", "frame"]
        },
        () => {
          void chrome.runtime.lastError;
          resolve();
        }
      );
    });
  });
}

async function updateContextMenuTitle(targetLanguage: string): Promise<void> {
  const title = formatContextMenuTitle(targetLanguage);
  await new Promise<void>((resolve) => {
    chrome.contextMenus.update(CONTEXT_MENU_ID, { title }, () => {
      if (chrome.runtime.lastError) {
        void syncContextMenu().finally(resolve);
      } else {
        resolve();
      }
    });
  });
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

async function handleContextMenuClick(tab?: chrome.tabs.Tab): Promise<void> {
  if (!tab?.id) return;
  const tabId = tab.id;
  const settings = await getSettings();

  if (!settings.auth?.accessToken) {
    await chrome.runtime.openOptionsPage();
    void progressNotifier.report({
      tabId,
      sessionId: `auth_missing_${Date.now()}`,
      kind: "error",
      message: "请先在插件设置中登录 GitHub 账号"
    });
    return;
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
      await chrome.runtime.openOptionsPage();
      void progressNotifier.report({
        tabId,
        sessionId: `model_missing_${Date.now()}`,
        kind: "error",
        message: "请先在插件设置中选择可用的大语言模型"
      });
      return;
    }
  }

  if (!selectedModel) {
    await chrome.runtime.openOptionsPage();
    return;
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
      targetLanguageLabel: targetLang.menuLabel,
      modelId: selectedModel,
      sessionId
    });
  } catch {
    settleBriefDeferred(tabId, sessionId, null);
    // Restricted browser pages (chrome://, edge://, chrome web store) cannot run content scripts
  }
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

async function handlePreparePageContext(
  tabId: number | undefined,
  sessionId: string,
  targetLanguage: string,
  digest: PageDigest,
  reason: "initial" | "spa-navigation" = "initial"
): Promise<TranslationBrief> {
  const settings = await getSettings();
  if (!settings.auth?.accessToken) {
    throw new Error("请先在插件设置中登录 GitHub 账号");
  }

  rememberSessionPageMeta(sessionId, {
    url: digest.url,
    title: digest.title,
    targetLanguage
  });

  const routeSig = extractRouteSignature(digest.url);
  const urlKey = `${routeSig.normalizedKey}::${targetLanguage}`;
  const cached = briefUrlCache.get(urlKey);
  if (cached && Date.now() - cached.createdAt < BRIEF_CACHE_TTL_MS) {
    settleBriefDeferred(tabId, sessionId, cached.brief);
    return cached.brief;
  }

  const persistent = getPersistentCache();
  const persistedBrief =
    settings.cacheMaxSizeMb > 0
      ? await persistent.getBrief(urlKey, settings.cacheMaxSizeMb)
      : await getCachedBriefFromSession(urlKey);
  if (persistedBrief) {
    briefUrlCache.set(urlKey, { brief: persistedBrief, createdAt: Date.now() });
    settleBriefDeferred(tabId, sessionId, persistedBrief);
    return persistedBrief;
  }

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
          void progressNotifier.report({
            tabId,
            sessionId,
            kind: "progress",
            message: event.message,
            progress: contextStageToProgress(event.stage)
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
    briefUrlCache.set(urlKey, { brief, createdAt: Date.now() });
    if (briefUrlCache.size > 50) {
      const oldestKey = briefUrlCache.keys().next().value;
      if (oldestKey) briefUrlCache.delete(oldestKey);
    }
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
  tabUrl?: string
): Promise<TranslationBrief | null> {
  const deferred = sessionBriefDeferreds.get(briefKey(tabId, sessionId));
  if (deferred) {
    const resolved = await deferred.promise;
    if (resolved) return resolved;
  }

  // Fallback for sub-frames when SW restarted after the top frame persisted its brief
  if (tabUrl) {
    const routeSig = extractRouteSignature(tabUrl);
    const urlKey = `${routeSig.normalizedKey}::${targetLanguage}`;
    const cached = briefUrlCache.get(urlKey);
    if (cached && Date.now() - cached.createdAt < BRIEF_CACHE_TTL_MS) {
      return cached.brief;
    }
    const settings = await getSettings();
    const persisted =
      settings.cacheMaxSizeMb > 0
        ? await getPersistentCache().getBrief(urlKey, settings.cacheMaxSizeMb)
        : await getCachedBriefFromSession(urlKey);
    if (persisted) {
      briefUrlCache.set(urlKey, { brief: persisted, createdAt: Date.now() });
      return persisted;
    }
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
          throw new Error("请先登录 GitHub 账号");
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
      await updateContextMenuTitle(lang.code);
      return { ok: true, data: next };
    }

    case "SET_ENABLE_NOTIFICATIONS": {
      const enabled = Boolean(request.enabled);
      const next = await saveSettings({ enableNotifications: enabled });
      if (!enabled) {
        await progressNotifier.clearAll();
      }
      return { ok: true, data: next };
    }

    case "SET_CACHE_MAX_SIZE_MB": {
      const limitMb = normalizeCacheMaxSizeMb(request.maxSizeMb);
      const next = await saveSettings({ cacheMaxSizeMb: limitMb });
      if (limitMb === 0) {
        briefUrlCache.clear();
      }
      const stats = await getPersistentCache().enforceLimit(next.cacheMaxSizeMb);
      return { ok: true, data: { settings: next, stats } };
    }

    case "GET_CACHE_STATS": {
      const settings = await getSettings();
      const stats = await getPersistentCache().getStats(settings.cacheMaxSizeMb);
      return { ok: true, data: stats };
    }

    case "CLEAR_PERSISTENT_CACHE": {
      const settings = await getSettings();
      briefUrlCache.clear();
      const stats = await getPersistentCache().clearAll(settings.cacheMaxSizeMb);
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
          request.reason ?? "initial"
        )
      );
      return { ok: true, data: brief };
    }

    case "GET_TAB_CONTEXT": {
      const brief = await handleGetTabContext(
        sender.tab?.id,
        request.sessionId,
        request.targetLanguage,
        sender.tab?.url
      );
      return { ok: true, data: brief };
    }

    case "GET_ORIGIN_UI_CACHE": {
      const settings = await getSettings();
      const cacheKey = buildUiCacheKey(
        request.origin,
        request.targetLanguage,
        settings.selectedModel
      );
      if (!cacheKey) {
        return { ok: true, data: {} };
      }
      const entries = await getOriginUiCacheFromSession(cacheKey);
      return { ok: true, data: entries };
    }

    case "SAVE_ORIGIN_UI_CACHE": {
      const settings = await getSettings();
      const cacheKey = buildUiCacheKey(
        request.origin,
        request.targetLanguage,
        settings.selectedModel
      );
      if (cacheKey) {
        await mergeOriginUiCacheInSession(cacheKey, request.entries);
      }
      return { ok: true };
    }

    case "GET_IDENTITY_CACHE": {
      const settings = await getSettings();
      const modelId = settings.selectedModel || "default";
      const routeScopeKey = buildRouteIdentityScopeKey(
        request.routeKey,
        request.targetLanguage,
        modelId
      );
      const originScopeKey = buildUiCacheKey(request.origin, request.targetLanguage, modelId);
      const persistent = getPersistentCache();
      const [routeEntries, originUiEntries] =
        settings.cacheMaxSizeMb > 0
          ? await Promise.all([
              routeScopeKey
                ? persistent.getRouteEntries(routeScopeKey, settings.cacheMaxSizeMb)
                : Promise.resolve([]),
              originScopeKey
                ? persistent.getOriginUiEntries(originScopeKey, settings.cacheMaxSizeMb)
                : Promise.resolve([])
            ])
          : await Promise.all([
              routeScopeKey ? getRouteIdentityCacheFromSession(routeScopeKey) : Promise.resolve([]),
              originScopeKey
                ? getOriginUiIdentityCacheFromSession(originScopeKey)
                : Promise.resolve([])
            ]);
      return {
        ok: true,
        data: {
          modelId,
          routeEntries,
          originUiEntries
        }
      };
    }

    case "SAVE_IDENTITY_CACHE": {
      const settings = await getSettings();
      const modelId = settings.selectedModel || "default";
      const routeScopeKey = buildRouteIdentityScopeKey(
        request.routeKey,
        request.targetLanguage,
        modelId
      );
      const originScopeKey = buildUiCacheKey(request.origin, request.targetLanguage, modelId);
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
        return { ok: true, data: {} };
      }
      const safeOrigin = extractOriginSafe(request.origin);
      if (!safeOrigin) {
        return { ok: true, data: {} };
      }
      const modelId = settings.selectedModel || "default";
      const hits = await getPersistentCache().lookupContentEntries({
        origin: safeOrigin,
        targetLanguage: request.targetLanguage,
        modelId,
        items: request.items,
        maxSizeMb: settings.cacheMaxSizeMb
      });
      return { ok: true, data: hits };
    }

    case "TRANSLATE_BATCH": {
      const translations = await withSwKeepalive(async () => {
        const settings = await getSettings();
        if (!settings.auth?.accessToken) {
          throw new Error("请先在插件设置中登录 GitHub 账号");
        }
        const model = resolveSelectedModel(
          settings.selectedModel,
          settings.cachedModels,
          settings.auth.provider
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
          payload: request.payload,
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

    case "REPORT_PROGRESS_NOTIFICATION": {
      await progressNotifier.report({
        tabId: sender.tab?.id,
        sessionId: request.sessionId,
        kind: request.kind,
        title: request.title,
        message: request.message,
        progress: request.progress,
        autoClearMs: request.autoClearMs
      });
      return { ok: true };
    }

    case "CLEAR_PROGRESS_NOTIFICATION": {
      await progressNotifier.clearTab(sender.tab?.id, request.sessionId);
      return { ok: true };
    }
  }
}

chrome.notifications?.onClosed.addListener((notificationId, byUser) => {
  progressNotifier.handleClosed(notificationId, byUser);
});

chrome.runtime.onInstalled.addListener(() => {
  void syncContextMenu();
});

chrome.runtime.onStartup.addListener(() => {
  void syncContextMenu();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === CONTEXT_MENU_ID) {
    void handleContextMenuClick(tab);
  }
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
