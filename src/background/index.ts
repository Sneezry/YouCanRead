import {
  getGlossaryStore,
  humanizeContextSlug,
  inferBroadCategoryFromProvider,
  normalizeGlossaryContextId,
  normalizeGlossaryTermKey,
  TAB_GLOSSARY_STORAGE_KEY,
  toGlossaryEntry
} from "../shared/glossaryStore.js";
import { t } from "../shared/i18n.js";
import {
  getTargetLanguage,
  getTargetLanguageLabel
} from "../shared/languages.js";
import {
  getPersistentCache,
  isVerifiedGlossaryEntry,
  MAX_ORIGIN_GLOSSARY_TERMS,
  mergeGlossaryEntries,
  normalizeCacheMaxSizeMb,
  scoreGlossaryAuthority,
  SLIDING_REFRESH_MIN_INTERVAL_MS
} from "../shared/persistentCache.js";
import { contextStageToProgress } from "../shared/progress.js";
import { KEEPALIVE_PORT_NAME } from "../shared/runtimeMessaging.js";
import {
  compileTermMatcher,
  findStaleReadTimeMatchers,
  stripInlineSlotTags,
  type CompiledTermMatcher
} from "../shared/termMatch.js";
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
  lookupDomainGlossaryTermFromSession,
  mergeOriginGlossaryInSession,
  mergeOriginUiCacheInSession,
  mergeOriginUiIdentityCacheInSession,
  mergeRouteIdentityCacheInSession,
  pickDefaultModel,
  saveSettings,
  setCachedBriefInSession,
  setCachedCopilotSession,
  setDeviceFlowState,
  SETTINGS_KEY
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
  GlossaryEntry,
  ModelOption,
  PageDigest,
  SerializedIdentityCacheEntry,
  TabGlossaryContext,
  TabGlossaryTermItem,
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
  deriveSemanticDomainSlugs,
  isMeaningfulDomainSlug,
  normalizeDomainSlug,
  resolveDomainHints
} from "./domainProviders.js";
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
import {
  playTranslationCompletionSound,
  playTranslationProgressSound,
  stopTranslationProgressSound
} from "./translationSound.js";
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
  matchedContextIds?: string[];
}

const sessionControllers = new Map<string, AbortController>();
const tabSessionIds = new Map<number, Set<string>>();
const sessionBriefDeferreds = new Map<string, BriefDeferred>();
const sessionPageMeta = new Map<string, SessionPageMeta>();
const briefUrlCache = new Map<string, CachedBriefEntry>();
const tabGlossaryContexts = new Map<number, TabGlossaryContext>();
const MAX_TAB_GLOSSARY_CONTEXTS = 40;

let activeLoginAbort: AbortController | null = null;
let activeSwTasks = 0;
let swKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
let glossaryMigrationPromise: Promise<void> | null = null;

function ensureGlossaryReady(): Promise<void> {
  if (!glossaryMigrationPromise) {
    glossaryMigrationPromise = (async () => {
      try {
        const persistent = getPersistentCache();
        const store = getGlossaryStore();
        const legacy = await persistent.exportAllDomainGlossaries();
        await store.migrateLegacyDomainGlossaries(legacy);
        const removed = await store.reconcilePersistentCacheOnce((params) =>
          persistent.invalidateEntriesMatchingTerms({
            ...params,
            throwOnError: true
          })
        );
        if (removed > 0) {
          briefUrlCache.clear();
          void broadcastCacheInvalidated();
        }
      } catch {
        // Non-fatal: reset promise so a transient failure retries on the next request
        glossaryMigrationPromise = null;
      }
    })();
  }
  return glossaryMigrationPromise;
}

async function persistTabGlossaryContext(context: TabGlossaryContext): Promise<void> {
  tabGlossaryContexts.delete(context.tabId);
  tabGlossaryContexts.set(context.tabId, context);
  while (tabGlossaryContexts.size > MAX_TAB_GLOSSARY_CONTEXTS) {
    const oldestKey = tabGlossaryContexts.keys().next().value;
    if (typeof oldestKey !== "number") break;
    tabGlossaryContexts.delete(oldestKey);
  }
  try {
    if (typeof chrome !== "undefined" && chrome.storage?.session?.get && chrome.storage?.session?.set) {
      const existing = await chrome.storage.session.get(TAB_GLOSSARY_STORAGE_KEY);
      const map: Record<string, TabGlossaryContext> =
        existing[TAB_GLOSSARY_STORAGE_KEY] && typeof existing[TAB_GLOSSARY_STORAGE_KEY] === "object"
          ? { ...(existing[TAB_GLOSSARY_STORAGE_KEY] as Record<string, TabGlossaryContext>) }
          : {};
      map[String(context.tabId)] = context;
      const keys = Object.keys(map);
      if (keys.length > MAX_TAB_GLOSSARY_CONTEXTS) {
        keys
          .sort((a, b) => (map[a]?.updatedAt ?? 0) - (map[b]?.updatedAt ?? 0))
          .slice(0, keys.length - MAX_TAB_GLOSSARY_CONTEXTS)
          .forEach((k) => delete map[k]);
      }
      await chrome.storage.session.set({ [TAB_GLOSSARY_STORAGE_KEY]: map });
    }
  } catch {
    // Non-fatal session storage error
  }
}

async function clearTabGlossaryContext(tabId: number): Promise<void> {
  tabGlossaryContexts.delete(tabId);
  try {
    if (typeof chrome !== "undefined" && chrome.storage?.session?.get && chrome.storage?.session?.set) {
      const existing = await chrome.storage.session.get(TAB_GLOSSARY_STORAGE_KEY);
      const map = existing[TAB_GLOSSARY_STORAGE_KEY] as Record<string, TabGlossaryContext> | undefined;
      if (map && typeof map === "object" && String(tabId) in map) {
        const next = { ...map };
        delete next[String(tabId)];
        await chrome.storage.session.set({ [TAB_GLOSSARY_STORAGE_KEY]: next });
      }
    }
  } catch {
    // Non-fatal
  }
}

async function loadTabGlossaryContextRaw(tabId: number): Promise<TabGlossaryContext | null> {
  const mem = tabGlossaryContexts.get(tabId);
  if (mem) return mem;
  try {
    if (typeof chrome !== "undefined" && chrome.storage?.session?.get) {
      const existing = await chrome.storage.session.get(TAB_GLOSSARY_STORAGE_KEY);
      const map = existing[TAB_GLOSSARY_STORAGE_KEY] as Record<string, TabGlossaryContext> | undefined;
      const found = map?.[String(tabId)];
      if (found) {
        tabGlossaryContexts.set(tabId, found);
        return found;
      }
    }
  } catch {
    // Non-fatal
  }
  return null;
}

function buildPageSignalText(digest: PageDigest): string {
  return [
    digest.url,
    digest.title,
    digest.description,
    digest.siteName,
    ...(digest.breadcrumbs ?? []),
    ...(digest.tags ?? []),
    ...(digest.structuredEntities ?? []),
    ...digest.headings,
    ...(digest.keyLinks ?? []).map((l) => l.text),
    ...(digest.navLinks ?? []).map((l) => l.text),
    ...digest.candidateTerms,
    digest.sampleText
  ]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ");
}

function resolveAutoEntryContextTarget(
  entry: GlossaryEntry,
  primaryMeta: {
    contextId: string;
    displayName: string;
    canonicalName: string;
    aliases: string[];
  }
): {
  contextId: string;
  displayName: string;
  canonicalName: string;
  aliases: string[];
} {
  const entryRealName = pickMeaningfulRealWorldName([entry.domain]);
  if (!entryRealName) {
    return primaryMeta;
  }
  const entryCtxId = normalizeGlossaryContextId(entryRealName);
  if (!entryCtxId || entryCtxId === primaryMeta.contextId) {
    return primaryMeta;
  }

  // Consolidate sub-contexts (e.g. "World of Warcraft: Timewalking" -> "World of Warcraft")
  // into the page's primary context when the primary context is meaningful.
  const primaryMeaningful =
    primaryMeta.contextId.length >= 4 && isMeaningfulDomainSlug(primaryMeta.contextId);
  if (primaryMeaningful) {
    if (
      entryCtxId.startsWith(`${primaryMeta.contextId}_`) ||
      primaryMeta.contextId.startsWith(`${entryCtxId}_`)
    ) {
      return primaryMeta;
    }
    const primaryNames = [
      primaryMeta.displayName,
      primaryMeta.canonicalName,
      ...primaryMeta.aliases
    ].filter((n): n is string => Boolean(n && n.trim()));
    const entryLower = entryRealName.toLowerCase();
    for (const name of primaryNames) {
      const nameSlug = normalizeGlossaryContextId(name);
      if (nameSlug && (nameSlug === entryCtxId || entryCtxId.startsWith(`${nameSlug}_`))) {
        return primaryMeta;
      }
      const matcher = compileTermMatcher(name, { minAsciiLength: 3 });
      if (matcher && matcher.match(entryRealName, entryLower)) {
        return primaryMeta;
      }
    }
  }

  return {
    contextId: entryCtxId,
    displayName: entryRealName,
    canonicalName: entryRealName,
    aliases: []
  };
}

function pickMeaningfulRealWorldName(candidates: Array<string | undefined>): string {
  for (const raw of candidates) {
    const cleaned = raw?.trim();
    if (!cleaned) continue;
    const asciiSlug = normalizeDomainSlug(cleaned);
    if (asciiSlug && isMeaningfulDomainSlug(asciiSlug)) {
      return cleaned;
    }
    // Also accept non-ASCII real-world context names (e.g. 魔兽世界)
    const unicodeSlug = normalizeGlossaryContextId(cleaned);
    if (unicodeSlug && /[^\x00-\x7f]/.test(cleaned)) {
      return cleaned;
    }
  }
  return "";
}

function resolvePrimaryContextMeta(params: {
  brief: TranslationBrief;
  digest: PageDigest;
  domainHints: ReturnType<typeof resolveDomainHints>;
  matchedContexts: Array<{ id: string; displayName: string; canonicalName?: string }>;
}): {
  contextId: string;
  displayName: string;
  canonicalName: string;
  aliases: string[];
  broadCategory?: ReturnType<typeof inferBroadCategoryFromProvider>;
} {
  const { brief, digest, domainHints, matchedContexts } = params;
  const domainParts = (brief.domain || "")
    .split(/[/:|—–-]+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const explicitName = pickMeaningfulRealWorldName([
    brief.pageContext?.product,
    brief.pageContext?.franchise,
    domainHints.inferredContext.product,
    domainHints.inferredContext.franchise,
    brief.domain,
    ...domainParts
  ]);

  const fallbackName =
    explicitName ||
    brief.pageContext?.topic?.trim() ||
    brief.pageContext?.website?.trim() ||
    digest.siteName?.trim() ||
    extractDomainFromUrl(digest.url) ||
    "General";

  const candidateId = normalizeGlossaryContextId(fallbackName) || "general";
  const matchedExact = matchedContexts.find((ctx) => ctx.id === candidateId);
  const chosen = matchedExact ?? (explicitName ? undefined : matchedContexts[0]);

  const contextId = chosen?.id || candidateId;
  const displayName = chosen?.displayName || fallbackName;
  const canonicalName = chosen?.canonicalName || fallbackName;

  const aliases = Array.from(
    new Set(
      [
        brief.pageContext?.product,
        brief.pageContext?.franchise,
        domainHints.inferredContext.product,
        domainHints.inferredContext.franchise,
        explicitName,
        canonicalName
      ]
        .map((v) => v?.trim() ?? "")
        .filter((v) => v.length >= 2 && v.toLowerCase() !== displayName.toLowerCase())
    )
  ).slice(0, 12);

  return {
    contextId,
    displayName,
    canonicalName,
    aliases,
    broadCategory: inferBroadCategoryFromProvider(domainHints.providerId)
  };
}

async function recordTabGlossaryContext(params: {
  tabId: number | undefined;
  url: string;
  targetLanguage: string;
  brief: TranslationBrief;
  primaryContextId: string;
  primaryContextDisplayName: string;
  matchedContextIds: string[];
}): Promise<void> {
  const { tabId, url, targetLanguage, brief, primaryContextId, primaryContextDisplayName } = params;
  if (typeof tabId !== "number") return;

  const store = getGlossaryStore();
  const contextIds = Array.from(new Set([primaryContextId, ...params.matchedContextIds])).filter(Boolean);
  const [storedEntries, allContexts] = await Promise.all([
    store.getEntriesForContexts(contextIds, targetLanguage),
    store.listContexts()
  ]);

  const contextNameMap = new Map<string, string>();
  for (const ctx of allContexts) {
    contextNameMap.set(ctx.id, ctx.displayName);
  }
  const resolvedPrimaryName = contextNameMap.get(primaryContextId) ?? primaryContextDisplayName;

  const storedByNorm = new Map<string, (typeof storedEntries)[number]>();
  for (const entry of storedEntries) {
    const existing = storedByNorm.get(entry.normSource);
    if (!existing || (entry.originLayer === "user" && existing.originLayer !== "user")) {
      storedByNorm.set(entry.normSource, entry);
    }
  }

  const terms: TabGlossaryTermItem[] = [];
  const seen = new Set<string>();
  for (const entry of brief.glossary) {
    const norm = normalizeGlossaryTermKey(entry.source);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    const stored = storedByNorm.get(norm);
    const entryContextId = stored?.contextId ?? primaryContextId;
    terms.push({
      id: stored?.id,
      contextId: entryContextId,
      contextDisplayName: contextNameMap.get(entryContextId) ?? resolvedPrimaryName,
      source: stored?.source ?? entry.source,
      target: stored?.target ?? entry.target,
      canonicalName: stored?.canonicalName ?? entry.canonicalName,
      originLayer: stored?.originLayer ?? (entry.sourceType === "user" ? "user" : "auto"),
      sourceType: stored?.sourceType ?? entry.sourceType,
      verified: stored?.verified ?? entry.verified,
      sourceUrl: stored?.sourceUrl ?? entry.sourceUrl,
      note: stored?.note ?? entry.note
    });
  }

  await persistTabGlossaryContext({
    tabId,
    url,
    domain: extractDomainFromUrl(url) ?? "",
    targetLanguage,
    contextId: primaryContextId,
    contextDisplayName: resolvedPrimaryName,
    matchedContextIds: contextIds,
    terms,
    updatedAt: Date.now()
  });
}

async function getLiveTabGlossaryContext(tabId: number): Promise<TabGlossaryContext | null> {
  const raw = await loadTabGlossaryContextRaw(tabId);
  if (!raw) return null;

  const store = getGlossaryStore();
  const contextIds = Array.from(
    new Set([raw.contextId, ...(raw.matchedContextIds ?? [])])
  ).filter(Boolean);
  const [allContexts, allEntriesRaw] = await Promise.all([
    store.listContexts(),
    store.getEntriesForContexts(contextIds, raw.targetLanguage, { includeDeleted: true })
  ]);
  const contextMap = new Map(allContexts.map((c) => [c.id, c]));
  const entryById = new Map(allEntriesRaw.map((e) => [e.id, e]));
  const entryByNorm = new Map<string, (typeof allEntriesRaw)[number]>();
  for (const entry of allEntriesRaw) {
    const prev = entryByNorm.get(entry.normSource);
    if (!prev || (entry.originLayer === "user" && prev.originLayer !== "user")) {
      entryByNorm.set(entry.normSource, entry);
    }
  }

  const nextTerms: TabGlossaryTermItem[] = [];
  const seenNorms = new Set<string>();

  for (const item of raw.terms) {
    const norm = normalizeGlossaryTermKey(item.source);
    if (!norm || seenNorms.has(norm)) continue;
    const stored = (item.id ? entryById.get(item.id) : undefined) ?? entryByNorm.get(norm);
    if (stored?.deleted) continue;
    seenNorms.add(norm);
    const ctxId = stored?.contextId ?? item.contextId;
    const ctxName =
      contextMap.get(ctxId)?.displayName ??
      (ctxId === raw.contextId ? raw.contextDisplayName : humanizeContextSlug(ctxId));
    nextTerms.push({
      id: stored?.id ?? item.id,
      contextId: ctxId,
      contextDisplayName: ctxName,
      source: stored?.source ?? item.source,
      target: stored?.target ?? item.target,
      canonicalName: stored?.canonicalName ?? item.canonicalName,
      originLayer: stored?.originLayer ?? item.originLayer,
      sourceType: stored?.sourceType ?? item.sourceType,
      verified: stored?.verified ?? item.verified,
      sourceUrl: stored?.sourceUrl ?? item.sourceUrl,
      note: stored?.note ?? item.note
    });
  }

  // Also surface recently added user terms in the primary context so popup shows newly created terms immediately
  const recentUserEntries = allEntriesRaw
    .filter((e) => !e.deleted && e.originLayer === "user" && e.contextId === raw.contextId)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  for (const entry of recentUserEntries) {
    if (seenNorms.has(entry.normSource)) continue;
    seenNorms.add(entry.normSource);
    nextTerms.unshift({
      id: entry.id,
      contextId: entry.contextId,
      contextDisplayName:
        contextMap.get(entry.contextId)?.displayName ?? raw.contextDisplayName,
      source: entry.source,
      target: entry.target,
      canonicalName: entry.canonicalName,
      originLayer: entry.originLayer,
      sourceType: entry.sourceType,
      verified: entry.verified,
      sourceUrl: entry.sourceUrl,
      note: entry.note
    });
  }

  const resolvedContextId = contextMap.has(raw.contextId)
    ? raw.contextId
    : (raw.matchedContextIds ?? []).find((id) => contextMap.has(id)) ?? raw.contextId;
  const resolvedContextName =
    contextMap.get(resolvedContextId)?.displayName ?? raw.contextDisplayName;

  return {
    ...raw,
    contextId: resolvedContextId,
    contextDisplayName: resolvedContextName,
    terms: nextTerms
  };
}

function clearBriefMemoryForLanguage(targetLanguage?: string): void {
  if (!targetLanguage) {
    briefUrlCache.clear();
    return;
  }
  const token = `::${targetLanguage}`;
  for (const key of Array.from(briefUrlCache.keys())) {
    if (key.includes(token)) {
      briefUrlCache.delete(key);
    }
  }
}

async function appendTabGlossaryTerms(
  tabId: number | undefined,
  extraEntries: GlossaryEntry[]
): Promise<void> {
  if (typeof tabId !== "number" || extraEntries.length === 0) return;
  const raw = await loadTabGlossaryContextRaw(tabId);
  if (!raw) return;

  const existingNorms = new Set(
    raw.terms.map((item) => normalizeGlossaryTermKey(item.source)).filter(Boolean)
  );
  const toAdd = extraEntries.filter((entry) => {
    const norm = normalizeGlossaryTermKey(entry.source);
    return Boolean(norm && !existingNorms.has(norm));
  });
  if (toAdd.length === 0) return;

  const store = getGlossaryStore();
  const contextIds = Array.from(
    new Set([raw.contextId, ...(raw.matchedContextIds ?? [])])
  ).filter(Boolean);
  const [storedEntries, allContexts] = await Promise.all([
    store.getEntriesForContexts(contextIds, raw.targetLanguage),
    store.listContexts()
  ]);
  const contextNameMap = new Map(allContexts.map((ctx) => [ctx.id, ctx.displayName]));
  const storedByNorm = new Map<string, (typeof storedEntries)[number]>();
  for (const entry of storedEntries) {
    const prev = storedByNorm.get(entry.normSource);
    if (!prev || (entry.originLayer === "user" && prev.originLayer !== "user")) {
      storedByNorm.set(entry.normSource, entry);
    }
  }

  const nextTerms: TabGlossaryTermItem[] = [...raw.terms];
  for (const entry of toAdd) {
    const norm = normalizeGlossaryTermKey(entry.source);
    if (!norm || existingNorms.has(norm)) continue;
    existingNorms.add(norm);
    const stored = storedByNorm.get(norm);
    const entryContextId = stored?.contextId ?? raw.contextId;
    nextTerms.push({
      id: stored?.id,
      contextId: entryContextId,
      contextDisplayName: contextNameMap.get(entryContextId) ?? raw.contextDisplayName,
      source: stored?.source ?? entry.source,
      target: stored?.target ?? entry.target,
      canonicalName: stored?.canonicalName ?? entry.canonicalName,
      originLayer: stored?.originLayer ?? (entry.sourceType === "user" ? "user" : "auto"),
      sourceType: stored?.sourceType ?? entry.sourceType,
      verified: stored?.verified ?? entry.verified,
      sourceUrl: stored?.sourceUrl ?? entry.sourceUrl,
      note: stored?.note ?? entry.note
    });
  }

  await persistTabGlossaryContext({
    ...raw,
    terms: nextTerms,
    updatedAt: Date.now()
  });
}

async function invalidateCachesForGlossaryTerms(params: {
  terms: string[];
  targetLanguage?: string;
  expectedTargetsByTerm?: Record<string, string | string[]>;
  preserveActiveBrief?: boolean;
}): Promise<void> {
  const uniqueTerms = Array.from(
    new Set(params.terms.map((t) => t.trim()).filter((t) => t.length > 0))
  );
  if (uniqueTerms.length === 0) return;

  clearBriefMemoryForLanguage(params.targetLanguage);
  try {
    const settings = await getSettings();
    if (settings.cacheMaxSizeMb > 0) {
      await getPersistentCache().invalidateEntriesMatchingTerms({
        targetLanguage: params.targetLanguage,
        terms: uniqueTerms,
        expectedTargetsByTerm: params.expectedTargetsByTerm
      });
    } else if (settings.cacheMaxSizeMb === 0) {
      await clearAllSessionTranslationCaches();
    }
  } catch {
    // Best-effort cache invalidation
  }
  void broadcastCacheInvalidated({
    terms: uniqueTerms,
    expectedTargetsByTerm: params.expectedTargetsByTerm,
    preserveActiveBrief: params.preserveActiveBrief
  });
}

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

function logTranslationSoundError(error: unknown): void {
  console.warn("YouCanRead could not play translation audio:", error);
}

const tabProgressTracker = new TabProgressTracker({
  onStateChange: (tabId, state) => {
    void contextMenuController.syncForTab(tabId);
    const sound = state?.status === "progress"
      ? playTranslationProgressSound(tabId)
      : stopTranslationProgressSound(tabId);
    void sound.catch(logTranslationSoundError);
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

async function broadcastCacheInvalidated(
  options?:
    | string
    | {
        domain?: string;
        terms?: string[];
        expectedTargetsByTerm?: Record<string, string | string[]>;
        preserveActiveBrief?: boolean;
      }
): Promise<void> {
  if (typeof chrome === "undefined" || typeof chrome.tabs?.query !== "function") return;
  const opts = typeof options === "string" ? { domain: options } : (options ?? {});
  const target = opts.domain ? normalizeCacheDomain(opts.domain) : "";
  const message: ContentMessage = {
    type: "CACHE_INVALIDATED",
    ...(target ? { domain: target } : {}),
    ...(opts.terms && opts.terms.length > 0 ? { terms: opts.terms } : {}),
    ...(opts.expectedTargetsByTerm && Object.keys(opts.expectedTargetsByTerm).length > 0
      ? { expectedTargetsByTerm: opts.expectedTargetsByTerm }
      : {}),
    ...(opts.preserveActiveBrief ? { preserveActiveBrief: true } : {})
  };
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

async function resolveReadTimeGlossaryMatchers(params: {
  tabId?: number;
  url?: string;
  origin?: string;
  targetLanguage: string;
}): Promise<CompiledTermMatcher[]> {
  try {
    const store = getGlossaryStore();
    const contextIdSet = new Set<string>();

    if (typeof params.tabId === "number") {
      const tabCtx = await loadTabGlossaryContextRaw(params.tabId);
      if (tabCtx && tabCtx.targetLanguage === params.targetLanguage) {
        if (tabCtx.contextId) contextIdSet.add(tabCtx.contextId);
        for (const id of tabCtx.matchedContextIds ?? []) {
          if (id) contextIdSet.add(id);
        }
      }
      const tabSessions = tabSessionIds.get(params.tabId);
      if (tabSessions) {
        for (const sid of tabSessions) {
          const meta = sessionPageMeta.get(sid);
          if (meta && meta.targetLanguage === params.targetLanguage && meta.matchedContextIds) {
            for (const id of meta.matchedContextIds) {
              if (id) contextIdSet.add(id);
            }
          }
        }
      }
    }

    if (contextIdSet.size === 0) {
      const probeUrl = params.url || params.origin || "";
      if (probeUrl) {
        const syntheticDigest: PageDigest = {
          url: probeUrl,
          title: "",
          lang: "",
          description: "",
          siteName: "",
          headings: [],
          candidateTerms: [],
          sampleText: ""
        };
        const hints = resolveDomainHints(syntheticDigest, params.targetLanguage);
        const matched = await store.matchContextsForPage(syntheticDigest, hints);
        for (const ctx of matched) {
          if (ctx.id) contextIdSet.add(ctx.id);
        }
      }
    }

    if (contextIdSet.size === 0) return [];
    return await store.compileReadTimeMatchersForContexts(
      Array.from(contextIdSet),
      params.targetLanguage
    );
  } catch {
    return [];
  }
}

function filterStaleIdentityEntries(
  entries: SerializedIdentityCacheEntry[],
  matchers: CompiledTermMatcher[],
  triggeredMultiWordTerms: Map<string, { term: string; targets: Set<string> }>
): SerializedIdentityCacheEntry[] {
  if (entries.length === 0 || matchers.length === 0) return entries;
  const fresh: SerializedIdentityCacheEntry[] = [];
  for (const entry of entries) {
    const staleBy = findStaleReadTimeMatchers(
      entry.source,
      entry.translated,
      matchers,
      entry.updatedAt
    );
    if (staleBy.length > 0) {
      for (const m of staleBy) {
        if (!m.isMultiWord) continue;
        const key = m.term.toLowerCase();
        let rec = triggeredMultiWordTerms.get(key);
        if (!rec) {
          rec = { term: m.term, targets: new Set<string>() };
          triggeredMultiWordTerms.set(key, rec);
        }
        for (const tVal of m.expectedTargetsLower ?? []) {
          rec.targets.add(tVal);
        }
      }
      continue;
    }
    fresh.push(entry);
  }
  return fresh;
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

  await ensureGlossaryReady();
  const glossaryStore = getGlossaryStore();
  const domainHints = resolveDomainHints(digest, targetLanguage);
  const pageSignalText = buildPageSignalText(digest);
  const matchedContexts = await glossaryStore.matchContextsForPage(digest, domainHints);
  const matchedContextIds = matchedContexts.map((c) => c.id);

  const translationStyle = normalizeTranslationStyle(requestedStyle ?? settings.translationStyle);
  const allowStyleFallback = settings.styleCacheBehavior === "reuse";

  rememberSessionPageMeta(sessionId, {
    url: digest.url,
    title: digest.title,
    targetLanguage,
    matchedContextIds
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
    const primaryMeta = resolvePrimaryContextMeta({
      brief: cachedBrief,
      digest,
      domainHints,
      matchedContexts
    });
    const overlayContextIds = Array.from(
      new Set([primaryMeta.contextId, ...matchedContextIds])
    );
    rememberSessionPageMeta(sessionId, {
      url: digest.url,
      title: digest.title,
      targetLanguage,
      matchedContextIds: overlayContextIds
    });
    const liveBrief = await glossaryStore.applyToBrief(
      cachedBrief,
      overlayContextIds,
      targetLanguage,
      pageSignalText
    );
    void recordTabGlossaryContext({
      tabId,
      url: digest.url,
      targetLanguage,
      brief: liveBrief,
      primaryContextId: primaryMeta.contextId,
      primaryContextDisplayName: primaryMeta.displayName,
      matchedContextIds: overlayContextIds
    });
    settleBriefDeferred(tabId, sessionId, liveBrief);
    return liveBrief;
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
  const originGlossary = originGlossaryKey
    ? settings.cacheMaxSizeMb > 0
      ? await persistent.getOriginGlossary(originGlossaryKey, settings.cacheMaxSizeMb)
      : await getOriginGlossaryFromSession(originGlossaryKey)
    : [];

  // Load matching real-world local glossary entries (including tombstones so deleted terms
  // are filtered out of originGlossary too), merge, then re-sort so page hits & user/verified
  // entries never get pushed past Stage 2's prompt slice limit by older origin entries.
  const localContextEntriesRaw = await glossaryStore.getEntriesForContexts(
    matchedContextIds,
    targetLanguage,
    { includeDeleted: true }
  );
  const deletedNormSources = new Set<string>();
  const activeLocalEntries: typeof localContextEntriesRaw = [];
  for (const entry of localContextEntriesRaw) {
    if (entry.deleted) {
      deletedNormSources.add(entry.normSource);
    } else {
      activeLocalEntries.push(entry);
    }
  }
  const filteredOriginGlossary =
    deletedNormSources.size > 0
      ? originGlossary.filter(
          (entry) => !deletedNormSources.has(normalizeGlossaryTermKey(entry.source))
        )
      : originGlossary;

  const plainPageSignal = stripInlineSlotTags(pageSignalText);
  const plainPageSignalLower = plainPageSignal.toLowerCase();
  const entryMatchesPageSignal = (entry: { source: string; canonicalName?: string }): boolean => {
    if (!plainPageSignal) return false;
    const srcMatcher = compileTermMatcher(entry.source);
    if (srcMatcher && srcMatcher.match(plainPageSignal, plainPageSignalLower)) return true;
    if (entry.canonicalName && entry.canonicalName.toLowerCase() !== entry.source.toLowerCase()) {
      const canonMatcher = compileTermMatcher(entry.canonicalName);
      if (canonMatcher && canonMatcher.match(plainPageSignal, plainPageSignalLower)) return true;
    }
    return false;
  };

  const localGlossaryEntries: GlossaryEntry[] = activeLocalEntries.map((entry) =>
    toGlossaryEntry(entry)
  );
  const mergedKnown = mergeGlossaryEntries(
    filteredOriginGlossary,
    localGlossaryEntries,
    Math.max(MAX_ORIGIN_GLOSSARY_TERMS * 2, localGlossaryEntries.length + filteredOriginGlossary.length),
    "source"
  );
  const hitCache = new Map<GlossaryEntry, number>();
  for (const entry of mergedKnown) {
    hitCache.set(entry, entryMatchesPageSignal(entry) ? 1 : 0);
  }
  mergedKnown.sort((a, b) => {
    const hitDiff = (hitCache.get(b) ?? 0) - (hitCache.get(a) ?? 0);
    if (hitDiff !== 0) return hitDiff;
    const aUser = a.sourceType === "user" ? 1 : 0;
    const bUser = b.sourceType === "user" ? 1 : 0;
    if (aUser !== bUser) return bUser - aUser;
    const aVerified = isVerifiedGlossaryEntry(a) ? 1 : 0;
    const bVerified = isVerifiedGlossaryEntry(b) ? 1 : 0;
    if (aVerified !== bVerified) return bVerified - aVerified;
    return scoreGlossaryAuthority(b) - scoreGlossaryAuthority(a);
  });
  const knownGlossary = mergedKnown.slice(0, MAX_ORIGIN_GLOSSARY_TERMS);

  const hintDomainSlugs = deriveSemanticDomainSlugs(domainHints.inferredContext);
  const lookupCachedTerm = async (query: {
    domain?: string;
    canonicalName?: string;
    term?: string;
  }) => {
    const querySlugs = query.domain ? deriveSemanticDomainSlugs({ domain: query.domain }) : [];
    const queryUnicodeSlug = query.domain ? normalizeGlossaryContextId(query.domain) : "";
    const candidateContextIds = Array.from(
      new Set(
        [queryUnicodeSlug, ...querySlugs, ...matchedContextIds, ...hintDomainSlugs].filter(Boolean)
      )
    ).slice(0, 8);

    const localHit = await glossaryStore.lookupTerm({
      contextIds: candidateContextIds,
      targetLanguage,
      canonicalName: query.canonicalName,
      term: query.term
    });
    if (localHit) {
      return toGlossaryEntry(localHit);
    }

    if (candidateContextIds.length === 0) return null;
    if (settings.cacheMaxSizeMb > 0) {
      return persistent.lookupDomainGlossaryTerm({
        domainSlugs: candidateContextIds,
        targetLanguage,
        canonicalName: query.canonicalName,
        term: query.term,
        maxSizeMb: settings.cacheMaxSizeMb
      });
    }
    return lookupDomainGlossaryTermFromSession({
      domainSlugs: candidateContextIds,
      targetLanguage,
      canonicalName: query.canonicalName,
      term: query.term
    });
  };

  try {
    const analyzedBrief = await analyzePageContext({
      auth: settings.auth,
      model,
      targetLanguage,
      translationStyle,
      digest,
      knownGlossary,
      domainHints,
      lookupCachedTerm,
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

    const primaryMeta = resolvePrimaryContextMeta({
      brief: analyzedBrief,
      digest,
      domainHints,
      matchedContexts
    });

    const learnedFromDomain = extractDomainFromUrl(digest.url) ?? undefined;
    const taggedGlossary = analyzedBrief.glossary.map((entry) =>
      learnedFromDomain && !entry.learnedFromDomain
        ? { ...entry, learnedFromDomain }
        : entry
    );
    // Persist only externally verified entries (excluding user entries which are already stored)
    // to the dedicated local GlossaryStore — always active even when site cache is 0 MB.
    const verifiedAutoGlossary = taggedGlossary.filter(
      (entry) => isVerifiedGlossaryEntry(entry) && entry.sourceType !== "user"
    );
    const verifiedAllGlossary = taggedGlossary.filter((entry) => isVerifiedGlossaryEntry(entry));

    const ingestedContextIds: string[] = [];
    const changedAutoTerms: Array<{
      source: string;
      target: string;
      canonicalName?: string;
    }> = [];

    if (verifiedAutoGlossary.length > 0) {
      const groupedByContext = new Map<
        string,
        {
          displayName: string;
          canonicalName: string;
          aliases: string[];
          entries: GlossaryEntry[];
        }
      >();
      for (const entry of verifiedAutoGlossary) {
        const targetMeta = resolveAutoEntryContextTarget(entry, primaryMeta);
        const existingGroup = groupedByContext.get(targetMeta.contextId);
        if (existingGroup) {
          existingGroup.entries.push(entry);
        } else {
          groupedByContext.set(targetMeta.contextId, {
            displayName: targetMeta.displayName,
            canonicalName: targetMeta.canonicalName,
            aliases: targetMeta.aliases,
            entries: [entry]
          });
        }
      }

      for (const [ctxId, group] of groupedByContext) {
        try {
          const ingestRes = await glossaryStore.ingestAutoTerms({
            contextId: ctxId,
            contextName: group.displayName,
            canonicalName: group.canonicalName,
            aliases: group.aliases,
            broadCategory: primaryMeta.broadCategory,
            targetLanguage,
            entries: group.entries
          });
          ingestedContextIds.push(ingestRes.context.id);
          if (ingestRes.changedTerms.length > 0) {
            changedAutoTerms.push(...ingestRes.changedTerms);
          }
        } catch {
          // Non-fatal: continue persisting remaining contexts
        }
      }
    }

    const overlayContextIds = Array.from(
      new Set([primaryMeta.contextId, ...matchedContextIds, ...ingestedContextIds])
    );
    rememberSessionPageMeta(sessionId, {
      url: digest.url,
      title: digest.title,
      targetLanguage,
      matchedContextIds: overlayContextIds
    });

    const brief = await glossaryStore.applyToBrief(
      analyzedBrief,
      overlayContextIds,
      targetLanguage,
      pageSignalText
    );

    // Surgically invalidate stale cached blocks on earlier pages that mentioned newly learned
    // or updated auto terms, BEFORE storing the fresh brief (preserving already-correct blocks).
    if (changedAutoTerms.length > 0) {
      const expectedTargetsByTerm: Record<string, string> = {};
      const changedSources: string[] = [];
      for (const item of changedAutoTerms) {
        changedSources.push(item.source);
        expectedTargetsByTerm[item.source.trim().toLowerCase()] = item.target;
        if (
          item.canonicalName &&
          item.canonicalName.trim().toLowerCase() !== item.source.trim().toLowerCase()
        ) {
          changedSources.push(item.canonicalName);
          expectedTargetsByTerm[item.canonicalName.trim().toLowerCase()] = item.target;
        }
      }
      await invalidateCachesForGlossaryTerms({
        terms: changedSources,
        targetLanguage,
        expectedTargetsByTerm,
        preserveActiveBrief: true
      });
    }

    rememberBriefInMemory(urlKey, brief);

    void recordTabGlossaryContext({
      tabId,
      url: digest.url,
      targetLanguage,
      brief,
      primaryContextId: primaryMeta.contextId,
      primaryContextDisplayName: primaryMeta.displayName,
      matchedContextIds: overlayContextIds
    });

    if (settings.cacheMaxSizeMb > 0) {
      void persistent.putBrief(urlKey, brief, settings.cacheMaxSizeMb);
      if (originGlossaryKey && verifiedAllGlossary.length > 0) {
        void persistent.mergeOriginGlossary(
          originGlossaryKey,
          verifiedAllGlossary,
          settings.cacheMaxSizeMb
        );
      }
    } else {
      void setCachedBriefInSession(urlKey, brief);
      if (originGlossaryKey && verifiedAllGlossary.length > 0) {
        void mergeOriginGlossaryInSession(originGlossaryKey, verifiedAllGlossary);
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
    const cached = await resolveCachedBrief({
      routeKey: routeSig.normalizedKey,
      targetLanguage,
      translationStyle,
      allowFallback: settings.styleCacheBehavior === "reuse",
      maxSizeMb: settings.cacheMaxSizeMb
    });
    if (!cached) return null;
    try {
      await ensureGlossaryReady();
      const tabCtx = typeof tabId === "number" ? await loadTabGlossaryContextRaw(tabId) : null;
      const contextIds = tabCtx?.matchedContextIds ?? [];
      if (contextIds.length > 0) {
        return getGlossaryStore().applyToBrief(cached, contextIds, targetLanguage);
      }
    } catch {
      // Fall back to cached brief
    }
    return cached;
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
      await ensureGlossaryReady();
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

      let routeEntries: SerializedIdentityCacheEntry[];
      let originUiEntries: SerializedIdentityCacheEntry[];
      let fallbackRouteEntries: SerializedIdentityCacheEntry[];
      let fallbackOriginUiEntries: SerializedIdentityCacheEntry[];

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
        routeEntries = routeResult.primary;
        originUiEntries = originResult.primary;
        fallbackRouteEntries = routeResult.fallback;
        fallbackOriginUiEntries = originResult.fallback;
      } else {
        [routeEntries, originUiEntries, fallbackRouteEntries, fallbackOriginUiEntries] =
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
      }

      if (
        routeEntries.length > 0 ||
        originUiEntries.length > 0 ||
        fallbackRouteEntries.length > 0 ||
        fallbackOriginUiEntries.length > 0
      ) {
        const readTimeMatchers = await resolveReadTimeGlossaryMatchers({
          tabId: sender.tab?.id,
          url: sender.tab?.url || request.routeKey,
          origin: request.origin,
          targetLanguage: request.targetLanguage
        });
        if (readTimeMatchers.length > 0) {
          const triggeredMultiWordTerms = new Map<
            string,
            { term: string; targets: Set<string> }
          >();
          routeEntries = filterStaleIdentityEntries(
            routeEntries,
            readTimeMatchers,
            triggeredMultiWordTerms
          );
          originUiEntries = filterStaleIdentityEntries(
            originUiEntries,
            readTimeMatchers,
            triggeredMultiWordTerms
          );
          fallbackRouteEntries = filterStaleIdentityEntries(
            fallbackRouteEntries,
            readTimeMatchers,
            triggeredMultiWordTerms
          );
          fallbackOriginUiEntries = filterStaleIdentityEntries(
            fallbackOriginUiEntries,
            readTimeMatchers,
            triggeredMultiWordTerms
          );

          if (triggeredMultiWordTerms.size > 0 && settings.cacheMaxSizeMb > 0) {
            const terms: string[] = [];
            const expectedTargetsByTerm: Record<string, string | string[]> = {};
            for (const [key, rec] of triggeredMultiWordTerms.entries()) {
              terms.push(rec.term);
              const targets = Array.from(rec.targets);
              if (targets.length === 1) {
                expectedTargetsByTerm[key] = targets[0]!;
              } else if (targets.length > 1) {
                expectedTargetsByTerm[key] = targets;
              }
            }
            const domain = extractDomainFromUrl(request.origin) ?? undefined;
            void getPersistentCache()
              .invalidateEntriesMatchingTerms({
                targetLanguage: request.targetLanguage,
                domain,
                terms,
                expectedTargetsByTerm
              })
              .catch(() => {});
          }
        }
      }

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
      await ensureGlossaryReady();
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
      const readTimeMatchers = await resolveReadTimeGlossaryMatchers({
        tabId: sender.tab?.id,
        url: sender.tab?.url,
        origin: safeOrigin,
        targetLanguage: request.targetLanguage
      });
      const result = await getPersistentCache().lookupContentEntriesWithFallback({
        origin: safeOrigin,
        targetLanguage: request.targetLanguage,
        modelId,
        translationStyle,
        fallbackStyles,
        items: request.items,
        maxSizeMb: settings.cacheMaxSizeMb,
        staleMatchers: readTimeMatchers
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
            targetLanguage: request.payload.targetLanguage,
            matchedContextIds: savedMeta?.matchedContextIds
          });
        }

        // Match local glossary terms against THIS batch's block texts (catching terms in
        // sidebars, nav links, related guides, or below-the-fold sections missed by Stage 2)
        // and pass them via userPayload.batchGlossary so the system prompt stays KV-cacheable.
        let batchGlossary: GlossaryEntry[] | undefined;
        try {
          await ensureGlossaryReady();
          const glossaryStore = getGlossaryStore();
          let contextIds = savedMeta?.matchedContextIds ?? [];
          if (contextIds.length === 0 && typeof sender.tab?.id === "number") {
            const tabCtx = await loadTabGlossaryContextRaw(sender.tab.id);
            if (tabCtx && tabCtx.targetLanguage === request.payload.targetLanguage) {
              contextIds = Array.from(
                new Set([tabCtx.contextId, ...(tabCtx.matchedContextIds ?? [])].filter(Boolean))
              );
            }
          }
          if (contextIds.length === 0) {
            const brief = request.payload.brief;
            const syntheticDigest: PageDigest = {
              url: resolvedUrl,
              title: resolvedTitle,
              lang: "",
              description: brief.summary || "",
              siteName: brief.pageContext?.website || "",
              headings: [],
              candidateTerms: [],
              sampleText: ""
            };
            const hints = resolvedUrl
              ? resolveDomainHints(syntheticDigest, request.payload.targetLanguage)
              : undefined;
            const matched = await glossaryStore.matchContextsForPage(syntheticDigest, hints);
            const fallbackSlug = normalizeGlossaryContextId(
              brief.pageContext?.product || brief.pageContext?.franchise || brief.domain || ""
            );
            contextIds = Array.from(
              new Set(
                [
                  ...matched.map((c) => c.id),
                  ...(fallbackSlug && isMeaningfulDomainSlug(fallbackSlug) ? [fallbackSlug] : [])
                ].filter(Boolean)
              )
            );
          }
          if (contextIds.length > 0) {
            const matchedEntries = await glossaryStore.matchEntriesForText({
              contextIds,
              targetLanguage: request.payload.targetLanguage,
              texts: request.payload.items.map((item) => item.text),
              excludeSources: request.payload.brief.glossary.map((g) => g.source),
              maxResults: 30
            });
            if (matchedEntries.length > 0) {
              batchGlossary = matchedEntries;
              void appendTabGlossaryTerms(sender.tab?.id, matchedEntries);
            }
          }
        } catch {
          // Non-fatal: proceed with brief glossary alone
        }

        return translateBatch({
          auth: settings.auth,
          model,
          payload: {
            ...request.payload,
            translationStyle,
            ...(batchGlossary ? { batchGlossary } : {})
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
      if (sender.frameId === 0 && sender.tab?.id !== undefined) {
        void stopTranslationProgressSound(sender.tab.id).catch(logTranslationSoundError);
      }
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
      if (
        (request.status === "done" || request.status === "warning") &&
        request.playCompletionSound &&
        sender.frameId === 0 &&
        sender.tab?.id !== undefined
      ) {
        await playTranslationCompletionSound(sender.tab.id).catch(logTranslationSoundError);
      }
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

    case "GET_GLOSSARY_SNAPSHOT": {
      await ensureGlossaryReady();
      const snapshot = await getGlossaryStore().getSnapshot({
        targetLanguage: request.targetLanguage,
        contextId: request.contextId
      });
      return { ok: true, data: snapshot };
    }

    case "GET_GLOSSARY_OVERVIEW": {
      await ensureGlossaryReady();
      const overview = await getGlossaryStore().getOverview();
      return { ok: true, data: overview };
    }

    case "QUERY_GLOSSARY_TERMS": {
      await ensureGlossaryReady();
      const page = await getGlossaryStore().queryTerms(request.query);
      return { ok: true, data: page };
    }

    case "UPSERT_GLOSSARY_TERM": {
      await ensureGlossaryReady();
      const store = getGlossaryStore();
      const result = await store.upsertUserTerm(request.entry);
      await invalidateCachesForGlossaryTerms({
        targetLanguage: result.entry.targetLanguage,
        terms: [
          ...result.invalidatedTerms,
          result.entry.canonicalName ?? ""
        ]
      });
      return {
        ok: true,
        data: {
          entry: result.entry,
          context: result.context
        }
      };
    }

    case "DELETE_GLOSSARY_TERMS": {
      await ensureGlossaryReady();
      const store = getGlossaryStore();
      const result = await store.deleteTerms(request.ids);
      for (const lang of result.affectedLanguages) {
        await invalidateCachesForGlossaryTerms({
          targetLanguage: lang,
          terms: result.affectedTerms
        });
      }
      return { ok: true, data: { deletedIds: result.deletedIds } };
    }

    case "MOVE_GLOSSARY_TERMS": {
      await ensureGlossaryReady();
      const store = getGlossaryStore();
      const result = await store.moveTerms(request.ids, {
        contextId: request.targetContextId,
        contextName: request.targetContextName
      });
      clearBriefMemoryForLanguage();
      return {
        ok: true,
        data: {
          movedCount: result.movedCount,
          targetContext: result.targetContext
        }
      };
    }

    case "RENAME_GLOSSARY_CONTEXT": {
      await ensureGlossaryReady();
      const store = getGlossaryStore();
      const context = await store.renameContext(
        request.contextId,
        request.displayName,
        request.aliases
      );
      return { ok: true, data: { context } };
    }

    case "MERGE_GLOSSARY_CONTEXTS": {
      await ensureGlossaryReady();
      const store = getGlossaryStore();
      const result = await store.mergeContexts(
        request.sourceContextId,
        request.targetContextId
      );
      clearBriefMemoryForLanguage();
      return {
        ok: true,
        data: {
          targetContext: result.targetContext,
          mergedCount: result.mergedCount
        }
      };
    }

    case "DELETE_GLOSSARY_CONTEXT": {
      await ensureGlossaryReady();
      const store = getGlossaryStore();
      const result = await store.deleteContext(request.contextId);
      for (const lang of result.affectedLanguages) {
        await invalidateCachesForGlossaryTerms({
          targetLanguage: lang,
          terms: result.affectedTerms
        });
      }
      return { ok: true, data: { deletedCount: result.deletedCount } };
    }

    case "GET_TAB_GLOSSARY_CONTEXT": {
      await ensureGlossaryReady();
      const tabContext = await getLiveTabGlossaryContext(request.tabId);
      return { ok: true, data: tabContext };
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

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  const settings = changes[SETTINGS_KEY];
  if (areaName === "local" && settings && settings.newValue?.progressSoundEnabled !== true) {
    void stopTranslationProgressSound().catch(logTranslationSoundError);
  }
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
  void clearTabGlossaryContext(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    abortTabSessions(tabId);
    void clearTabGlossaryContext(tabId);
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
