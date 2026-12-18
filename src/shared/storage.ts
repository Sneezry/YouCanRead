import {
  DEFAULT_TARGET_LANGUAGE,
  isSupportedTargetLanguage,
  resolveDefaultTargetLanguage
} from "./languages.js";
import {
  DEFAULT_CACHE_MAX_SIZE_MB,
  normalizeCacheMaxSizeMb
} from "./cachePolicy.js";
import {
  findMatchingGlossaryEntry,
  isVerifiedGlossaryEntry,
  mergeGlossaryEntries
} from "./persistentCache.js";
import {
  DEFAULT_STYLE_CACHE_BEHAVIOR,
  DEFAULT_TRANSLATION_STYLE,
  normalizeStyleCacheBehavior,
  normalizeTranslationStyle
} from "./translationStyle.js";
import { extractDomainFromCacheKey, normalizeCacheDomain } from "./urlRoute.js";
import type {
  DeviceFlowState,
  ExtensionSettings,
  GlossaryEntry,
  ModelOption,
  SerializedIdentityCacheEntry,
  TranslationBrief
} from "./types.js";

export const SETTINGS_KEY = "youcanread_settings_v1";
const COPILOT_SESSION_KEY = "youcanread_copilot_session_v1";
const DEVICE_FLOW_KEY = "youcanread_device_flow_v1";
const BRIEF_CACHE_KEY = "youcanread_brief_cache_v1";
const ORIGIN_GLOSSARY_CACHE_KEY = "youcanread_origin_glossary_v1";
const DOMAIN_GLOSSARY_CACHE_KEY = "youcanread_domain_glossary_v1";
const ORIGIN_UI_CACHE_KEY = "youcanread_origin_ui_cache_v1";
const ROUTE_IDENTITY_CACHE_KEY = "youcanread_route_identity_cache_v1";
const ORIGIN_UI_IDENTITY_CACHE_KEY = "youcanread_origin_ui_identity_cache_v1";

const BRIEF_CACHE_MAX_ENTRIES = 50;

const ORIGIN_GLOSSARY_MAX_ORIGINS = 30;
const ORIGIN_GLOSSARY_MAX_TERMS = 60;
const DOMAIN_GLOSSARY_MAX_DOMAINS = 30;
const DOMAIN_GLOSSARY_MAX_TERMS = 100;

const ORIGIN_UI_MAX_ORIGINS = 25;
const ORIGIN_UI_MAX_ITEMS = 120;

const ROUTE_IDENTITY_MAX_SCOPES = 20;
const ROUTE_IDENTITY_MAX_ITEMS = 250;

const ORIGIN_UI_IDENTITY_MAX_SCOPES = 25;
const ORIGIN_UI_IDENTITY_MAX_ITEMS = 200;

interface StoredBriefRecord {
  brief: TranslationBrief;
  updatedAt: number;
}

interface StoredOriginGlossaryRecord {
  entries: GlossaryEntry[];
  updatedAt: number;
}

interface StoredOriginUiRecord {
  entries: Record<string, string>;
  updatedAt: number;
}

interface StoredIdentityScopeRecord {
  entries: SerializedIdentityCacheEntry[];
  updatedAt: number;
}

export interface CachedCopilotSession {
  token: string;
  expiresAt: number;
  apiBaseUrl: string;
  directBearer?: boolean;
}

export const DEFAULT_SETTINGS: ExtensionSettings = {
  auth: null,
  selectedModel: "",
  targetLanguage: DEFAULT_TARGET_LANGUAGE,
  translationStyle: DEFAULT_TRANSLATION_STYLE,
  styleCacheBehavior: DEFAULT_STYLE_CACHE_BEHAVIOR,
  completionSoundEnabled: true,
  progressSoundEnabled: false,
  cachedModels: [],
  cacheMaxSizeMb: DEFAULT_CACHE_MAX_SIZE_MB
};

export async function getSettings(): Promise<ExtensionSettings> {
  const result = await chrome.storage.local.get(SETTINGS_KEY);
  const stored = result[SETTINGS_KEY] as Partial<ExtensionSettings> | undefined;
  return {
    auth: stored?.auth ?? null,
    selectedModel: stored?.selectedModel ?? "",
    targetLanguage: isSupportedTargetLanguage(stored?.targetLanguage)
      ? stored.targetLanguage
      : resolveDefaultTargetLanguage(),
    translationStyle: normalizeTranslationStyle(stored?.translationStyle),
    styleCacheBehavior: normalizeStyleCacheBehavior(stored?.styleCacheBehavior),
    completionSoundEnabled: stored?.completionSoundEnabled !== false,
    progressSoundEnabled: stored?.progressSoundEnabled === true,
    cachedModels: Array.isArray(stored?.cachedModels) ? stored.cachedModels : [],
    cacheMaxSizeMb: normalizeCacheMaxSizeMb(stored?.cacheMaxSizeMb)
  };
}

/**
 * Persists the initial default settings on first installation without
 * overwriting any valid user-chosen target language already stored.
 */
export async function ensureInitialSettings(): Promise<ExtensionSettings> {
  const result = await chrome.storage.local.get(SETTINGS_KEY);
  const stored = result[SETTINGS_KEY] as Partial<ExtensionSettings> | undefined;
  if (stored && isSupportedTargetLanguage(stored.targetLanguage)) {
    return getSettings();
  }
  const initial: ExtensionSettings = {
    auth: stored?.auth ?? null,
    selectedModel: stored?.selectedModel ?? "",
    targetLanguage: resolveDefaultTargetLanguage(),
    translationStyle: normalizeTranslationStyle(stored?.translationStyle),
    styleCacheBehavior: normalizeStyleCacheBehavior(stored?.styleCacheBehavior),
    completionSoundEnabled: stored?.completionSoundEnabled !== false,
    progressSoundEnabled: stored?.progressSoundEnabled === true,
    cachedModels: Array.isArray(stored?.cachedModels) ? stored.cachedModels : [],
    cacheMaxSizeMb: normalizeCacheMaxSizeMb(stored?.cacheMaxSizeMb)
  };
  await chrome.storage.local.set({ [SETTINGS_KEY]: initial });
  return initial;
}

export async function saveSettings(patch: Partial<ExtensionSettings>): Promise<ExtensionSettings> {
  const current = await getSettings();
  const next: ExtensionSettings = {
    ...current,
    ...patch,
    translationStyle:
      patch.translationStyle !== undefined
        ? normalizeTranslationStyle(patch.translationStyle)
        : current.translationStyle,
    styleCacheBehavior:
      patch.styleCacheBehavior !== undefined
        ? normalizeStyleCacheBehavior(patch.styleCacheBehavior)
        : current.styleCacheBehavior,
    cacheMaxSizeMb:
      patch.cacheMaxSizeMb !== undefined
        ? normalizeCacheMaxSizeMb(patch.cacheMaxSizeMb)
        : current.cacheMaxSizeMb
  };
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

export async function getCachedCopilotSession(): Promise<CachedCopilotSession | null> {
  const area = chrome.storage.session ?? chrome.storage.local;
  const result = await area.get(COPILOT_SESSION_KEY);
  return (result[COPILOT_SESSION_KEY] as CachedCopilotSession | undefined) ?? null;
}

export async function setCachedCopilotSession(session: CachedCopilotSession | null): Promise<void> {
  const area = chrome.storage.session ?? chrome.storage.local;
  if (!session) {
    await area.remove(COPILOT_SESSION_KEY);
    return;
  }
  await area.set({ [COPILOT_SESSION_KEY]: session });
}

export async function getDeviceFlowState(): Promise<DeviceFlowState> {
  const area = chrome.storage.session ?? chrome.storage.local;
  const result = await area.get(DEVICE_FLOW_KEY);
  return (result[DEVICE_FLOW_KEY] as DeviceFlowState | undefined) ?? { status: "idle" };
}

export async function setDeviceFlowState(state: DeviceFlowState): Promise<void> {
  const area = chrome.storage.session ?? chrome.storage.local;
  await area.set({ [DEVICE_FLOW_KEY]: state });
}

function getSessionStorageArea(): chrome.storage.StorageArea | null {
  if (typeof chrome === "undefined" || !chrome.storage) return null;
  return chrome.storage.session ?? chrome.storage.local ?? null;
}

function pruneMapByLru<T extends { updatedAt: number }>(
  map: Record<string, T>,
  maxEntries: number
): Record<string, T> {
  const live = Object.entries(map).filter(([, v]) => Boolean(v));
  if (live.length <= maxEntries) {
    return map;
  }
  live.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  const kept = live.slice(0, maxEntries);
  const out: Record<string, T> = {};
  for (const [k, v] of kept) {
    out[k] = v;
  }
  return out;
}

export async function getCachedBriefFromSession(key: string): Promise<TranslationBrief | null> {
  const area = getSessionStorageArea();
  if (!area) return null;
  try {
    const result = await area.get(BRIEF_CACHE_KEY);
    const store = (result[BRIEF_CACHE_KEY] as Record<string, StoredBriefRecord> | undefined) ?? {};
    const entry = store[key];
    if (!entry) return null;
    return entry.brief;
  } catch {
    return null;
  }
}

/**
 * Looks up the most recently updated session-cached brief among candidate keys
 * (used when `styleCacheBehavior === "reuse"` falls back across styles).
 */
export async function getMostRecentBriefFromSession(
  keys: string[]
): Promise<TranslationBrief | null> {
  if (keys.length === 0) return null;
  const area = getSessionStorageArea();
  if (!area) return null;
  try {
    const result = await area.get(BRIEF_CACHE_KEY);
    const store = (result[BRIEF_CACHE_KEY] as Record<string, StoredBriefRecord> | undefined) ?? {};
    let best: StoredBriefRecord | null = null;
    for (const key of keys) {
      const entry = store[key];
      if (!entry?.brief) continue;
      if (!best || entry.updatedAt > best.updatedAt) {
        best = entry;
      }
    }
    return best ? best.brief : null;
  } catch {
    return null;
  }
}

export async function setCachedBriefInSession(
  key: string,
  brief: TranslationBrief
): Promise<void> {
  const area = getSessionStorageArea();
  if (!area) return;
  try {
    const now = Date.now();
    const result = await area.get(BRIEF_CACHE_KEY);
    const store = (result[BRIEF_CACHE_KEY] as Record<string, StoredBriefRecord> | undefined) ?? {};
    store[key] = { brief, updatedAt: now };
    const pruned = pruneMapByLru(store, BRIEF_CACHE_MAX_ENTRIES);
    await area.set({ [BRIEF_CACHE_KEY]: pruned });
  } catch {
    // Non-fatal cache write failure
  }
}

export async function getOriginGlossaryFromSession(
  originKey: string
): Promise<GlossaryEntry[]> {
  const area = getSessionStorageArea();
  if (!area) return [];
  try {
    const result = await area.get(ORIGIN_GLOSSARY_CACHE_KEY);
    const store =
      (result[ORIGIN_GLOSSARY_CACHE_KEY] as Record<string, StoredOriginGlossaryRecord> | undefined) ??
      {};
    const entry = store[originKey];
    if (!entry) return [];
    return Array.isArray(entry.entries) ? entry.entries : [];
  } catch {
    return [];
  }
}

export async function mergeOriginGlossaryInSession(
  originKey: string,
  incoming: GlossaryEntry[]
): Promise<void> {
  if (incoming.length === 0) return;
  const area = getSessionStorageArea();
  if (!area) return;
  try {
    const now = Date.now();
    const result = await area.get(ORIGIN_GLOSSARY_CACHE_KEY);
    const store =
      (result[ORIGIN_GLOSSARY_CACHE_KEY] as Record<string, StoredOriginGlossaryRecord> | undefined) ??
      {};
    const existing = store[originKey]?.entries ?? [];
    const mergedList = mergeGlossaryEntries(existing, incoming, ORIGIN_GLOSSARY_MAX_TERMS, "source");
    store[originKey] = { entries: mergedList, updatedAt: now };
    const pruned = pruneMapByLru(store, ORIGIN_GLOSSARY_MAX_ORIGINS);
    await area.set({ [ORIGIN_GLOSSARY_CACHE_KEY]: pruned });
  } catch {
    // Non-fatal
  }
}

export async function getDomainGlossaryFromSession(
  domainSlug: string,
  targetLanguage: string
): Promise<GlossaryEntry[]> {
  const area = getSessionStorageArea();
  const slug = domainSlug.trim().toLowerCase();
  if (!area || !slug || !targetLanguage) return [];
  try {
    const result = await area.get(DOMAIN_GLOSSARY_CACHE_KEY);
    const store =
      (result[DOMAIN_GLOSSARY_CACHE_KEY] as Record<string, StoredOriginGlossaryRecord> | undefined) ??
      {};
    const entry = store[`${targetLanguage}::${slug}`];
    if (!entry) return [];
    return Array.isArray(entry.entries) ? entry.entries : [];
  } catch {
    return [];
  }
}

export async function listDomainGlossarySlugsFromSession(
  targetLanguage: string
): Promise<string[]> {
  const area = getSessionStorageArea();
  if (!area || !targetLanguage) return [];
  try {
    const result = await area.get(DOMAIN_GLOSSARY_CACHE_KEY);
    const store =
      (result[DOMAIN_GLOSSARY_CACHE_KEY] as Record<string, StoredOriginGlossaryRecord> | undefined) ??
      {};
    const prefix = `${targetLanguage}::`;
    return Object.keys(store)
      .filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length))
      .filter(Boolean);
  } catch {
    return [];
  }
}

export async function lookupDomainGlossaryTermFromSession(params: {
  domainSlugs: string[];
  targetLanguage: string;
  canonicalName?: string;
  term?: string;
}): Promise<GlossaryEntry | null> {
  if (params.domainSlugs.length === 0 || !params.targetLanguage) return null;
  const entries: GlossaryEntry[] = [];
  for (const slug of params.domainSlugs) {
    const list = await getDomainGlossaryFromSession(slug, params.targetLanguage);
    entries.push(...list);
  }
  return findMatchingGlossaryEntry(entries, {
    canonicalName: params.canonicalName,
    term: params.term,
    requireVerifiedOrHigh: true
  });
}

export async function mergeDomainGlossaryInSession(
  domainSlug: string,
  targetLanguage: string,
  incoming: GlossaryEntry[]
): Promise<void> {
  const slug = domainSlug.trim().toLowerCase();
  if (!slug || !targetLanguage || incoming.length === 0) return;
  const eligible = incoming.filter((entry) => isVerifiedGlossaryEntry(entry));
  if (eligible.length === 0) return;
  const area = getSessionStorageArea();
  if (!area) return;
  try {
    const now = Date.now();
    const result = await area.get(DOMAIN_GLOSSARY_CACHE_KEY);
    const store =
      (result[DOMAIN_GLOSSARY_CACHE_KEY] as Record<string, StoredOriginGlossaryRecord> | undefined) ??
      {};
    const key = `${targetLanguage}::${slug}`;
    const existing = store[key]?.entries ?? [];
    const mergedList = mergeGlossaryEntries(existing, eligible, DOMAIN_GLOSSARY_MAX_TERMS, "entity");
    store[key] = { entries: mergedList, updatedAt: now };
    const pruned = pruneMapByLru(store, DOMAIN_GLOSSARY_MAX_DOMAINS);
    await area.set({ [DOMAIN_GLOSSARY_CACHE_KEY]: pruned });
  } catch {
    // Non-fatal
  }
}

export async function getOriginUiCacheFromSession(
  uiScopeKey: string
): Promise<Record<string, string>> {
  const area = getSessionStorageArea();
  if (!area) return {};
  try {
    const result = await area.get(ORIGIN_UI_CACHE_KEY);
    const store =
      (result[ORIGIN_UI_CACHE_KEY] as Record<string, StoredOriginUiRecord> | undefined) ?? {};
    const record = store[uiScopeKey];
    if (!record) return {};
    return record.entries ?? {};
  } catch {
    return {};
  }
}

export async function mergeOriginUiCacheInSession(
  uiScopeKey: string,
  incoming: Record<string, string>
): Promise<void> {
  const keys = Object.keys(incoming);
  if (keys.length === 0) return;
  const area = getSessionStorageArea();
  if (!area) return;
  try {
    const now = Date.now();
    const result = await area.get(ORIGIN_UI_CACHE_KEY);
    const store =
      (result[ORIGIN_UI_CACHE_KEY] as Record<string, StoredOriginUiRecord> | undefined) ?? {};
    const existing = store[uiScopeKey]?.entries ?? {};
    const merged: Record<string, string> = { ...existing };
    for (const k of keys) {
      const val = incoming[k];
      if (typeof val === "string" && val.trim()) {
        merged[k] = val;
      }
    }
    // Cap per-origin UI entries to keep session storage compact
    const allEntries = Object.entries(merged);
    const trimmedEntries =
      allEntries.length > ORIGIN_UI_MAX_ITEMS
        ? allEntries.slice(allEntries.length - ORIGIN_UI_MAX_ITEMS)
        : allEntries;
    const capped: Record<string, string> = {};
    for (const [k, v] of trimmedEntries) {
      capped[k] = v;
    }
    store[uiScopeKey] = { entries: capped, updatedAt: now };
    const pruned = pruneMapByLru(store, ORIGIN_UI_MAX_ORIGINS);
    await area.set({ [ORIGIN_UI_CACHE_KEY]: pruned });
  } catch {
    // Non-fatal
  }
}

async function getIdentityScopeFromSession(
  storageKey: string,
  scopeKey: string
): Promise<SerializedIdentityCacheEntry[]> {
  const area = getSessionStorageArea();
  if (!area || !scopeKey) return [];
  try {
    const result = await area.get(storageKey);
    const store =
      (result[storageKey] as Record<string, StoredIdentityScopeRecord> | undefined) ?? {};
    const record = store[scopeKey];
    if (!record) return [];
    return Array.isArray(record.entries) ? record.entries : [];
  } catch {
    return [];
  }
}

async function mergeIdentityScopeInSession(
  storageKey: string,
  scopeKey: string,
  incoming: SerializedIdentityCacheEntry[],
  maxScopes: number,
  maxItemsPerScope: number
): Promise<void> {
  if (!scopeKey || incoming.length === 0) return;
  const area = getSessionStorageArea();
  if (!area) return;
  try {
    const now = Date.now();
    const result = await area.get(storageKey);
    const store =
      (result[storageKey] as Record<string, StoredIdentityScopeRecord> | undefined) ?? {};
    const existing = store[scopeKey]?.entries ?? [];

    const byExactId = new Map<string, SerializedIdentityCacheEntry>();
    for (const item of existing) {
      if (item?.exactId && item.source && item.translated) {
        byExactId.set(item.exactId, item);
      }
    }
    for (const item of incoming) {
      if (item?.exactId && item.source && item.translated) {
        byExactId.delete(item.exactId);
        byExactId.set(item.exactId, {
          ...item,
          updatedAt: item.updatedAt || now
        });
      }
    }

    const merged = Array.from(byExactId.values());
    const trimmed =
      merged.length > maxItemsPerScope ? merged.slice(merged.length - maxItemsPerScope) : merged;

    store[scopeKey] = { entries: trimmed, updatedAt: now };
    const pruned = pruneMapByLru(store, maxScopes);
    await area.set({ [storageKey]: pruned });
  } catch {
    // Non-fatal
  }
}

export async function getRouteIdentityCacheFromSession(
  routeScopeKey: string
): Promise<SerializedIdentityCacheEntry[]> {
  return getIdentityScopeFromSession(ROUTE_IDENTITY_CACHE_KEY, routeScopeKey);
}

export async function mergeRouteIdentityCacheInSession(
  routeScopeKey: string,
  incoming: SerializedIdentityCacheEntry[]
): Promise<void> {
  return mergeIdentityScopeInSession(
    ROUTE_IDENTITY_CACHE_KEY,
    routeScopeKey,
    incoming,
    ROUTE_IDENTITY_MAX_SCOPES,
    ROUTE_IDENTITY_MAX_ITEMS
  );
}

export async function getOriginUiIdentityCacheFromSession(
  originScopeKey: string
): Promise<SerializedIdentityCacheEntry[]> {
  return getIdentityScopeFromSession(ORIGIN_UI_IDENTITY_CACHE_KEY, originScopeKey);
}

async function getMergedIdentityScopesFromSession(
  storageKey: string,
  scopeKeys: string[]
): Promise<SerializedIdentityCacheEntry[]> {
  if (scopeKeys.length === 0) return [];
  const area = getSessionStorageArea();
  if (!area) return [];
  try {
    const result = await area.get(storageKey);
    const store =
      (result[storageKey] as Record<string, StoredIdentityScopeRecord> | undefined) ?? {};
    const matched: StoredIdentityScopeRecord[] = [];
    for (const key of scopeKeys) {
      const rec = store[key];
      if (rec && Array.isArray(rec.entries) && rec.entries.length > 0) {
        matched.push(rec);
      }
    }
    if (matched.length === 0) return [];
    // Sort ascending so newer scope records win per exactId and sit last in lookup priority.
    matched.sort((a, b) => a.updatedAt - b.updatedAt);
    const byExactId = new Map<string, SerializedIdentityCacheEntry>();
    for (const rec of matched) {
      for (const entry of rec.entries) {
        if (!entry?.exactId || !entry.source || !entry.translated) continue;
        byExactId.delete(entry.exactId);
        byExactId.set(entry.exactId, entry);
      }
    }
    return Array.from(byExactId.values());
  } catch {
    return [];
  }
}

export async function getMergedRouteIdentityCacheFromSession(
  routeScopeKeys: string[]
): Promise<SerializedIdentityCacheEntry[]> {
  return getMergedIdentityScopesFromSession(ROUTE_IDENTITY_CACHE_KEY, routeScopeKeys);
}

export async function getMergedOriginUiIdentityCacheFromSession(
  originScopeKeys: string[]
): Promise<SerializedIdentityCacheEntry[]> {
  return getMergedIdentityScopesFromSession(ORIGIN_UI_IDENTITY_CACHE_KEY, originScopeKeys);
}

export async function mergeOriginUiIdentityCacheInSession(
  originScopeKey: string,
  incoming: SerializedIdentityCacheEntry[]
): Promise<void> {
  return mergeIdentityScopeInSession(
    ORIGIN_UI_IDENTITY_CACHE_KEY,
    originScopeKey,
    incoming,
    ORIGIN_UI_IDENTITY_MAX_SCOPES,
    ORIGIN_UI_IDENTITY_MAX_ITEMS
  );
}

const SESSION_TRANSLATION_CACHE_KEYS = [
  BRIEF_CACHE_KEY,
  ORIGIN_GLOSSARY_CACHE_KEY,
  DOMAIN_GLOSSARY_CACHE_KEY,
  ORIGIN_UI_CACHE_KEY,
  ROUTE_IDENTITY_CACHE_KEY,
  ORIGIN_UI_IDENTITY_CACHE_KEY
] as const;

export async function clearSessionCachesForDomain(domain: string): Promise<number> {
  const targetDomain = normalizeCacheDomain(domain);
  if (!targetDomain) return 0;
  const area = getSessionStorageArea();
  if (!area) return 0;
  try {
    const result = await area.get([...SESSION_TRANSLATION_CACHE_KEYS]);
    const updates: Record<string, Record<string, unknown>> = {};
    let removed = 0;

    for (const storageKey of SESSION_TRANSLATION_CACHE_KEYS) {
      const store = result[storageKey] as Record<string, unknown> | undefined;
      if (!store || typeof store !== "object") continue;
      let changed = false;
      const next: Record<string, unknown> = {};
      for (const [entryKey, value] of Object.entries(store)) {
        if (storageKey === DOMAIN_GLOSSARY_CACHE_KEY) {
          const rec = value as StoredOriginGlossaryRecord | undefined;
          const entries = Array.isArray(rec?.entries) ? rec.entries : [];
          const remaining = entries.filter(
            (item) => normalizeCacheDomain(item.learnedFromDomain ?? "") !== targetDomain
          );
          if (remaining.length !== entries.length) {
            changed = true;
            if (remaining.length > 0 && rec) {
              next[entryKey] = { ...rec, entries: remaining };
            }
          } else {
            next[entryKey] = value;
          }
          continue;
        }
        if (extractDomainFromCacheKey(entryKey) === targetDomain) {
          removed++;
          changed = true;
        } else {
          next[entryKey] = value;
        }
      }
      if (changed) {
        updates[storageKey] = next;
      }
    }

    if (Object.keys(updates).length > 0) {
      await area.set(updates);
    }
    return removed;
  } catch {
    return 0;
  }
}

export async function clearAllSessionTranslationCaches(): Promise<void> {
  const area = getSessionStorageArea();
  if (!area) return;
  try {
    await area.remove([...SESSION_TRANSLATION_CACHE_KEYS]);
  } catch {
    // Non-fatal
  }
}

export function pickDefaultModel(models: ModelOption[], currentModelId?: string): string {
  if (currentModelId && models.some((m) => m.id === currentModelId)) {
    return currentModelId;
  }
  const preferredOrder = [
    "gpt-4.1",
    "gpt-5-mini",
    "gpt-4o",
    "gpt-4o-mini",
    "openai/gpt-4.1",
    "openai/gpt-4o-mini",
    "claude-sonnet-4.5",
    "claude-sonnet-4",
    "gemini-2.5-pro"
  ];
  for (const preferred of preferredOrder) {
    const match = models.find((m) => m.id === preferred);
    if (match) return match.id;
  }
  return models[0]?.id ?? "";
}
