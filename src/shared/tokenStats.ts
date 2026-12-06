import { t } from "./i18n.js";
import type {
  InferenceProvider,
  LlmTokenUsage,
  ModelOption,
  ModelTokenUsage,
  PageSessionTokenUsage,
  PageTokenUsageRecord,
  TokenCounterSet,
  TokenUsageStage,
  TokenUsageStore
} from "./types.js";
import { extractRouteSignature } from "./urlRoute.js";

export const TOKEN_USAGE_STORAGE_KEY = "youcanread_token_usage_v1";
export const MAX_TRACKED_PAGES = 500;
export const MAX_RECENT_SESSIONS_PER_PAGE = 8;

export interface RecordTokenUsageInput {
  timestamp?: number;
  sessionId: string;
  stage: TokenUsageStage;
  model: Pick<ModelOption, "id" | "name" | "vendor" | "provider">;
  targetLanguage: string;
  url?: string;
  title?: string;
  usage?: LlmTokenUsage;
}

export function createEmptyCounters(): TokenCounterSet {
  return {
    requestCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0
  };
}

export function createEmptyTokenUsageStore(): TokenUsageStore {
  return {
    version: 1,
    updatedAt: 0,
    totals: createEmptyCounters(),
    byModel: {},
    pages: {}
  };
}

function toNonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

export function sanitizeTokenUsage(usage?: Partial<LlmTokenUsage> | null): LlmTokenUsage {
  if (!usage) {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0
    };
  }
  const inputTokens = toNonNegInt(usage.inputTokens);
  const outputTokens = toNonNegInt(usage.outputTokens);
  const cachedInputTokens = Math.min(inputTokens, toNonNegInt(usage.cachedInputTokens));
  const cacheCreationTokens = toNonNegInt(usage.cacheCreationTokens);
  const reasoningTokens = Math.min(outputTokens, toNonNegInt(usage.reasoningTokens));
  const rawTotal = toNonNegInt(usage.totalTokens);
  const totalTokens = rawTotal >= inputTokens + outputTokens ? rawTotal : inputTokens + outputTokens;

  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    reasoningTokens,
    totalTokens
  };
}

function addUsageToCounters(target: TokenCounterSet, usage: LlmTokenUsage): void {
  target.requestCount += 1;
  target.inputTokens += usage.inputTokens;
  target.outputTokens += usage.outputTokens;
  target.cachedInputTokens += usage.cachedInputTokens;
  target.cacheCreationTokens += usage.cacheCreationTokens;
  target.reasoningTokens += usage.reasoningTokens;
  target.totalTokens += usage.totalTokens;
}

function addUsageToModel(
  map: Record<string, ModelTokenUsage>,
  model: RecordTokenUsageInput["model"],
  stage: TokenUsageStage,
  usage: LlmTokenUsage,
  now: number
): void {
  const modelId = model.id || "unknown";
  let entry = map[modelId];
  if (!entry) {
    entry = {
      ...createEmptyCounters(),
      modelId,
      modelName: model.name || modelId,
      vendor: model.vendor,
      provider: model.provider,
      contextRequests: 0,
      translationRequests: 0,
      contextTokens: 0,
      translationTokens: 0,
      lastUsedAt: now
    };
    map[modelId] = entry;
  } else {
    if (model.name && entry.modelName === entry.modelId && model.name !== modelId) {
      entry.modelName = model.name;
    }
    if (model.vendor && !entry.vendor) {
      entry.vendor = model.vendor;
    }
    entry.provider = model.provider;
    entry.lastUsedAt = Math.max(entry.lastUsedAt, now);
  }

  addUsageToCounters(entry, usage);
  if (stage === "context") {
    entry.contextRequests += 1;
    entry.contextTokens += usage.totalTokens;
  } else {
    entry.translationRequests += 1;
    entry.translationTokens += usage.totalTokens;
  }
}

function extractHostnameSafe(rawUrl: string, fallbackOrigin: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname) return parsed.hostname;
  } catch {
    // Fallback below
  }
  return fallbackOrigin.replace(/^https?:\/\//i, "") || "unknown";
}

function normalizeCounters(raw: unknown): TokenCounterSet {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const inputTokens = toNonNegInt(obj.inputTokens);
  const outputTokens = toNonNegInt(obj.outputTokens);
  const totalTokens = Math.max(toNonNegInt(obj.totalTokens), inputTokens + outputTokens);
  return {
    requestCount: toNonNegInt(obj.requestCount),
    inputTokens,
    outputTokens,
    cachedInputTokens: Math.min(inputTokens, toNonNegInt(obj.cachedInputTokens)),
    cacheCreationTokens: toNonNegInt(obj.cacheCreationTokens),
    reasoningTokens: Math.min(outputTokens, toNonNegInt(obj.reasoningTokens)),
    totalTokens
  };
}

function normalizeModelUsage(raw: unknown, fallbackId: string): ModelTokenUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const modelId = typeof obj.modelId === "string" && obj.modelId ? obj.modelId : fallbackId;
  const provider: InferenceProvider =
    obj.provider === "github-models" ? "github-models" : "copilot";
  return {
    ...normalizeCounters(obj),
    modelId,
    modelName: typeof obj.modelName === "string" && obj.modelName ? obj.modelName : modelId,
    vendor: typeof obj.vendor === "string" && obj.vendor ? obj.vendor : undefined,
    provider,
    contextRequests: toNonNegInt(obj.contextRequests),
    translationRequests: toNonNegInt(obj.translationRequests),
    contextTokens: toNonNegInt(obj.contextTokens),
    translationTokens: toNonNegInt(obj.translationTokens),
    lastUsedAt: toNonNegInt(obj.lastUsedAt)
  };
}

export function normalizeTokenUsageStore(raw: unknown): TokenUsageStore {
  if (!raw || typeof raw !== "object") {
    return createEmptyTokenUsageStore();
  }
  const obj = raw as Record<string, unknown>;
  const byModelRaw =
    obj.byModel && typeof obj.byModel === "object"
      ? (obj.byModel as Record<string, unknown>)
      : {};
  const byModel: Record<string, ModelTokenUsage> = {};
  for (const [k, v] of Object.entries(byModelRaw)) {
    const normalized = normalizeModelUsage(v, k);
    if (normalized) {
      byModel[normalized.modelId] = normalized;
    }
  }

  const pagesRaw =
    obj.pages && typeof obj.pages === "object"
      ? (obj.pages as Record<string, unknown>)
      : {};
  const pages: Record<string, PageTokenUsageRecord> = {};
  for (const [routeKey, val] of Object.entries(pagesRaw)) {
    if (!val || typeof val !== "object") continue;
    const p = val as Record<string, unknown>;
    const url = typeof p.url === "string" ? p.url : routeKey;
    const origin = typeof p.origin === "string" ? p.origin : "unknown";
    const hostname =
      typeof p.hostname === "string" && p.hostname
        ? p.hostname
        : extractHostnameSafe(url, origin);

    const pageByModelRaw =
      p.byModel && typeof p.byModel === "object" ? (p.byModel as Record<string, unknown>) : {};
    const pageByModel: Record<string, ModelTokenUsage> = {};
    for (const [mk, mv] of Object.entries(pageByModelRaw)) {
      const normalized = normalizeModelUsage(mv, mk);
      if (normalized) {
        pageByModel[normalized.modelId] = normalized;
      }
    }

    const stagesRaw =
      p.stages && typeof p.stages === "object" ? (p.stages as Record<string, unknown>) : {};

    const recentSessions: PageSessionTokenUsage[] = Array.isArray(p.recentSessions)
      ? p.recentSessions
          .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
          .map((s) => ({
            ...normalizeCounters(s),
            sessionId: typeof s.sessionId === "string" ? s.sessionId : "session",
            modelId: typeof s.modelId === "string" ? s.modelId : "unknown",
            modelName:
              typeof s.modelName === "string" && s.modelName
                ? s.modelName
                : typeof s.modelId === "string"
                  ? s.modelId
                  : "unknown",
            targetLanguage: typeof s.targetLanguage === "string" ? s.targetLanguage : "",
            contextRequests: toNonNegInt(s.contextRequests),
            translationRequests: toNonNegInt(s.translationRequests),
            startedAt: toNonNegInt(s.startedAt),
            lastUsedAt: toNonNegInt(s.lastUsedAt)
          }))
          .slice(0, MAX_RECENT_SESSIONS_PER_PAGE)
      : [];

    pages[routeKey] = {
      routeKey: typeof p.routeKey === "string" && p.routeKey ? p.routeKey : routeKey,
      url,
      origin,
      hostname,
      title: typeof p.title === "string" ? p.title : "",
      targetLanguage: typeof p.targetLanguage === "string" ? p.targetLanguage : "",
      firstUsedAt: toNonNegInt(p.firstUsedAt),
      lastUsedAt: toNonNegInt(p.lastUsedAt),
      totals: normalizeCounters(p.totals),
      stages: {
        context: normalizeCounters(stagesRaw.context),
        translation: normalizeCounters(stagesRaw.translation)
      },
      byModel: pageByModel,
      recentSessions
    };
  }

  return {
    version: 1,
    updatedAt: toNonNegInt(obj.updatedAt),
    totals: normalizeCounters(obj.totals),
    byModel,
    pages
  };
}

function prunePagesByRecency(
  pages: Record<string, PageTokenUsageRecord>,
  maxPages: number
): Record<string, PageTokenUsageRecord> {
  const entries = Object.entries(pages);
  if (entries.length <= maxPages) return pages;
  entries.sort((a, b) => b[1].lastUsedAt - a[1].lastUsedAt);
  const kept: Record<string, PageTokenUsageRecord> = {};
  for (const [k, v] of entries.slice(0, maxPages)) {
    kept[k] = v;
  }
  return kept;
}

export function applyTokenUsageEvent(
  store: TokenUsageStore,
  input: RecordTokenUsageInput
): TokenUsageStore {
  const now = typeof input.timestamp === "number" && input.timestamp > 0 ? input.timestamp : Date.now();
  const usage = sanitizeTokenUsage(input.usage);

  store.updatedAt = Math.max(store.updatedAt, now);
  addUsageToCounters(store.totals, usage);
  addUsageToModel(store.byModel, input.model, input.stage, usage, now);

  const rawUrl = input.url?.trim();
  if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
    const routeSig = extractRouteSignature(rawUrl);
    const routeKey = routeSig.normalizedKey;
    const hostname = extractHostnameSafe(rawUrl, routeSig.origin);
    const cleanTitle = input.title?.trim() ?? "";

    let page = store.pages[routeKey];
    if (!page) {
      page = {
        routeKey,
        url: rawUrl,
        origin: routeSig.origin,
        hostname,
        title: cleanTitle,
        targetLanguage: input.targetLanguage,
        firstUsedAt: now,
        lastUsedAt: now,
        totals: createEmptyCounters(),
        stages: {
          context: createEmptyCounters(),
          translation: createEmptyCounters()
        },
        byModel: {},
        recentSessions: []
      };
      store.pages[routeKey] = page;
    } else {
      page.url = rawUrl;
      page.lastUsedAt = Math.max(page.lastUsedAt, now);
      if (cleanTitle) {
        page.title = cleanTitle;
      }
      if (input.targetLanguage) {
        page.targetLanguage = input.targetLanguage;
      }
    }

    addUsageToCounters(page.totals, usage);
    addUsageToCounters(
      input.stage === "context" ? page.stages.context : page.stages.translation,
      usage
    );
    addUsageToModel(page.byModel, input.model, input.stage, usage, now);

    // Track compact per-session breakdown on this page
    const sessionId = input.sessionId || `sess_${now}`;
    let sessionRec = page.recentSessions.find(
      (s) => s.sessionId === sessionId && s.modelId === (input.model.id || "unknown")
    );
    if (!sessionRec) {
      sessionRec = {
        ...createEmptyCounters(),
        sessionId,
        modelId: input.model.id || "unknown",
        modelName: input.model.name || input.model.id || "unknown",
        targetLanguage: input.targetLanguage,
        contextRequests: 0,
        translationRequests: 0,
        startedAt: now,
        lastUsedAt: now
      };
      page.recentSessions.unshift(sessionRec);
    } else {
      sessionRec.lastUsedAt = Math.max(sessionRec.lastUsedAt, now);
    }
    addUsageToCounters(sessionRec, usage);
    if (input.stage === "context") {
      sessionRec.contextRequests += 1;
    } else {
      sessionRec.translationRequests += 1;
    }
    page.recentSessions.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
    if (page.recentSessions.length > MAX_RECENT_SESSIONS_PER_PAGE) {
      page.recentSessions.length = MAX_RECENT_SESSIONS_PER_PAGE;
    }

    store.pages = prunePagesByRecency(store.pages, MAX_TRACKED_PAGES);
  }

  return store;
}

export function countPagesPerModel(store: TokenUsageStore): Map<string, number> {
  const counts = new Map<string, number>();
  for (const page of Object.values(store.pages)) {
    for (const modelId of Object.keys(page.byModel)) {
      counts.set(modelId, (counts.get(modelId) ?? 0) + 1);
    }
  }
  return counts;
}

export function computeCacheHitRate(inputTokens: number, cachedInputTokens: number): number {
  if (inputTokens <= 0 || cachedInputTokens <= 0) return 0;
  return Math.min(100, (cachedInputTokens / inputTokens) * 100);
}

export function formatExactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  return Math.round(value).toLocaleString("en-US");
}

export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  const rounded = Math.round(value);
  if (rounded < 1_000) return String(rounded);
  if (rounded < 10_000) return `${(rounded / 1_000).toFixed(2).replace(/\.?0+$/, "")}K`;
  if (rounded < 1_000_000) return `${(rounded / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  if (rounded < 10_000_000) return `${(rounded / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  return `${(rounded / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

export function formatPercent(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return "0%";
  if (rate >= 99.95) return "100%";
  return `${rate.toFixed(1).replace(/\.0$/, "")}%`;
}

export function formatDateTime(ts: number): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatRelativeTime(ts: number, now = Date.now()): string {
  if (!ts) return "—";
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return t("timeJustNow");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return diffMin === 1 ? t("timeMinuteAgo") : t("timeMinutesAgo", diffMin);
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return diffHr === 1 ? t("timeHourAgo") : t("timeHoursAgo", diffHr);
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return diffDay === 1 ? t("timeDayAgo") : t("timeDaysAgo", diffDay);
  return formatDateTime(ts);
}

// Serialized storage access prevents lost increments when parallel translation batches complete together.
let storageWriteChain: Promise<unknown> = Promise.resolve();

function getLocalStorageArea(): chrome.storage.StorageArea | null {
  if (typeof chrome === "undefined" || !chrome.storage?.local) return null;
  return chrome.storage.local;
}

export async function getTokenUsageStore(): Promise<TokenUsageStore> {
  const area = getLocalStorageArea();
  if (!area) return createEmptyTokenUsageStore();
  try {
    const result = await area.get(TOKEN_USAGE_STORAGE_KEY);
    return normalizeTokenUsageStore(result[TOKEN_USAGE_STORAGE_KEY]);
  } catch {
    return createEmptyTokenUsageStore();
  }
}

export function recordTokenUsageEvent(input: RecordTokenUsageInput): Promise<TokenUsageStore> {
  const run = storageWriteChain.then(async () => {
    const area = getLocalStorageArea();
    const store = await getTokenUsageStore();
    applyTokenUsageEvent(store, input);
    if (area) {
      await area.set({ [TOKEN_USAGE_STORAGE_KEY]: store });
    }
    return store;
  });
  storageWriteChain = run.catch(() => {});
  return run;
}

export function clearTokenUsageStore(): Promise<TokenUsageStore> {
  const run = storageWriteChain.then(async () => {
    const empty = createEmptyTokenUsageStore();
    const area = getLocalStorageArea();
    if (area) {
      await area.remove(TOKEN_USAGE_STORAGE_KEY);
    }
    return empty;
  });
  storageWriteChain = run.catch(() => {});
  return run;
}
