import {
  CACHE_SIZE_PRESETS_MB,
  type CacheSizePresetMb,
  DEFAULT_CACHE_MAX_SIZE_MB,
  MAX_CACHE_MAX_SIZE_MB,
  MAX_CONTENT_SOURCE_CHARS,
  MAX_CONTENT_TRANSLATED_CHARS,
  MIN_CACHE_MAX_SIZE_MB,
  MIN_CONTENT_INDEX_CHARS,
  MIN_CONTENT_INDEX_CJK_CHARS,
  MIN_CONTENT_INDEX_WORDS,
  isEligibleForContentIndex,
  normalizeCacheMaxSizeMb,
  normalizeContentSource
} from "./cachePolicy.js";
import {
  compileTermMatcher,
  isCachedBlockStaleAtReadTime,
  isCachedBlockStaleForTerms,
  stripInlineSlotTags,
  type CompiledTermMatcher
} from "./termMatch.js";
import {
  TRANSLATION_STYLES,
  extractStyleFromCacheKey,
  getStyleCacheSuffix
} from "./translationStyle.js";
import { extractDomainFromCacheKey, normalizeCacheDomain } from "./urlRoute.js";
import type {
  ContentCacheLookupResult,
  ContentCacheQueryItem,
  DomainCacheSummary,
  GlossaryEntry,
  PersistentCacheStats,
  SerializedIdentityCacheEntry,
  TextBlockRole,
  TranslationBrief,
  TranslationStyle
} from "./types.js";

export {
  CACHE_SIZE_PRESETS_MB,
  type CacheSizePresetMb,
  DEFAULT_CACHE_MAX_SIZE_MB,
  MAX_CACHE_MAX_SIZE_MB,
  MAX_CONTENT_SOURCE_CHARS,
  MAX_CONTENT_TRANSLATED_CHARS,
  MIN_CACHE_MAX_SIZE_MB,
  MIN_CONTENT_INDEX_CHARS,
  MIN_CONTENT_INDEX_CJK_CHARS,
  MIN_CONTENT_INDEX_WORDS,
  isEligibleForContentIndex,
  normalizeCacheMaxSizeMb,
  normalizeContentSource
};

export const PERSISTENT_CACHE_DB_NAME = "youcanread_persistent_cache_v1";
export const PERSISTENT_CACHE_DB_VERSION = 1;
export const CACHE_PROMPT_VERSION = "v1";

export const SLIDING_REFRESH_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

// Capacity-only eviction: never evict while totalBytes <= maxBytes.
// Once exceeded, reclaim via LRU down to 85% of the cap to avoid write thrashing.
export const EVICT_HIGH_WATERMARK = 1;
export const EVICT_LOW_WATERMARK = 0.85;

// Stored in IndexedDB's legacy `expiresAt` field to preserve v1 schema compatibility
// without triggering time-based expiration.
const NO_EXPIRY_TIMESTAMP = Number.MAX_SAFE_INTEGER;

export const MAX_ROUTE_BUNDLE_ENTRIES = 1200;
export const MAX_ORIGIN_UI_BUNDLE_ENTRIES = 600;
export const MAX_ORIGIN_GLOSSARY_TERMS = 100;
export const MAX_DOMAIN_GLOSSARY_TERMS = 120;

const DOMAIN_GLOSSARY_SCOPE_PREFIX = "domain::";

function normalizeGlossaryLookupText(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, "")
    .trim();
}

export function scoreGlossaryAuthority(entry: GlossaryEntry): number {
  if (entry.sourceType === "user") {
    return 200 + (entry.canonicalName ? 3 : 0);
  }
  let score = 30;
  if (entry.verified === true) {
    if (entry.sourceType === "official") score = 100;
    else if (entry.sourceType === "wiki") score = 80;
    else if (entry.sourceType === "community") score = 60;
    else score = 65;
  } else if (entry.verified === false) {
    if (entry.confidence === "high") score = 40;
    else if (entry.confidence === "medium") score = 25;
    else if (entry.confidence === "low") score = 5;
    else score = 20;
  } else {
    if (entry.sourceType === "official") score = 70;
    else if (entry.sourceType === "wiki") score = 55;
    else if (entry.confidence === "high") score = 45;
    else if (entry.confidence === "medium") score = 30;
    else if (entry.confidence === "low") score = 5;
  }
  if (entry.sourceUrl) score += 5;
  if (entry.canonicalName) score += 3;
  return score;
}

function getGlossaryMergeKey(entry: GlossaryEntry, keyMode: "source" | "entity"): string {
  if (keyMode === "entity" && entry.canonicalName && entry.canonicalName.trim()) {
    return normalizeGlossaryLookupText(entry.canonicalName);
  }
  return normalizeGlossaryLookupText(entry.source);
}

/**
 * Authority-aware glossary merger: preserves higher-authority (e.g. verified official)
 * translations so lower-authority unverified model guesses never overwrite them.
 */
export function mergeGlossaryEntries(
  existing: GlossaryEntry[],
  incoming: GlossaryEntry[],
  maxTerms: number,
  keyMode: "source" | "entity" = "source"
): GlossaryEntry[] {
  const mergedByKey = new Map<string, GlossaryEntry>();

  const upsert = (candidate: GlossaryEntry) => {
    if (!candidate?.source?.trim() || !candidate?.target?.trim()) return;
    const key = getGlossaryMergeKey(candidate, keyMode);
    if (!key) return;
    const prev = mergedByKey.get(key);
    if (!prev) {
      mergedByKey.set(key, { ...candidate });
      return;
    }

    const prevScore = scoreGlossaryAuthority(prev);
    const nextScore = scoreGlossaryAuthority(candidate);
    if (prevScore > nextScore) {
      // Keep higher-authority target & provenance, only filling missing descriptive metadata
      mergedByKey.set(key, {
        ...prev,
        canonicalName: prev.canonicalName ?? candidate.canonicalName,
        entityType: prev.entityType ?? candidate.entityType,
        domain: prev.domain ?? candidate.domain,
        note: prev.note ?? candidate.note
      });
      return;
    }

    const sameTarget =
      normalizeGlossaryLookupText(prev.target) === normalizeGlossaryLookupText(candidate.target);
    mergedByKey.set(key, {
      ...prev,
      ...candidate,
      sourceUrl: candidate.sourceUrl ?? (sameTarget ? prev.sourceUrl : undefined),
      learnedFromDomain: candidate.learnedFromDomain ?? prev.learnedFromDomain,
      canonicalName: candidate.canonicalName ?? prev.canonicalName,
      entityType: candidate.entityType ?? prev.entityType,
      domain: candidate.domain ?? prev.domain,
      note: candidate.note ?? prev.note
    });
  };

  for (const item of existing) upsert(item);
  for (const item of incoming) upsert(item);

  const list = Array.from(mergedByKey.values());
  return list.length > maxTerms ? list.slice(list.length - maxTerms) : list;
}

/**
 * Returns true only when a glossary entry has verified external provenance
 * (never an unverified model guess).
 */
export function isVerifiedGlossaryEntry(entry: GlossaryEntry | null | undefined): boolean {
  return Boolean(
    entry &&
      entry.source?.trim() &&
      entry.target?.trim() &&
      (entry.sourceType === "user" || (entry.verified === true && entry.sourceType !== "model"))
  );
}

export function findMatchingGlossaryEntry(
  entries: GlossaryEntry[],
  query: { canonicalName?: string; term?: string; requireVerifiedOrHigh?: boolean }
): GlossaryEntry | null {
  const canonicalNorm = query.canonicalName ? normalizeGlossaryLookupText(query.canonicalName) : "";
  const termNorm = query.term ? normalizeGlossaryLookupText(query.term) : "";
  if (!canonicalNorm && !termNorm) return null;

  let best: GlossaryEntry | null = null;
  let bestScore = -1;

  for (const entry of entries) {
    if (!entry?.source || !entry?.target) continue;
    if (query.requireVerifiedOrHigh && !isVerifiedGlossaryEntry(entry)) {
      continue;
    }

    const entryCanonical = entry.canonicalName ? normalizeGlossaryLookupText(entry.canonicalName) : "";
    const entrySource = normalizeGlossaryLookupText(entry.source);

    let matchBonus = 0;
    if (canonicalNorm && entryCanonical && canonicalNorm === entryCanonical) {
      matchBonus = 200;
    } else if (canonicalNorm && canonicalNorm === entrySource) {
      matchBonus = 150;
    } else if (termNorm && termNorm === entrySource) {
      matchBonus = 120;
    } else if (termNorm && entryCanonical && termNorm === entryCanonical) {
      matchBonus = 100;
    } else {
      continue;
    }

    const total = matchBonus + scoreGlossaryAuthority(entry);
    if (total > bestScore) {
      bestScore = total;
      best = entry;
    }
  }

  return best;
}

export function parseDomainGlossaryKey(
  key: string
): { targetLanguage: string; domainSlug: string } | null {
  const prefix = `g::${CACHE_PROMPT_VERSION}::${DOMAIN_GLOSSARY_SCOPE_PREFIX}`;
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const sep = rest.indexOf("::");
  if (sep <= 0 || sep >= rest.length - 2) return null;
  return {
    targetLanguage: rest.slice(0, sep),
    domainSlug: rest.slice(sep + 2)
  };
}

const COMPRESSION_MIN_BYTES = 256;
const RECORD_OVERHEAD_BYTES = 96;
const META_RECORD_KEY = "stats";

const BUNDLES_STORE = "bundles";
const CONTENT_STORE = "content_index";
const META_STORE = "meta";

export type BundleKind = "route" | "origin-ui" | "brief" | "glossary";

export interface StoredBundleRecord {
  key: string;
  kind: BundleKind;
  payload: Uint8Array;
  compressed: boolean;
  byteSize: number;
  rawBytes: number;
  entryCount: number;
  updatedAt: number;
  lastUsedAt: number;
  expiresAt: number;
}

export interface StoredContentRecord {
  key: string;
  source: string;
  translated: string;
  role: TextBlockRole;
  hasSlots: boolean;
  slotCount: number;
  byteSize: number;
  updatedAt: number;
  lastUsedAt: number;
  expiresAt: number;
}

export interface StoredMetaRecord {
  key: string;
  totalBytes: number;
  totalRawBytes: number;
  bundleCount: number;
  routeBundleCount: number;
  originUiBundleCount: number;
  contentEntryCount: number;
  briefCount: number;
  glossaryCount: number;
  hitCount: number;
  savedChars: number;
  lastCleanupAt: number;
  updatedAt: number;
}

export interface CacheEvictCandidate {
  store: "bundles" | "content_index";
  key: string;
  lastUsedAt: number;
  byteSize: number;
}

export interface StoredBundleMetadata {
  key: string;
  kind: BundleKind;
  byteSize: number;
  rawBytes: number;
  entryCount: number;
  updatedAt: number;
  lastUsedAt: number;
}

export interface StoredContentMetadata {
  key: string;
  byteSize: number;
  updatedAt: number;
  lastUsedAt: number;
}

export interface PersistentCacheDriver {
  getBundle(key: string): Promise<StoredBundleRecord | null>;
  getBundlesMany(keys: string[]): Promise<Array<StoredBundleRecord | null>>;
  putBundle(record: StoredBundleRecord): Promise<StoredMetaRecord>;
  touchBundle(key: string, lastUsedAt: number): Promise<void>;
  deleteBundle(key: string): Promise<void>;

  getContentMany(keys: string[]): Promise<Array<StoredContentRecord | null>>;
  putContentMany(records: StoredContentRecord[]): Promise<StoredMetaRecord>;
  touchContentMany(
    updates: Array<{ key: string; lastUsedAt: number }>,
    hitDelta: number,
    savedCharsDelta: number
  ): Promise<void>;
  deleteContentKeys(keys: string[]): Promise<void>;

  listBundleMetadata(): Promise<StoredBundleMetadata[]>;
  listContentMetadata(): Promise<StoredContentMetadata[]>;
  deleteByKeyPredicate(
    predicate: (key: string) => boolean
  ): Promise<{ deletedCount: number; freedBytes: number; meta: StoredMetaRecord }>;

  recordHits(hitDelta: number, savedCharsDelta: number): Promise<void>;
  getMeta(): Promise<StoredMetaRecord>;
  markCleanupAt(timestamp: number): Promise<void>;

  evictLruBatch(
    targetBytesToFree: number,
    maxPerStore: number,
    now?: number
  ): Promise<{ deletedCount: number; freedBytes: number; meta: StoredMetaRecord }>;
  clearAll(): Promise<StoredMetaRecord>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function createEmptyMeta(now = 0): StoredMetaRecord {
  return {
    key: META_RECORD_KEY,
    totalBytes: 0,
    totalRawBytes: 0,
    bundleCount: 0,
    routeBundleCount: 0,
    originUiBundleCount: 0,
    contentEntryCount: 0,
    briefCount: 0,
    glossaryCount: 0,
    hitCount: 0,
    savedChars: 0,
    lastCleanupAt: 0,
    updatedAt: now
  };
}

function applyBundleKindDelta(meta: StoredMetaRecord, kind: BundleKind, delta: number): void {
  switch (kind) {
    case "route":
      meta.routeBundleCount = Math.max(0, meta.routeBundleCount + delta);
      break;
    case "origin-ui":
      meta.originUiBundleCount = Math.max(0, meta.originUiBundleCount + delta);
      break;
    case "brief":
      meta.briefCount = Math.max(0, meta.briefCount + delta);
      break;
    case "glossary":
      meta.glossaryCount = Math.max(0, meta.glossaryCount + delta);
      break;
  }
}

function normalizeMeta(raw: Partial<StoredMetaRecord> | undefined): StoredMetaRecord {
  const base = createEmptyMeta();
  if (!raw) return base;
  return {
    key: META_RECORD_KEY,
    totalBytes: Math.max(0, raw.totalBytes ?? 0),
    totalRawBytes: Math.max(0, raw.totalRawBytes ?? 0),
    bundleCount: Math.max(0, raw.bundleCount ?? 0),
    routeBundleCount: Math.max(0, raw.routeBundleCount ?? 0),
    originUiBundleCount: Math.max(0, raw.originUiBundleCount ?? 0),
    contentEntryCount: Math.max(0, raw.contentEntryCount ?? 0),
    briefCount: Math.max(0, raw.briefCount ?? 0),
    glossaryCount: Math.max(0, raw.glossaryCount ?? 0),
    hitCount: Math.max(0, raw.hitCount ?? 0),
    savedChars: Math.max(0, raw.savedChars ?? 0),
    lastCleanupAt: Math.max(0, raw.lastCleanupAt ?? 0),
    updatedAt: Math.max(0, raw.updatedAt ?? 0)
  };
}

// ---------- Compression (native Web Streams deflate-raw with raw fallback) ----------

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function runStreamTransform(
  input: Uint8Array,
  stream: TransformStream<Uint8Array, Uint8Array>
): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();

  const readAll = (async (): Promise<Uint8Array[]> => {
    const chunks: Uint8Array[] = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
      }
    }
    return chunks;
  })();

  await writer.write(input);
  await writer.close();
  const chunks = await readAll;
  return concatUint8Arrays(chunks);
}

export async function compressJsonPayload(
  value: unknown,
  options?: { disableCompression?: boolean }
): Promise<{ bytes: Uint8Array; rawBytes: number; compressed: boolean }> {
  const raw = textEncoder.encode(JSON.stringify(value));
  const rawBytes = raw.byteLength;

  if (
    options?.disableCompression ||
    rawBytes < COMPRESSION_MIN_BYTES ||
    typeof CompressionStream !== "function"
  ) {
    return { bytes: raw, rawBytes, compressed: false };
  }

  try {
    const cs = new CompressionStream("deflate-raw");
    const compressed = await runStreamTransform(
      raw,
      cs as unknown as TransformStream<Uint8Array, Uint8Array>
    );
    if (compressed.byteLength > 0 && compressed.byteLength < rawBytes) {
      return { bytes: compressed, rawBytes, compressed: true };
    }
  } catch {
    // Fall back to raw UTF-8 if stream compression fails
  }

  return { bytes: raw, rawBytes, compressed: false };
}

export async function decompressJsonPayload<T>(
  bytes: Uint8Array,
  compressed: boolean
): Promise<T | null> {
  try {
    let rawBytes = bytes;
    if (compressed) {
      if (typeof DecompressionStream !== "function") return null;
      const ds = new DecompressionStream("deflate-raw");
      rawBytes = await runStreamTransform(
        bytes,
        ds as unknown as TransformStream<Uint8Array, Uint8Array>
      );
    }
    const text = textDecoder.decode(rawBytes);
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

// ---------- Compact Tuple Wire Codec for Identity Bundles ----------

type CompactIdentityTuple = [
  string, // 0: exactId
  string, // 1: structuralId
  string, // 2: contentId
  string, // 3: source
  string, // 4: translated
  TextBlockRole, // 5: role
  0 | 1, // 6: hasSlots
  number, // 7: slotCount
  number, // 8: updatedAt
  string?, // 9: ariaRole
  string[]? // 10: siblingTokens
];

export function encodeIdentityEntries(
  entries: SerializedIdentityCacheEntry[]
): CompactIdentityTuple[] {
  return entries.map((e) => {
    const hasAria = Boolean(e.ariaRole);
    const hasSiblings = Array.isArray(e.siblingTokens) && e.siblingTokens.length > 0;
    const tuple: CompactIdentityTuple = [
      e.exactId,
      e.structuralId,
      e.contentId,
      e.source,
      e.translated,
      e.role,
      e.hasSlots ? 1 : 0,
      e.slotCount || 1,
      e.updatedAt || 0
    ];
    if (hasAria || hasSiblings) {
      tuple.push(e.ariaRole ?? "");
    }
    if (hasSiblings) {
      tuple.push(e.siblingTokens!);
    }
    return tuple;
  });
}

export function decodeIdentityEntries(raw: unknown): SerializedIdentityCacheEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: SerializedIdentityCacheEntry[] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 9) continue;
    const entry: SerializedIdentityCacheEntry = {
      exactId: String(item[0] ?? ""),
      structuralId: String(item[1] ?? ""),
      contentId: String(item[2] ?? ""),
      source: String(item[3] ?? ""),
      translated: String(item[4] ?? ""),
      role: (item[5] as TextBlockRole) || "other",
      hasSlots: item[6] === 1 || item[6] === true,
      slotCount: typeof item[7] === "number" && item[7] > 0 ? item[7] : 1,
      updatedAt: typeof item[8] === "number" ? item[8] : 0
    };
    if (!entry.exactId || !entry.source || !entry.translated) continue;
    if (typeof item[9] === "string" && item[9]) {
      entry.ariaRole = item[9];
    }
    if (Array.isArray(item[10]) && item[10].length > 0) {
      entry.siblingTokens = item[10].map(String);
    }
    out.push(entry);
  }
  return out;
}

// ---------- 128-bit Content Fingerprinting ----------

function fnv1a64(input: string, seedHigh: number, seedLow: number): string {
  let h1 = seedHigh >>> 0;
  let h2 = seedLow >>> 0;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c ^ ((h1 >>> 13) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  // Final avalanche mix (ensure unsigned 32-bit via >>> 0 before hex conversion)
  h1 = (h1 ^ (h1 >>> 16)) >>> 0;
  h1 = Math.imul(h1, 0x85ebca6b) >>> 0;
  h1 = (h1 ^ (h1 >>> 13)) >>> 0;
  h2 = (h2 ^ (h2 >>> 16)) >>> 0;
  h2 = Math.imul(h2, 0xc2b2ae35) >>> 0;
  h2 = (h2 ^ (h2 >>> 13)) >>> 0;
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

/**
 * 128-bit content fingerprint (32 lowercase hex chars) combining role, slot shape,
 * and normalized source text. Always paired with exact source verification on read.
 */
export function computeContentFingerprint128(params: {
  source: string;
  role: TextBlockRole;
  hasSlots: boolean;
  slotCount: number;
}): string {
  const canonical = normalizeContentSource(params.source);
  const input = `c2|${params.role}|${params.hasSlots ? params.slotCount : 0}|${canonical}`;
  const partA = fnv1a64(input, 0x811c9dc5, 0x9e3779b9);
  const partB = fnv1a64(`#${input.length}:${input}`, 0x6a09e667, 0xbb67ae85);
  return partA + partB;
}

export function buildContentIndexKey(params: {
  origin: string;
  targetLanguage: string;
  modelId: string;
  translationStyle?: TranslationStyle;
  source: string;
  role: TextBlockRole;
  hasSlots: boolean;
  slotCount: number;
}): string {
  const fp = computeContentFingerprint128(params);
  const styleSuffix = getStyleCacheSuffix(params.translationStyle);
  return `c::${params.origin}::${params.targetLanguage}::${params.modelId || "default"}${styleSuffix}::${CACHE_PROMPT_VERSION}::${fp}`;
}

function estimateContentRecordBytes(key: string, source: string, translated: string): number {
  return (
    textEncoder.encode(key).byteLength +
    textEncoder.encode(source).byteLength +
    textEncoder.encode(translated).byteLength +
    RECORD_OVERHEAD_BYTES
  );
}

function estimateBundleRecordBytes(key: string, payloadBytes: number): number {
  return textEncoder.encode(key).byteLength + payloadBytes + RECORD_OVERHEAD_BYTES;
}

// ---------- IndexedDB Driver (Production MV3 SW + Extension Pages) ----------

function idbRequestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

function idbTxComplete(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export class IndexedDbCacheDriver implements PersistentCacheDriver {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(private readonly dbName = PERSISTENT_CACHE_DB_NAME) {}

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    if (typeof indexedDB === "undefined") {
      return Promise.reject(new Error("IndexedDB is not available in this runtime"));
    }

    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(this.dbName, PERSISTENT_CACHE_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(BUNDLES_STORE)) {
          const store = db.createObjectStore(BUNDLES_STORE, { keyPath: "key" });
          store.createIndex("by_expiresAt", "expiresAt", { unique: false });
          store.createIndex("by_lastUsedAt", "lastUsedAt", { unique: false });
          store.createIndex("by_kind", "kind", { unique: false });
        }
        if (!db.objectStoreNames.contains(CONTENT_STORE)) {
          const store = db.createObjectStore(CONTENT_STORE, { keyPath: "key" });
          store.createIndex("by_expiresAt", "expiresAt", { unique: false });
          store.createIndex("by_lastUsedAt", "lastUsedAt", { unique: false });
        }
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE, { keyPath: "key" });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          this.dbPromise = null;
        };
        db.onclose = () => {
          this.dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        this.dbPromise = null;
        reject(req.error ?? new Error("Failed to open IndexedDB"));
      };
    });

    return this.dbPromise;
  }

  async getBundle(key: string): Promise<StoredBundleRecord | null> {
    const db = await this.openDb();
    const tx = db.transaction(BUNDLES_STORE, "readonly");
    const rec = (await idbRequestToPromise(
      tx.objectStore(BUNDLES_STORE).get(key)
    )) as StoredBundleRecord | undefined;
    return rec ?? null;
  }

  async getBundlesMany(keys: string[]): Promise<Array<StoredBundleRecord | null>> {
    if (keys.length === 0) return [];
    const db = await this.openDb();
    const tx = db.transaction(BUNDLES_STORE, "readonly");
    const store = tx.objectStore(BUNDLES_STORE);
    const results: Array<StoredBundleRecord | null> = new Array(keys.length).fill(null);

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("getBundlesMany failed"));
      tx.onabort = () => reject(tx.error ?? new Error("getBundlesMany aborted"));

      for (let i = 0; i < keys.length; i++) {
        const idx = i;
        const req = store.get(keys[idx]!);
        req.onsuccess = () => {
          results[idx] = (req.result as StoredBundleRecord | undefined) ?? null;
        };
      }
    });

    return results;
  }

  async putBundle(record: StoredBundleRecord): Promise<StoredMetaRecord> {
    const db = await this.openDb();
    const tx = db.transaction([BUNDLES_STORE, META_STORE], "readwrite");
    const bundleStore = tx.objectStore(BUNDLES_STORE);
    const metaStore = tx.objectStore(META_STORE);

    let resultMeta = createEmptyMeta(record.updatedAt);

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("putBundle failed"));
      tx.onabort = () => reject(tx.error ?? new Error("putBundle aborted"));

      const prevReq = bundleStore.get(record.key);
      const metaReq = metaStore.get(META_RECORD_KEY);

      let prevDone = false;
      let metaDone = false;
      let prev: StoredBundleRecord | undefined;
      let metaRaw: StoredMetaRecord | undefined;

      const commit = () => {
        if (!prevDone || !metaDone) return;
        const meta = normalizeMeta(metaRaw);
        const prevBytes = prev?.byteSize ?? 0;
        const prevRawBytes = prev?.rawBytes ?? 0;

        meta.totalBytes = Math.max(0, meta.totalBytes - prevBytes + record.byteSize);
        meta.totalRawBytes = Math.max(0, meta.totalRawBytes - prevRawBytes + record.rawBytes);
        if (!prev) {
          meta.bundleCount += 1;
          applyBundleKindDelta(meta, record.kind, 1);
        } else if (prev.kind !== record.kind) {
          applyBundleKindDelta(meta, prev.kind, -1);
          applyBundleKindDelta(meta, record.kind, 1);
        }
        meta.updatedAt = Math.max(meta.updatedAt, record.updatedAt);
        resultMeta = meta;

        bundleStore.put(record);
        metaStore.put(meta);
      };

      prevReq.onsuccess = () => {
        prev = prevReq.result as StoredBundleRecord | undefined;
        prevDone = true;
        commit();
      };
      metaReq.onsuccess = () => {
        metaRaw = metaReq.result as StoredMetaRecord | undefined;
        metaDone = true;
        commit();
      };
    });

    return resultMeta;
  }

  async touchBundle(key: string, lastUsedAt: number): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction(BUNDLES_STORE, "readwrite");
    const store = tx.objectStore(BUNDLES_STORE);
    const req = store.get(key);
    req.onsuccess = () => {
      const rec = req.result as StoredBundleRecord | undefined;
      if (!rec) return;
      rec.lastUsedAt = Math.max(rec.lastUsedAt, lastUsedAt);
      store.put(rec);
    };
    await idbTxComplete(tx);
  }

  async deleteBundle(key: string): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction([BUNDLES_STORE, META_STORE], "readwrite");
    const bundleStore = tx.objectStore(BUNDLES_STORE);
    const metaStore = tx.objectStore(META_STORE);

    const prevReq = bundleStore.get(key);
    const metaReq = metaStore.get(META_RECORD_KEY);
    let prevDone = false;
    let metaDone = false;
    let prev: StoredBundleRecord | undefined;
    let metaRaw: StoredMetaRecord | undefined;

    const commit = () => {
      if (!prevDone || !metaDone || !prev) return;
      const meta = normalizeMeta(metaRaw);
      meta.totalBytes = Math.max(0, meta.totalBytes - prev.byteSize);
      meta.totalRawBytes = Math.max(0, meta.totalRawBytes - prev.rawBytes);
      meta.bundleCount = Math.max(0, meta.bundleCount - 1);
      applyBundleKindDelta(meta, prev.kind, -1);
      meta.updatedAt = Date.now();
      bundleStore.delete(key);
      metaStore.put(meta);
    };

    prevReq.onsuccess = () => {
      prev = prevReq.result as StoredBundleRecord | undefined;
      prevDone = true;
      commit();
    };
    metaReq.onsuccess = () => {
      metaRaw = metaReq.result as StoredMetaRecord | undefined;
      metaDone = true;
      commit();
    };

    await idbTxComplete(tx);
  }

  async getContentMany(keys: string[]): Promise<Array<StoredContentRecord | null>> {
    if (keys.length === 0) return [];
    const db = await this.openDb();
    const tx = db.transaction(CONTENT_STORE, "readonly");
    const store = tx.objectStore(CONTENT_STORE);
    const results: Array<StoredContentRecord | null> = new Array(keys.length).fill(null);

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("getContentMany failed"));
      tx.onabort = () => reject(tx.error ?? new Error("getContentMany aborted"));

      for (let i = 0; i < keys.length; i++) {
        const idx = i;
        const req = store.get(keys[idx]!);
        req.onsuccess = () => {
          results[idx] = (req.result as StoredContentRecord | undefined) ?? null;
        };
      }
    });

    return results;
  }

  async putContentMany(records: StoredContentRecord[]): Promise<StoredMetaRecord> {
    if (records.length === 0) return this.getMeta();
    const db = await this.openDb();
    const tx = db.transaction([CONTENT_STORE, META_STORE], "readwrite");
    const store = tx.objectStore(CONTENT_STORE);
    const metaStore = tx.objectStore(META_STORE);

    let resultMeta = createEmptyMeta();

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("putContentMany failed"));
      tx.onabort = () => reject(tx.error ?? new Error("putContentMany aborted"));

      const prevRecords: Array<StoredContentRecord | undefined> = new Array(records.length);
      let pending = records.length + 1;
      let metaRaw: StoredMetaRecord | undefined;

      const finish = () => {
        if (--pending > 0) return;
        const meta = normalizeMeta(metaRaw);
        let latest = meta.updatedAt;

        for (let i = 0; i < records.length; i++) {
          const rec = records[i]!;
          const prev = prevRecords[i];
          const prevBytes = prev?.byteSize ?? 0;
          meta.totalBytes = Math.max(0, meta.totalBytes - prevBytes + rec.byteSize);
          meta.totalRawBytes = Math.max(0, meta.totalRawBytes - prevBytes + rec.byteSize);
          if (!prev) {
            meta.contentEntryCount += 1;
          }
          if (rec.updatedAt > latest) latest = rec.updatedAt;
          store.put(rec);
        }

        meta.updatedAt = latest;
        resultMeta = meta;
        metaStore.put(meta);
      };

      const metaReq = metaStore.get(META_RECORD_KEY);
      metaReq.onsuccess = () => {
        metaRaw = metaReq.result as StoredMetaRecord | undefined;
        finish();
      };

      for (let i = 0; i < records.length; i++) {
        const idx = i;
        const req = store.get(records[idx]!.key);
        req.onsuccess = () => {
          prevRecords[idx] = req.result as StoredContentRecord | undefined;
          finish();
        };
      }
    });

    return resultMeta;
  }

  async touchContentMany(
    updates: Array<{ key: string; lastUsedAt: number }>,
    hitDelta: number,
    savedCharsDelta: number
  ): Promise<void> {
    if (updates.length === 0 && hitDelta <= 0) return;
    const db = await this.openDb();
    const tx = db.transaction([CONTENT_STORE, META_STORE], "readwrite");
    const store = tx.objectStore(CONTENT_STORE);
    const metaStore = tx.objectStore(META_STORE);

    for (const u of updates) {
      const req = store.get(u.key);
      req.onsuccess = () => {
        const rec = req.result as StoredContentRecord | undefined;
        if (!rec) return;
        rec.lastUsedAt = Math.max(rec.lastUsedAt, u.lastUsedAt);
        store.put(rec);
      };
    }

    if (hitDelta > 0 || savedCharsDelta > 0) {
      const metaReq = metaStore.get(META_RECORD_KEY);
      metaReq.onsuccess = () => {
        const meta = normalizeMeta(metaReq.result as StoredMetaRecord | undefined);
        meta.hitCount += Math.max(0, hitDelta);
        meta.savedChars += Math.max(0, savedCharsDelta);
        meta.updatedAt = Date.now();
        metaStore.put(meta);
      };
    }

    await idbTxComplete(tx);
  }

  async deleteContentKeys(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    const db = await this.openDb();
    const tx = db.transaction([CONTENT_STORE, META_STORE], "readwrite");
    const store = tx.objectStore(CONTENT_STORE);
    const metaStore = tx.objectStore(META_STORE);

    const prevRecords: Array<StoredContentRecord | undefined> = new Array(keys.length);
    let pending = keys.length + 1;
    let metaRaw: StoredMetaRecord | undefined;

    const finish = () => {
      if (--pending > 0) return;
      const meta = normalizeMeta(metaRaw);
      let changed = false;
      for (let i = 0; i < keys.length; i++) {
        const prev = prevRecords[i];
        if (!prev) continue;
        changed = true;
        meta.totalBytes = Math.max(0, meta.totalBytes - prev.byteSize);
        meta.totalRawBytes = Math.max(0, meta.totalRawBytes - prev.byteSize);
        meta.contentEntryCount = Math.max(0, meta.contentEntryCount - 1);
        store.delete(keys[i]!);
      }
      if (changed) {
        meta.updatedAt = Date.now();
        metaStore.put(meta);
      }
    };

    const metaReq = metaStore.get(META_RECORD_KEY);
    metaReq.onsuccess = () => {
      metaRaw = metaReq.result as StoredMetaRecord | undefined;
      finish();
    };

    for (let i = 0; i < keys.length; i++) {
      const idx = i;
      const req = store.get(keys[idx]!);
      req.onsuccess = () => {
        prevRecords[idx] = req.result as StoredContentRecord | undefined;
        finish();
      };
    }

    await idbTxComplete(tx);
  }

  async recordHits(hitDelta: number, savedCharsDelta: number): Promise<void> {
    if (hitDelta <= 0 && savedCharsDelta <= 0) return;
    const db = await this.openDb();
    const tx = db.transaction(META_STORE, "readwrite");
    const metaStore = tx.objectStore(META_STORE);
    const req = metaStore.get(META_RECORD_KEY);
    req.onsuccess = () => {
      const meta = normalizeMeta(req.result as StoredMetaRecord | undefined);
      meta.hitCount += Math.max(0, hitDelta);
      meta.savedChars += Math.max(0, savedCharsDelta);
      meta.updatedAt = Date.now();
      metaStore.put(meta);
    };
    await idbTxComplete(tx);
  }

  async getMeta(): Promise<StoredMetaRecord> {
    const db = await this.openDb();
    const tx = db.transaction(META_STORE, "readonly");
    const raw = (await idbRequestToPromise(
      tx.objectStore(META_STORE).get(META_RECORD_KEY)
    )) as StoredMetaRecord | undefined;
    return normalizeMeta(raw);
  }

  async markCleanupAt(timestamp: number): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction(META_STORE, "readwrite");
    const metaStore = tx.objectStore(META_STORE);
    const req = metaStore.get(META_RECORD_KEY);
    req.onsuccess = () => {
      const meta = normalizeMeta(req.result as StoredMetaRecord | undefined);
      meta.lastCleanupAt = Math.max(meta.lastCleanupAt, timestamp);
      metaStore.put(meta);
    };
    await idbTxComplete(tx);
  }

  async evictLruBatch(
    targetBytesToFree: number,
    maxPerStore: number,
    now = Date.now()
  ): Promise<{ deletedCount: number; freedBytes: number; meta: StoredMetaRecord }> {
    if (targetBytesToFree <= 0) {
      return { deletedCount: 0, freedBytes: 0, meta: await this.getMeta() };
    }

    const db = await this.openDb();
    const tx = db.transaction([BUNDLES_STORE, CONTENT_STORE, META_STORE], "readwrite");
    const bundleStore = tx.objectStore(BUNDLES_STORE);
    const contentStore = tx.objectStore(CONTENT_STORE);
    const metaStore = tx.objectStore(META_STORE);

    type EvictItem =
      | {
          store: "bundles";
          key: string;
          kind: BundleKind;
          lastUsedAt: number;
          byteSize: number;
          rawBytes: number;
        }
      | {
          store: "content_index";
          key: string;
          lastUsedAt: number;
          byteSize: number;
        };

    const candidates: EvictItem[] = [];
    let deletedCount = 0;
    let freedBytes = 0;
    let finalMeta = createEmptyMeta();

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("evictLruBatch failed"));
      tx.onabort = () => reject(tx.error ?? new Error("evictLruBatch aborted"));

      let pending = 3;
      let metaRaw: StoredMetaRecord | undefined;

      const finish = () => {
        if (--pending > 0) return;
        candidates.sort((a, b) => a.lastUsedAt - b.lastUsedAt);

        const meta = normalizeMeta(metaRaw);
        let rawFreed = 0;
        let bundleDeletes = 0;
        let contentDeletes = 0;

        for (const item of candidates) {
          if (freedBytes >= targetBytesToFree) break;
          deletedCount += 1;
          freedBytes += item.byteSize;
          if (item.store === "bundles") {
            bundleDeletes += 1;
            rawFreed += item.rawBytes;
            applyBundleKindDelta(meta, item.kind, -1);
            bundleStore.delete(item.key);
          } else {
            contentDeletes += 1;
            rawFreed += item.byteSize;
            contentStore.delete(item.key);
          }
        }

        meta.totalBytes = Math.max(0, meta.totalBytes - freedBytes);
        meta.totalRawBytes = Math.max(0, meta.totalRawBytes - rawFreed);
        meta.bundleCount = Math.max(0, meta.bundleCount - bundleDeletes);
        meta.contentEntryCount = Math.max(0, meta.contentEntryCount - contentDeletes);
        if (deletedCount > 0) {
          meta.lastCleanupAt = now;
          meta.updatedAt = now;
        }
        finalMeta = meta;
        metaStore.put(meta);
      };

      const metaReq = metaStore.get(META_RECORD_KEY);
      metaReq.onsuccess = () => {
        metaRaw = metaReq.result as StoredMetaRecord | undefined;
        finish();
      };

      let bundleScanned = 0;
      const bundleCursorReq = bundleStore.index("by_lastUsedAt").openCursor();
      bundleCursorReq.onsuccess = () => {
        const cursor = bundleCursorReq.result;
        if (!cursor || bundleScanned >= maxPerStore) {
          finish();
          return;
        }
        const rec = cursor.value as StoredBundleRecord;
        candidates.push({
          store: "bundles",
          key: rec.key,
          kind: rec.kind,
          lastUsedAt: rec.lastUsedAt,
          byteSize: rec.byteSize,
          rawBytes: rec.rawBytes
        });
        bundleScanned += 1;
        cursor.continue();
      };

      let contentScanned = 0;
      const contentCursorReq = contentStore.index("by_lastUsedAt").openCursor();
      contentCursorReq.onsuccess = () => {
        const cursor = contentCursorReq.result;
        if (!cursor || contentScanned >= maxPerStore) {
          finish();
          return;
        }
        const rec = cursor.value as StoredContentRecord;
        candidates.push({
          store: "content_index",
          key: rec.key,
          lastUsedAt: rec.lastUsedAt,
          byteSize: rec.byteSize
        });
        contentScanned += 1;
        cursor.continue();
      };
    });

    return { deletedCount, freedBytes, meta: finalMeta };
  }

  async clearAll(): Promise<StoredMetaRecord> {
    const db = await this.openDb();
    const tx = db.transaction([BUNDLES_STORE, CONTENT_STORE, META_STORE], "readwrite");
    const empty = createEmptyMeta(Date.now());
    tx.objectStore(BUNDLES_STORE).clear();
    tx.objectStore(CONTENT_STORE).clear();
    tx.objectStore(META_STORE).put(empty);
    await idbTxComplete(tx);
    return empty;
  }

  async listBundleMetadata(): Promise<StoredBundleMetadata[]> {
    const db = await this.openDb();
    const tx = db.transaction(BUNDLES_STORE, "readonly");
    const store = tx.objectStore(BUNDLES_STORE);
    const results: StoredBundleMetadata[] = [];

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("listBundleMetadata failed"));
      tx.onabort = () => reject(tx.error ?? new Error("listBundleMetadata aborted"));

      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const rec = cursor.value as StoredBundleRecord;
        results.push({
          key: rec.key,
          kind: rec.kind,
          byteSize: rec.byteSize,
          rawBytes: rec.rawBytes,
          entryCount: rec.entryCount,
          updatedAt: rec.updatedAt,
          lastUsedAt: rec.lastUsedAt
        });
        cursor.continue();
      };
    });

    return results;
  }

  async listContentMetadata(): Promise<StoredContentMetadata[]> {
    const db = await this.openDb();
    const tx = db.transaction(CONTENT_STORE, "readonly");
    const store = tx.objectStore(CONTENT_STORE);
    const results: StoredContentMetadata[] = [];

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("listContentMetadata failed"));
      tx.onabort = () => reject(tx.error ?? new Error("listContentMetadata aborted"));

      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const rec = cursor.value as StoredContentRecord;
        results.push({
          key: rec.key,
          byteSize: rec.byteSize,
          updatedAt: rec.updatedAt,
          lastUsedAt: rec.lastUsedAt
        });
        cursor.continue();
      };
    });

    return results;
  }

  async deleteByKeyPredicate(
    predicate: (key: string) => boolean
  ): Promise<{ deletedCount: number; freedBytes: number; meta: StoredMetaRecord }> {
    const db = await this.openDb();
    const tx = db.transaction([BUNDLES_STORE, CONTENT_STORE, META_STORE], "readwrite");
    const bundleStore = tx.objectStore(BUNDLES_STORE);
    const contentStore = tx.objectStore(CONTENT_STORE);
    const metaStore = tx.objectStore(META_STORE);

    let deletedCount = 0;
    let freedBytes = 0;
    let freedRawBytes = 0;
    let bundleDeletes = 0;
    let contentDeletes = 0;
    const kindDeltas: Record<BundleKind, number> = {
      route: 0,
      "origin-ui": 0,
      brief: 0,
      glossary: 0
    };
    let finalMeta = createEmptyMeta();

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("deleteByKeyPredicate failed"));
      tx.onabort = () => reject(tx.error ?? new Error("deleteByKeyPredicate aborted"));

      let pending = 3;
      let metaRaw: StoredMetaRecord | undefined;

      const finish = () => {
        if (--pending > 0) return;
        const meta = normalizeMeta(metaRaw);
        if (deletedCount > 0) {
          meta.totalBytes = Math.max(0, meta.totalBytes - freedBytes);
          meta.totalRawBytes = Math.max(0, meta.totalRawBytes - freedRawBytes);
          meta.bundleCount = Math.max(0, meta.bundleCount - bundleDeletes);
          meta.contentEntryCount = Math.max(0, meta.contentEntryCount - contentDeletes);
          for (const kind of Object.keys(kindDeltas) as BundleKind[]) {
            if (kindDeltas[kind] !== 0) {
              applyBundleKindDelta(meta, kind, -kindDeltas[kind]);
            }
          }
          if (meta.bundleCount === 0 && meta.contentEntryCount === 0) {
            meta.totalBytes = 0;
            meta.totalRawBytes = 0;
          }
          meta.updatedAt = Date.now();
          metaStore.put(meta);
        }
        finalMeta = meta;
      };

      const metaReq = metaStore.get(META_RECORD_KEY);
      metaReq.onsuccess = () => {
        metaRaw = metaReq.result as StoredMetaRecord | undefined;
        finish();
      };

      const bundleCursorReq = bundleStore.openCursor();
      bundleCursorReq.onsuccess = () => {
        const cursor = bundleCursorReq.result;
        if (!cursor) {
          finish();
          return;
        }
        const rec = cursor.value as StoredBundleRecord;
        if (predicate(rec.key)) {
          deletedCount += 1;
          bundleDeletes += 1;
          freedBytes += rec.byteSize;
          freedRawBytes += rec.rawBytes;
          kindDeltas[rec.kind] += 1;
          cursor.delete();
        }
        cursor.continue();
      };

      const contentCursorReq = contentStore.openCursor();
      contentCursorReq.onsuccess = () => {
        const cursor = contentCursorReq.result;
        if (!cursor) {
          finish();
          return;
        }
        const rec = cursor.value as StoredContentRecord;
        if (predicate(rec.key)) {
          deletedCount += 1;
          contentDeletes += 1;
          freedBytes += rec.byteSize;
          freedRawBytes += rec.byteSize;
          cursor.delete();
        }
        cursor.continue();
      };
    });

    return { deletedCount, freedBytes, meta: finalMeta };
  }
}

// ---------- In-Memory Driver (Unit Tests & Non-IDB Fallback) ----------

export class MemoryCacheDriver implements PersistentCacheDriver {
  private readonly bundles = new Map<string, StoredBundleRecord>();
  private readonly content = new Map<string, StoredContentRecord>();
  private meta: StoredMetaRecord = createEmptyMeta();

  async getBundle(key: string): Promise<StoredBundleRecord | null> {
    const rec = this.bundles.get(key);
    return rec ? { ...rec, payload: new Uint8Array(rec.payload) } : null;
  }

  async getBundlesMany(keys: string[]): Promise<Array<StoredBundleRecord | null>> {
    return keys.map((k) => {
      const rec = this.bundles.get(k);
      return rec ? { ...rec, payload: new Uint8Array(rec.payload) } : null;
    });
  }

  async putBundle(record: StoredBundleRecord): Promise<StoredMetaRecord> {
    const prev = this.bundles.get(record.key);
    const prevBytes = prev?.byteSize ?? 0;
    const prevRaw = prev?.rawBytes ?? 0;
    this.meta.totalBytes = Math.max(0, this.meta.totalBytes - prevBytes + record.byteSize);
    this.meta.totalRawBytes = Math.max(0, this.meta.totalRawBytes - prevRaw + record.rawBytes);
    if (!prev) {
      this.meta.bundleCount += 1;
      applyBundleKindDelta(this.meta, record.kind, 1);
    } else if (prev.kind !== record.kind) {
      applyBundleKindDelta(this.meta, prev.kind, -1);
      applyBundleKindDelta(this.meta, record.kind, 1);
    }
    this.meta.updatedAt = Math.max(this.meta.updatedAt, record.updatedAt);
    this.bundles.set(record.key, { ...record, payload: new Uint8Array(record.payload) });
    return { ...this.meta };
  }

  async touchBundle(key: string, lastUsedAt: number): Promise<void> {
    const rec = this.bundles.get(key);
    if (!rec) return;
    rec.lastUsedAt = Math.max(rec.lastUsedAt, lastUsedAt);
  }

  async deleteBundle(key: string): Promise<void> {
    const prev = this.bundles.get(key);
    if (!prev) return;
    this.bundles.delete(key);
    this.meta.totalBytes = Math.max(0, this.meta.totalBytes - prev.byteSize);
    this.meta.totalRawBytes = Math.max(0, this.meta.totalRawBytes - prev.rawBytes);
    this.meta.bundleCount = Math.max(0, this.meta.bundleCount - 1);
    applyBundleKindDelta(this.meta, prev.kind, -1);
    this.meta.updatedAt = Date.now();
  }

  async getContentMany(keys: string[]): Promise<Array<StoredContentRecord | null>> {
    return keys.map((k) => {
      const rec = this.content.get(k);
      return rec ? { ...rec } : null;
    });
  }

  async putContentMany(records: StoredContentRecord[]): Promise<StoredMetaRecord> {
    for (const rec of records) {
      const prev = this.content.get(rec.key);
      const prevBytes = prev?.byteSize ?? 0;
      this.meta.totalBytes = Math.max(0, this.meta.totalBytes - prevBytes + rec.byteSize);
      this.meta.totalRawBytes = Math.max(0, this.meta.totalRawBytes - prevBytes + rec.byteSize);
      if (!prev) {
        this.meta.contentEntryCount += 1;
      }
      this.meta.updatedAt = Math.max(this.meta.updatedAt, rec.updatedAt);
      this.content.set(rec.key, { ...rec });
    }
    return { ...this.meta };
  }

  async touchContentMany(
    updates: Array<{ key: string; lastUsedAt: number }>,
    hitDelta: number,
    savedCharsDelta: number
  ): Promise<void> {
    for (const u of updates) {
      const rec = this.content.get(u.key);
      if (!rec) continue;
      rec.lastUsedAt = Math.max(rec.lastUsedAt, u.lastUsedAt);
    }
    if (hitDelta > 0 || savedCharsDelta > 0) {
      this.meta.hitCount += Math.max(0, hitDelta);
      this.meta.savedChars += Math.max(0, savedCharsDelta);
      this.meta.updatedAt = Date.now();
    }
  }

  async deleteContentKeys(keys: string[]): Promise<void> {
    for (const key of keys) {
      const prev = this.content.get(key);
      if (!prev) continue;
      this.content.delete(key);
      this.meta.totalBytes = Math.max(0, this.meta.totalBytes - prev.byteSize);
      this.meta.totalRawBytes = Math.max(0, this.meta.totalRawBytes - prev.byteSize);
      this.meta.contentEntryCount = Math.max(0, this.meta.contentEntryCount - 1);
    }
  }

  async recordHits(hitDelta: number, savedCharsDelta: number): Promise<void> {
    if (hitDelta <= 0 && savedCharsDelta <= 0) return;
    this.meta.hitCount += Math.max(0, hitDelta);
    this.meta.savedChars += Math.max(0, savedCharsDelta);
    this.meta.updatedAt = Date.now();
  }

  async getMeta(): Promise<StoredMetaRecord> {
    return { ...this.meta };
  }

  async markCleanupAt(timestamp: number): Promise<void> {
    this.meta.lastCleanupAt = Math.max(this.meta.lastCleanupAt, timestamp);
  }

  async evictLruBatch(
    targetBytesToFree: number,
    maxPerStore: number,
    now = Date.now()
  ): Promise<{ deletedCount: number; freedBytes: number; meta: StoredMetaRecord }> {
    if (targetBytesToFree <= 0) {
      return { deletedCount: 0, freedBytes: 0, meta: { ...this.meta } };
    }

    const bundleCandidates = Array.from(this.bundles.values())
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)
      .slice(0, maxPerStore)
      .map((r) => ({
        store: "bundles" as const,
        key: r.key,
        kind: r.kind,
        lastUsedAt: r.lastUsedAt,
        byteSize: r.byteSize,
        rawBytes: r.rawBytes
      }));

    const contentCandidates = Array.from(this.content.values())
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)
      .slice(0, maxPerStore)
      .map((r) => ({
        store: "content_index" as const,
        key: r.key,
        lastUsedAt: r.lastUsedAt,
        byteSize: r.byteSize
      }));

    const all = [...bundleCandidates, ...contentCandidates].sort(
      (a, b) => a.lastUsedAt - b.lastUsedAt
    );

    let deletedCount = 0;
    let freedBytes = 0;
    for (const item of all) {
      if (freedBytes >= targetBytesToFree) break;
      deletedCount += 1;
      freedBytes += item.byteSize;
      if (item.store === "bundles") {
        this.bundles.delete(item.key);
        this.meta.totalBytes = Math.max(0, this.meta.totalBytes - item.byteSize);
        this.meta.totalRawBytes = Math.max(0, this.meta.totalRawBytes - item.rawBytes);
        this.meta.bundleCount = Math.max(0, this.meta.bundleCount - 1);
        applyBundleKindDelta(this.meta, item.kind, -1);
      } else {
        this.content.delete(item.key);
        this.meta.totalBytes = Math.max(0, this.meta.totalBytes - item.byteSize);
        this.meta.totalRawBytes = Math.max(0, this.meta.totalRawBytes - item.byteSize);
        this.meta.contentEntryCount = Math.max(0, this.meta.contentEntryCount - 1);
      }
    }

    if (deletedCount > 0) {
      this.meta.lastCleanupAt = now;
      this.meta.updatedAt = now;
    }
    return { deletedCount, freedBytes, meta: { ...this.meta } };
  }

  async clearAll(): Promise<StoredMetaRecord> {
    this.bundles.clear();
    this.content.clear();
    this.meta = createEmptyMeta(Date.now());
    return { ...this.meta };
  }

  async listBundleMetadata(): Promise<StoredBundleMetadata[]> {
    return Array.from(this.bundles.values()).map((rec) => ({
      key: rec.key,
      kind: rec.kind,
      byteSize: rec.byteSize,
      rawBytes: rec.rawBytes,
      entryCount: rec.entryCount,
      updatedAt: rec.updatedAt,
      lastUsedAt: rec.lastUsedAt
    }));
  }

  async listContentMetadata(): Promise<StoredContentMetadata[]> {
    return Array.from(this.content.values()).map((rec) => ({
      key: rec.key,
      byteSize: rec.byteSize,
      updatedAt: rec.updatedAt,
      lastUsedAt: rec.lastUsedAt
    }));
  }

  async deleteByKeyPredicate(
    predicate: (key: string) => boolean
  ): Promise<{ deletedCount: number; freedBytes: number; meta: StoredMetaRecord }> {
    let deletedCount = 0;
    let freedBytes = 0;

    for (const [key, rec] of Array.from(this.bundles.entries())) {
      if (!predicate(key)) continue;
      this.bundles.delete(key);
      deletedCount += 1;
      freedBytes += rec.byteSize;
      this.meta.totalBytes = Math.max(0, this.meta.totalBytes - rec.byteSize);
      this.meta.totalRawBytes = Math.max(0, this.meta.totalRawBytes - rec.rawBytes);
      this.meta.bundleCount = Math.max(0, this.meta.bundleCount - 1);
      applyBundleKindDelta(this.meta, rec.kind, -1);
    }

    for (const [key, rec] of Array.from(this.content.entries())) {
      if (!predicate(key)) continue;
      this.content.delete(key);
      deletedCount += 1;
      freedBytes += rec.byteSize;
      this.meta.totalBytes = Math.max(0, this.meta.totalBytes - rec.byteSize);
      this.meta.totalRawBytes = Math.max(0, this.meta.totalRawBytes - rec.byteSize);
      this.meta.contentEntryCount = Math.max(0, this.meta.contentEntryCount - 1);
    }

    if (deletedCount > 0) {
      if (this.meta.bundleCount === 0 && this.meta.contentEntryCount === 0) {
        this.meta.totalBytes = 0;
        this.meta.totalRawBytes = 0;
      }
      this.meta.updatedAt = Date.now();
    }

    return { deletedCount, freedBytes, meta: { ...this.meta } };
  }
}

// ---------- High-Level Persistent Translation Cache Manager ----------

export interface PersistentCacheOptions {
  driver?: PersistentCacheDriver;
  now?: () => number;
  disableCompression?: boolean;
  /** Override max bytes directly (useful for testing small eviction limits in KB) */
  maxBytesOverride?: number;
  /** Override bytes-per-MB unit (default 1024 * 1024; tests may pass 1024 to test cap scaling) */
  bytesPerMb?: number;
}

export class PersistentTranslationCache {
  private readonly driver: PersistentCacheDriver;
  private readonly nowFn: () => number;
  private readonly disableCompression: boolean;
  private readonly maxBytesOverride?: number;
  private readonly bytesPerMb: number;

  private readonly writeQueues = new Map<string, Promise<void>>();
  private evictionInFlight: Promise<void> | null = null;

  constructor(options?: PersistentCacheOptions) {
    this.driver =
      options?.driver ??
      (typeof indexedDB !== "undefined"
        ? new IndexedDbCacheDriver()
        : new MemoryCacheDriver());
    this.nowFn = options?.now ?? (() => Date.now());
    this.disableCompression = options?.disableCompression === true;
    this.maxBytesOverride = options?.maxBytesOverride;
    this.bytesPerMb = options?.bytesPerMb ?? 1024 * 1024;
  }

  private resolveMaxBytes(maxSizeMb: number): number {
    if (typeof this.maxBytesOverride === "number") {
      return Math.max(0, Math.floor(this.maxBytesOverride));
    }
    const normalizedMb = normalizeCacheMaxSizeMb(maxSizeMb);
    return normalizedMb * this.bytesPerMb;
  }

  private enqueueKeyWrite(key: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.writeQueues.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const cleanup = next.finally(() => {
      if (this.writeQueues.get(key) === cleanup) {
        this.writeQueues.delete(key);
      }
    });
    this.writeQueues.set(key, cleanup);
    return next;
  }

  // ---- Key Builders ----

  private makeRouteKey(scopeKey: string): string {
    return `r::${CACHE_PROMPT_VERSION}::${scopeKey}`;
  }

  private makeOriginUiKey(scopeKey: string): string {
    return `u::${CACHE_PROMPT_VERSION}::${scopeKey}`;
  }

  private makeBriefKey(scopeKey: string): string {
    return `b::${CACHE_PROMPT_VERSION}::${scopeKey}`;
  }

  private makeGlossaryKey(scopeKey: string): string {
    return `g::${CACHE_PROMPT_VERSION}::${scopeKey}`;
  }

  private makeDomainGlossaryKey(domainSlug: string, targetLanguage: string): string {
    return `g::${CACHE_PROMPT_VERSION}::${DOMAIN_GLOSSARY_SCOPE_PREFIX}${targetLanguage}::${domainSlug}`;
  }

  // ---- Generic Bundle Read Helper ----

  private async readBundlePayload<T>(key: string, maxSizeMb: number): Promise<T | null> {
    if (this.resolveMaxBytes(maxSizeMb) <= 0) return null;

    try {
      const rec = await this.driver.getBundle(key);
      if (!rec) return null;

      const decoded = await decompressJsonPayload<T>(rec.payload, rec.compressed);
      if (decoded === null) {
        void this.driver.deleteBundle(key).catch(() => {});
        return null;
      }

      // Throttled LRU recency refresh: pure readonly read on hot revisits
      const now = this.nowFn();
      if (now - rec.lastUsedAt >= SLIDING_REFRESH_MIN_INTERVAL_MS) {
        void this.driver.touchBundle(key, now).catch(() => {});
      }

      return decoded;
    } catch {
      return null;
    }
  }

  private async readIdentityBundlesWithFallback(
    primaryKey: string,
    fallbackKeys: string[],
    maxSizeMb: number
  ): Promise<{
    primary: SerializedIdentityCacheEntry[];
    fallback: SerializedIdentityCacheEntry[];
  }> {
    if (this.resolveMaxBytes(maxSizeMb) <= 0) {
      return { primary: [], fallback: [] };
    }

    try {
      const allKeys = [primaryKey, ...fallbackKeys];
      const records = await this.driver.getBundlesMany(allKeys);
      const now = this.nowFn();

      let primary: SerializedIdentityCacheEntry[] = [];
      const primaryRec = records[0];
      if (primaryRec) {
        const decoded = await decompressJsonPayload<unknown>(
          primaryRec.payload,
          primaryRec.compressed
        );
        if (decoded === null) {
          void this.driver.deleteBundle(primaryRec.key).catch(() => {});
        } else {
          primary = decodeIdentityEntries(decoded);
          if (now - primaryRec.lastUsedAt >= SLIDING_REFRESH_MIN_INTERVAL_MS) {
            void this.driver.touchBundle(primaryRec.key, now).catch(() => {});
          }
        }
      }

      const fallbackRecords: StoredBundleRecord[] = [];
      for (let i = 1; i < records.length; i++) {
        const rec = records[i];
        if (rec) fallbackRecords.push(rec);
      }
      if (fallbackRecords.length === 0) {
        return { primary, fallback: [] };
      }

      // Sort ascending by recency so newer style bundles override older ones per exactId
      // and sit last in lookup priority order without mutating primary storage.
      fallbackRecords.sort(
        (a, b) => a.lastUsedAt - b.lastUsedAt || a.updatedAt - b.updatedAt
      );

      const mergedByExactId = new Map<string, SerializedIdentityCacheEntry>();
      for (const rec of fallbackRecords) {
        const decoded = await decompressJsonPayload<unknown>(rec.payload, rec.compressed);
        if (decoded === null) {
          void this.driver.deleteBundle(rec.key).catch(() => {});
          continue;
        }
        const entries = decodeIdentityEntries(decoded);
        if (entries.length === 0) continue;
        if (now - rec.lastUsedAt >= SLIDING_REFRESH_MIN_INTERVAL_MS) {
          void this.driver.touchBundle(rec.key, now).catch(() => {});
        }
        for (const entry of entries) {
          mergedByExactId.delete(entry.exactId);
          mergedByExactId.set(entry.exactId, entry);
        }
      }

      return {
        primary,
        fallback: Array.from(mergedByExactId.values())
      };
    } catch {
      return { primary: [], fallback: [] };
    }
  }

  // ---- L1: Route Identity Bundle ----

  async getRouteEntries(
    routeScopeKey: string,
    maxSizeMb: number
  ): Promise<SerializedIdentityCacheEntry[]> {
    const raw = await this.readBundlePayload<unknown>(
      this.makeRouteKey(routeScopeKey),
      maxSizeMb
    );
    return decodeIdentityEntries(raw);
  }

  async getRouteEntriesWithFallback(
    primaryRouteScopeKey: string,
    fallbackRouteScopeKeys: string[],
    maxSizeMb: number
  ): Promise<{
    primary: SerializedIdentityCacheEntry[];
    fallback: SerializedIdentityCacheEntry[];
  }> {
    return this.readIdentityBundlesWithFallback(
      this.makeRouteKey(primaryRouteScopeKey),
      fallbackRouteScopeKeys.map((k) => this.makeRouteKey(k)),
      maxSizeMb
    );
  }

  async mergeRouteEntries(
    routeScopeKey: string,
    incoming: SerializedIdentityCacheEntry[],
    maxSizeMb: number
  ): Promise<void> {
    const maxBytes = this.resolveMaxBytes(maxSizeMb);
    if (maxBytes <= 0 || incoming.length === 0) return;

    const key = this.makeRouteKey(routeScopeKey);
    await this.enqueueKeyWrite(key, async () => {
      try {
        const now = this.nowFn();
        const existingRec = await this.driver.getBundle(key);
        let existingEntries: SerializedIdentityCacheEntry[] = [];
        if (existingRec) {
          const decoded = await decompressJsonPayload<unknown>(
            existingRec.payload,
            existingRec.compressed
          );
          existingEntries = decodeIdentityEntries(decoded);
        }

        const merged = mergeIdentityEntryList(existingEntries, incoming, MAX_ROUTE_BUNDLE_ENTRIES, now);
        const encoded = encodeIdentityEntries(merged);
        const { bytes, rawBytes, compressed } = await compressJsonPayload(encoded, {
          disableCompression: this.disableCompression
        });
        const byteSize = estimateBundleRecordBytes(key, bytes.byteLength);

        const meta = await this.driver.putBundle({
          key,
          kind: "route",
          payload: bytes,
          compressed,
          byteSize,
          rawBytes,
          entryCount: merged.length,
          updatedAt: now,
          lastUsedAt: now,
          expiresAt: NO_EXPIRY_TIMESTAMP
        });

        await this.maybeMaintainQuota(meta, maxBytes, now);
      } catch {
        // Non-fatal persistence failure
      }
    });
  }

  // ---- L2: Origin UI Identity Bundle ----

  async getOriginUiEntries(
    originScopeKey: string,
    maxSizeMb: number
  ): Promise<SerializedIdentityCacheEntry[]> {
    const raw = await this.readBundlePayload<unknown>(
      this.makeOriginUiKey(originScopeKey),
      maxSizeMb
    );
    return decodeIdentityEntries(raw);
  }

  async getOriginUiEntriesWithFallback(
    primaryOriginScopeKey: string,
    fallbackOriginScopeKeys: string[],
    maxSizeMb: number
  ): Promise<{
    primary: SerializedIdentityCacheEntry[];
    fallback: SerializedIdentityCacheEntry[];
  }> {
    return this.readIdentityBundlesWithFallback(
      this.makeOriginUiKey(primaryOriginScopeKey),
      fallbackOriginScopeKeys.map((k) => this.makeOriginUiKey(k)),
      maxSizeMb
    );
  }

  async mergeOriginUiEntries(
    originScopeKey: string,
    incoming: SerializedIdentityCacheEntry[],
    maxSizeMb: number
  ): Promise<void> {
    const maxBytes = this.resolveMaxBytes(maxSizeMb);
    if (maxBytes <= 0 || incoming.length === 0) return;

    const key = this.makeOriginUiKey(originScopeKey);
    await this.enqueueKeyWrite(key, async () => {
      try {
        const now = this.nowFn();
        const existingRec = await this.driver.getBundle(key);
        let existingEntries: SerializedIdentityCacheEntry[] = [];
        if (existingRec) {
          const decoded = await decompressJsonPayload<unknown>(
            existingRec.payload,
            existingRec.compressed
          );
          existingEntries = decodeIdentityEntries(decoded);
        }

        const merged = mergeIdentityEntryList(
          existingEntries,
          incoming,
          MAX_ORIGIN_UI_BUNDLE_ENTRIES,
          now
        );
        const encoded = encodeIdentityEntries(merged);
        const { bytes, rawBytes, compressed } = await compressJsonPayload(encoded, {
          disableCompression: this.disableCompression
        });
        const byteSize = estimateBundleRecordBytes(key, bytes.byteLength);

        const meta = await this.driver.putBundle({
          key,
          kind: "origin-ui",
          payload: bytes,
          compressed,
          byteSize,
          rawBytes,
          entryCount: merged.length,
          updatedAt: now,
          lastUsedAt: now,
          expiresAt: NO_EXPIRY_TIMESTAMP
        });

        await this.maybeMaintainQuota(meta, maxBytes, now);
      } catch {
        // Non-fatal persistence failure
      }
    });
  }

  // ---- L3: Origin-Scoped Long-Text Content Index ----

  async lookupContentEntries(params: {
    origin: string;
    targetLanguage: string;
    modelId: string;
    translationStyle?: TranslationStyle;
    items: ContentCacheQueryItem[];
    maxSizeMb: number;
  }): Promise<Record<string, string>> {
    const result = await this.lookupContentEntriesWithFallback({
      ...params,
      fallbackStyles: []
    });
    return result.hits;
  }

  async lookupContentEntriesWithFallback(params: {
    origin: string;
    targetLanguage: string;
    modelId: string;
    translationStyle?: TranslationStyle;
    fallbackStyles?: TranslationStyle[];
    items: ContentCacheQueryItem[];
    maxSizeMb: number;
    staleMatchers?: CompiledTermMatcher[];
  }): Promise<ContentCacheLookupResult> {
    if (this.resolveMaxBytes(params.maxSizeMb) <= 0 || params.items.length === 0) {
      return { hits: {}, fallbackIds: [] };
    }

    const candidates: Array<{ item: ContentCacheQueryItem; canonical: string; key: string }> = [];
    for (const item of params.items) {
      if (!isEligibleForContentIndex(item)) continue;
      const canonical = normalizeContentSource(item.source);
      const key = buildContentIndexKey({
        origin: params.origin,
        targetLanguage: params.targetLanguage,
        modelId: params.modelId,
        translationStyle: params.translationStyle,
        source: canonical,
        role: item.role,
        hasSlots: item.hasSlots,
        slotCount: item.slotCount
      });
      candidates.push({ item, canonical, key });
    }

    if (candidates.length === 0) return { hits: {}, fallbackIds: [] };

    try {
      const records = await this.driver.getContentMany(candidates.map((c) => c.key));
      const now = this.nowFn();
      const staleMatchers = params.staleMatchers ?? [];
      const hits: Record<string, string> = {};
      const fallbackIds: string[] = [];
      const toTouch: Array<{ key: string; lastUsedAt: number }> = [];
      const staleKeysToDelete: string[] = [];
      const missed: Array<{ item: ContentCacheQueryItem; canonical: string }> = [];
      let hitCount = 0;
      let savedChars = 0;

      for (let i = 0; i < candidates.length; i++) {
        const rec = records[i];
        const { item, canonical, key } = candidates[i]!;

        if (
          rec &&
          rec.source === canonical &&
          rec.role === item.role &&
          rec.hasSlots === item.hasSlots &&
          rec.slotCount === item.slotCount
        ) {
          if (
            staleMatchers.length > 0 &&
            isCachedBlockStaleAtReadTime(rec.source, rec.translated, staleMatchers, rec.updatedAt)
          ) {
            staleKeysToDelete.push(key);
            missed.push({ item, canonical });
            continue;
          }
          hits[item.id] = rec.translated;
          hitCount += 1;
          savedChars += canonical.length + rec.translated.length;
          if (now - rec.lastUsedAt >= SLIDING_REFRESH_MIN_INTERVAL_MS) {
            toTouch.push({ key, lastUsedAt: now });
          }
        } else {
          missed.push({ item, canonical });
        }
      }

      const fallbackStyles = params.fallbackStyles ?? [];
      if (missed.length > 0 && fallbackStyles.length > 0) {
        const fallbackKeys: string[] = [];
        for (const miss of missed) {
          for (const style of fallbackStyles) {
            fallbackKeys.push(
              buildContentIndexKey({
                origin: params.origin,
                targetLanguage: params.targetLanguage,
                modelId: params.modelId,
                translationStyle: style,
                source: miss.canonical,
                role: miss.item.role,
                hasSlots: miss.item.hasSlots,
                slotCount: miss.item.slotCount
              })
            );
          }
        }

        const fallbackRecords = await this.driver.getContentMany(fallbackKeys);
        const stride = fallbackStyles.length;

        for (let m = 0; m < missed.length; m++) {
          const { item, canonical } = missed[m]!;
          let bestRec: StoredContentRecord | null = null;
          let bestKey = "";

          for (let s = 0; s < stride; s++) {
            const idx = m * stride + s;
            const rec = fallbackRecords[idx];
            if (!rec) continue;
            if (
              rec.source !== canonical ||
              rec.role !== item.role ||
              rec.hasSlots !== item.hasSlots ||
              rec.slotCount !== item.slotCount
            ) {
              continue;
            }
            if (
              staleMatchers.length > 0 &&
              isCachedBlockStaleAtReadTime(
                rec.source,
                rec.translated,
                staleMatchers,
                rec.updatedAt
              )
            ) {
              staleKeysToDelete.push(fallbackKeys[idx]!);
              continue;
            }
            if (
              !bestRec ||
              rec.lastUsedAt > bestRec.lastUsedAt ||
              (rec.lastUsedAt === bestRec.lastUsedAt && rec.updatedAt > bestRec.updatedAt)
            ) {
              bestRec = rec;
              bestKey = fallbackKeys[idx]!;
            }
          }

          if (bestRec) {
            hits[item.id] = bestRec.translated;
            fallbackIds.push(item.id);
            hitCount += 1;
            savedChars += canonical.length + bestRec.translated.length;
            if (now - bestRec.lastUsedAt >= SLIDING_REFRESH_MIN_INTERVAL_MS) {
              toTouch.push({ key: bestKey, lastUsedAt: now });
            }
          }
        }
      }

      if (staleKeysToDelete.length > 0) {
        void this.driver.deleteContentKeys(staleKeysToDelete).catch(() => {});
      }

      if (toTouch.length > 0 || hitCount > 0) {
        void this.driver.touchContentMany(toTouch, hitCount, savedChars).catch(() => {});
      }

      return { hits, fallbackIds };
    } catch {
      return { hits: {}, fallbackIds: [] };
    }
  }

  async indexContentFromIdentityEntries(params: {
    origin: string;
    targetLanguage: string;
    modelId: string;
    translationStyle?: TranslationStyle;
    entries: SerializedIdentityCacheEntry[];
    maxSizeMb: number;
  }): Promise<void> {
    const maxBytes = this.resolveMaxBytes(params.maxSizeMb);
    if (maxBytes <= 0 || params.entries.length === 0) return;

    const now = this.nowFn();
    const deduped = new Map<string, StoredContentRecord>();

    for (const entry of params.entries) {
      if (!isEligibleForContentIndex(entry)) continue;
      const canonical = normalizeContentSource(entry.source);
      const translated = entry.translated.trim();
      const key = buildContentIndexKey({
        origin: params.origin,
        targetLanguage: params.targetLanguage,
        modelId: params.modelId,
        translationStyle: params.translationStyle,
        source: canonical,
        role: entry.role,
        hasSlots: entry.hasSlots,
        slotCount: entry.slotCount || 1
      });
      deduped.set(key, {
        key,
        source: canonical,
        translated,
        role: entry.role,
        hasSlots: Boolean(entry.hasSlots),
        slotCount: entry.slotCount || 1,
        byteSize: estimateContentRecordBytes(key, canonical, translated),
        updatedAt: entry.updatedAt || now,
        lastUsedAt: now,
        expiresAt: NO_EXPIRY_TIMESTAMP
      });
    }

    if (deduped.size === 0) return;

    try {
      const meta = await this.driver.putContentMany(Array.from(deduped.values()));
      await this.maybeMaintainQuota(meta, maxBytes, now);
    } catch {
      // Non-fatal
    }
  }

  // ---- Page Brief & Origin Glossary ----

  async getBrief(briefScopeKey: string, maxSizeMb: number): Promise<TranslationBrief | null> {
    return this.readBundlePayload<TranslationBrief>(this.makeBriefKey(briefScopeKey), maxSizeMb);
  }

  async getBriefWithFallback(
    primaryBriefScopeKey: string,
    fallbackBriefScopeKeys: string[],
    maxSizeMb: number
  ): Promise<{ brief: TranslationBrief; isFallback: boolean } | null> {
    if (this.resolveMaxBytes(maxSizeMb) <= 0) return null;

    try {
      const keys = [
        this.makeBriefKey(primaryBriefScopeKey),
        ...fallbackBriefScopeKeys.map((k) => this.makeBriefKey(k))
      ];
      const records = await this.driver.getBundlesMany(keys);
      const now = this.nowFn();

      const primaryRec = records[0];
      if (primaryRec) {
        const decoded = await decompressJsonPayload<TranslationBrief>(
          primaryRec.payload,
          primaryRec.compressed
        );
        if (decoded === null) {
          void this.driver.deleteBundle(primaryRec.key).catch(() => {});
        } else {
          if (now - primaryRec.lastUsedAt >= SLIDING_REFRESH_MIN_INTERVAL_MS) {
            void this.driver.touchBundle(primaryRec.key, now).catch(() => {});
          }
          return { brief: decoded, isFallback: false };
        }
      }

      const fallbackRecords: StoredBundleRecord[] = [];
      for (let i = 1; i < records.length; i++) {
        const rec = records[i];
        if (rec) fallbackRecords.push(rec);
      }
      fallbackRecords.sort(
        (a, b) => b.lastUsedAt - a.lastUsedAt || b.updatedAt - a.updatedAt
      );

      for (const rec of fallbackRecords) {
        const decoded = await decompressJsonPayload<TranslationBrief>(
          rec.payload,
          rec.compressed
        );
        if (decoded === null) {
          void this.driver.deleteBundle(rec.key).catch(() => {});
          continue;
        }
        if (now - rec.lastUsedAt >= SLIDING_REFRESH_MIN_INTERVAL_MS) {
          void this.driver.touchBundle(rec.key, now).catch(() => {});
        }
        return { brief: decoded, isFallback: true };
      }

      return null;
    } catch {
      return null;
    }
  }

  async putBrief(
    briefScopeKey: string,
    brief: TranslationBrief,
    maxSizeMb: number
  ): Promise<void> {
    const maxBytes = this.resolveMaxBytes(maxSizeMb);
    if (maxBytes <= 0) return;

    const key = this.makeBriefKey(briefScopeKey);
    await this.enqueueKeyWrite(key, async () => {
      try {
        const now = this.nowFn();
        const { bytes, rawBytes, compressed } = await compressJsonPayload(brief, {
          disableCompression: this.disableCompression
        });
        const byteSize = estimateBundleRecordBytes(key, bytes.byteLength);
        const meta = await this.driver.putBundle({
          key,
          kind: "brief",
          payload: bytes,
          compressed,
          byteSize,
          rawBytes,
          entryCount: brief.glossary.length,
          updatedAt: now,
          lastUsedAt: now,
          expiresAt: NO_EXPIRY_TIMESTAMP
        });
        await this.maybeMaintainQuota(meta, maxBytes, now);
      } catch {
        // Non-fatal
      }
    });
  }

  async getOriginGlossary(originScopeKey: string, maxSizeMb: number): Promise<GlossaryEntry[]> {
    const res = await this.readBundlePayload<GlossaryEntry[]>(
      this.makeGlossaryKey(originScopeKey),
      maxSizeMb
    );
    return Array.isArray(res) ? res : [];
  }

  async mergeOriginGlossary(
    originScopeKey: string,
    incoming: GlossaryEntry[],
    maxSizeMb: number
  ): Promise<void> {
    const maxBytes = this.resolveMaxBytes(maxSizeMb);
    if (maxBytes <= 0 || incoming.length === 0) return;

    const key = this.makeGlossaryKey(originScopeKey);
    await this.enqueueKeyWrite(key, async () => {
      try {
        const now = this.nowFn();
        const existingRec = await this.driver.getBundle(key);
        let existing: GlossaryEntry[] = [];
        if (existingRec) {
          const decoded = await decompressJsonPayload<GlossaryEntry[]>(
            existingRec.payload,
            existingRec.compressed
          );
          if (Array.isArray(decoded)) existing = decoded;
        }

        const mergedList = mergeGlossaryEntries(
          existing,
          incoming,
          MAX_ORIGIN_GLOSSARY_TERMS,
          "source"
        );
        const { bytes, rawBytes, compressed } = await compressJsonPayload(mergedList, {
          disableCompression: this.disableCompression
        });
        const byteSize = estimateBundleRecordBytes(key, bytes.byteLength);

        const meta = await this.driver.putBundle({
          key,
          kind: "glossary",
          payload: bytes,
          compressed,
          byteSize,
          rawBytes,
          entryCount: mergedList.length,
          updatedAt: now,
          lastUsedAt: now,
          expiresAt: NO_EXPIRY_TIMESTAMP
        });
        await this.maybeMaintainQuota(meta, maxBytes, now);
      } catch {
        // Non-fatal
      }
    });
  }

  // ---- Cross-Site Domain Entity Glossary (domain + entity + target_locale) ----

  async getDomainGlossary(
    domainSlug: string,
    targetLanguage: string,
    maxSizeMb: number
  ): Promise<GlossaryEntry[]> {
    const slug = domainSlug.trim().toLowerCase();
    if (!slug || !targetLanguage) return [];
    const res = await this.readBundlePayload<GlossaryEntry[]>(
      this.makeDomainGlossaryKey(slug, targetLanguage),
      maxSizeMb
    );
    return Array.isArray(res) ? res : [];
  }

  async mergeDomainGlossary(
    domainSlug: string,
    targetLanguage: string,
    incoming: GlossaryEntry[],
    maxSizeMb: number
  ): Promise<void> {
    const slug = domainSlug.trim().toLowerCase();
    const maxBytes = this.resolveMaxBytes(maxSizeMb);
    if (!slug || !targetLanguage || maxBytes <= 0 || incoming.length === 0) return;

    // Only persist entries backed by verified external provenance to cross-site domain glossaries
    const eligible = incoming.filter((entry) => isVerifiedGlossaryEntry(entry));
    if (eligible.length === 0) return;

    const key = this.makeDomainGlossaryKey(slug, targetLanguage);
    await this.enqueueKeyWrite(key, async () => {
      try {
        const now = this.nowFn();
        const existingRec = await this.driver.getBundle(key);
        let existing: GlossaryEntry[] = [];
        if (existingRec) {
          const decoded = await decompressJsonPayload<GlossaryEntry[]>(
            existingRec.payload,
            existingRec.compressed
          );
          if (Array.isArray(decoded)) existing = decoded;
        }

        const mergedList = mergeGlossaryEntries(
          existing,
          eligible,
          MAX_DOMAIN_GLOSSARY_TERMS,
          "entity"
        );
        const { bytes, rawBytes, compressed } = await compressJsonPayload(mergedList, {
          disableCompression: this.disableCompression
        });
        const byteSize = estimateBundleRecordBytes(key, bytes.byteLength);

        const meta = await this.driver.putBundle({
          key,
          kind: "glossary",
          payload: bytes,
          compressed,
          byteSize,
          rawBytes,
          entryCount: mergedList.length,
          updatedAt: now,
          lastUsedAt: now,
          expiresAt: NO_EXPIRY_TIMESTAMP
        });
        await this.maybeMaintainQuota(meta, maxBytes, now);
      } catch {
        // Non-fatal
      }
    });
  }

  async listDomainGlossarySlugs(
    targetLanguage: string,
    maxSizeMb: number
  ): Promise<string[]> {
    if (!targetLanguage || this.resolveMaxBytes(maxSizeMb) <= 0) return [];
    try {
      const bundles = await this.driver.listBundleMetadata();
      const slugs: string[] = [];
      for (const b of bundles) {
        if (b.kind !== "glossary") continue;
        const parsed = parseDomainGlossaryKey(b.key);
        if (parsed && parsed.targetLanguage === targetLanguage) {
          slugs.push(parsed.domainSlug);
        }
      }
      return slugs;
    } catch {
      return [];
    }
  }

  async lookupDomainGlossaryTerm(params: {
    domainSlugs: string[];
    targetLanguage: string;
    canonicalName?: string;
    term?: string;
    maxSizeMb: number;
  }): Promise<GlossaryEntry | null> {
    if (
      params.domainSlugs.length === 0 ||
      !params.targetLanguage ||
      this.resolveMaxBytes(params.maxSizeMb) <= 0
    ) {
      return null;
    }

    const keys = params.domainSlugs
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .map((s) => this.makeDomainGlossaryKey(s, params.targetLanguage));
    if (keys.length === 0) return null;

    try {
      const records = await this.driver.getBundlesMany(keys);
      const now = this.nowFn();
      const allEntries: GlossaryEntry[] = [];
      for (const rec of records) {
        if (!rec) continue;
        const decoded = await decompressJsonPayload<GlossaryEntry[]>(rec.payload, rec.compressed);
        if (!Array.isArray(decoded)) continue;
        if (now - rec.lastUsedAt >= SLIDING_REFRESH_MIN_INTERVAL_MS) {
          void this.driver.touchBundle(rec.key, now).catch(() => {});
        }
        allEntries.push(...decoded);
      }
      return findMatchingGlossaryEntry(allEntries, {
        canonicalName: params.canonicalName,
        term: params.term,
        requireVerifiedOrHigh: true
      });
    } catch {
      return null;
    }
  }

  // ---- Hit Recording, Stats, Quota Maintenance & Clear ----

  async recordCacheHits(hitDelta: number, savedCharsDelta: number, maxSizeMb: number): Promise<void> {
    if (this.resolveMaxBytes(maxSizeMb) <= 0 || hitDelta <= 0) return;
    try {
      await this.driver.recordHits(hitDelta, savedCharsDelta);
    } catch {
      // Non-fatal
    }
  }

  async getStats(maxSizeMb: number): Promise<PersistentCacheStats> {
    const normalizedMb = normalizeCacheMaxSizeMb(maxSizeMb);
    const maxBytes = this.resolveMaxBytes(normalizedMb);
    try {
      const meta = await this.driver.getMeta();
      return {
        enabled: maxBytes > 0,
        maxBytes,
        maxSizeMb: normalizedMb,
        totalBytes: meta.totalBytes,
        totalRawBytes: meta.totalRawBytes,
        bundleCount: meta.bundleCount,
        routeBundleCount: meta.routeBundleCount,
        originUiBundleCount: meta.originUiBundleCount,
        contentEntryCount: meta.contentEntryCount,
        briefCount: meta.briefCount,
        glossaryCount: meta.glossaryCount,
        hitCount: meta.hitCount,
        savedChars: meta.savedChars,
        lastCleanupAt: meta.lastCleanupAt,
        updatedAt: meta.updatedAt
      };
    } catch {
      return {
        enabled: maxBytes > 0,
        maxBytes,
        maxSizeMb: normalizedMb,
        totalBytes: 0,
        totalRawBytes: 0,
        bundleCount: 0,
        routeBundleCount: 0,
        originUiBundleCount: 0,
        contentEntryCount: 0,
        briefCount: 0,
        glossaryCount: 0,
        hitCount: 0,
        savedChars: 0,
        lastCleanupAt: 0,
        updatedAt: 0
      };
    }
  }

  async clearAll(maxSizeMb: number): Promise<PersistentCacheStats> {
    try {
      await Promise.allSettled(Array.from(this.writeQueues.values()));
      await this.driver.clearAll();
    } catch {
      // Non-fatal
    }
    return this.getStats(maxSizeMb);
  }

  // ---- Per-Domain Inspection & Clearing ----

  async listDomains(): Promise<DomainCacheSummary[]> {
    try {
      const [bundles, contents] = await Promise.all([
        this.driver.listBundleMetadata(),
        this.driver.listContentMetadata()
      ]);

      interface DomainAccumulator {
        domain: string;
        totalBytes: number;
        routeBundleCount: number;
        originUiBundleCount: number;
        contentEntryCount: number;
        briefCount: number;
        glossaryCount: number;
        styles: Set<TranslationStyle>;
        lastUsedAt: number;
        updatedAt: number;
      }

      const map = new Map<string, DomainAccumulator>();
      const getOrCreate = (domain: string): DomainAccumulator => {
        let acc = map.get(domain);
        if (!acc) {
          acc = {
            domain,
            totalBytes: 0,
            routeBundleCount: 0,
            originUiBundleCount: 0,
            contentEntryCount: 0,
            briefCount: 0,
            glossaryCount: 0,
            styles: new Set<TranslationStyle>(),
            lastUsedAt: 0,
            updatedAt: 0
          };
          map.set(domain, acc);
        }
        return acc;
      };

      for (const b of bundles) {
        const domain = extractDomainFromCacheKey(b.key);
        if (!domain) continue;
        const acc = getOrCreate(domain);
        acc.totalBytes += Math.max(0, b.byteSize);
        acc.lastUsedAt = Math.max(acc.lastUsedAt, b.lastUsedAt || 0);
        acc.updatedAt = Math.max(acc.updatedAt, b.updatedAt || 0);
        switch (b.kind) {
          case "route":
            acc.routeBundleCount += 1;
            break;
          case "origin-ui":
            acc.originUiBundleCount += 1;
            break;
          case "brief":
            acc.briefCount += 1;
            break;
          case "glossary":
            acc.glossaryCount += 1;
            break;
        }
        const style = extractStyleFromCacheKey(b.key);
        if (style) acc.styles.add(style);
      }

      for (const c of contents) {
        const domain = extractDomainFromCacheKey(c.key);
        if (!domain) continue;
        const acc = getOrCreate(domain);
        acc.totalBytes += Math.max(0, c.byteSize);
        acc.contentEntryCount += 1;
        acc.lastUsedAt = Math.max(acc.lastUsedAt, c.lastUsedAt || 0);
        acc.updatedAt = Math.max(acc.updatedAt, c.updatedAt || 0);
        const style = extractStyleFromCacheKey(c.key);
        if (style) acc.styles.add(style);
      }

      const styleOrder = TRANSLATION_STYLES.map((opt) => opt.id);
      const summaries: DomainCacheSummary[] = Array.from(map.values()).map((acc) => ({
        domain: acc.domain,
        totalBytes: acc.totalBytes,
        routeBundleCount: acc.routeBundleCount,
        originUiBundleCount: acc.originUiBundleCount,
        contentEntryCount: acc.contentEntryCount,
        briefCount: acc.briefCount,
        glossaryCount: acc.glossaryCount,
        entryCount:
          acc.routeBundleCount +
          acc.originUiBundleCount +
          acc.contentEntryCount +
          acc.briefCount +
          acc.glossaryCount,
        styles: styleOrder.filter((s) => acc.styles.has(s)),
        lastUsedAt: acc.lastUsedAt,
        updatedAt: acc.updatedAt
      }));

      summaries.sort(
        (a, b) =>
          b.lastUsedAt - a.lastUsedAt ||
          b.totalBytes - a.totalBytes ||
          a.domain.localeCompare(b.domain)
      );
      return summaries;
    } catch {
      return [];
    }
  }

  async getDomainSummary(domain: string): Promise<DomainCacheSummary | null> {
    const target = normalizeCacheDomain(domain);
    if (!target) return null;
    const all = await this.listDomains();
    return all.find((item) => item.domain === target) ?? null;
  }

  async clearDomain(
    domain: string,
    maxSizeMb: number
  ): Promise<{ deletedCount: number; freedBytes: number; stats: PersistentCacheStats }> {
    const target = normalizeCacheDomain(domain);
    if (!target) {
      return { deletedCount: 0, freedBytes: 0, stats: await this.getStats(maxSizeMb) };
    }

    try {
      const pendingForDomain: Promise<void>[] = [];
      for (const [key, promise] of this.writeQueues.entries()) {
        if (extractDomainFromCacheKey(key) === target) {
          pendingForDomain.push(promise);
        }
      }
      if (pendingForDomain.length > 0) {
        await Promise.allSettled(pendingForDomain);
      }

      const result = await this.driver.deleteByKeyPredicate(
        (key) => extractDomainFromCacheKey(key) === target
      );

      // Also prune cross-site domain glossary entries exclusively learned from this site
      const bundles = await this.driver.listBundleMetadata();
      const now = this.nowFn();
      for (const b of bundles) {
        if (b.kind !== "glossary" || !parseDomainGlossaryKey(b.key)) continue;
        const rec = await this.driver.getBundle(b.key);
        if (!rec) continue;
        const decoded = await decompressJsonPayload<GlossaryEntry[]>(rec.payload, rec.compressed);
        if (!Array.isArray(decoded)) continue;
        const remaining = decoded.filter(
          (entry) => normalizeCacheDomain(entry.learnedFromDomain ?? "") !== target
        );
        if (remaining.length === decoded.length) continue;
        if (remaining.length === 0) {
          await this.driver.deleteBundle(b.key);
        } else {
          const { bytes, rawBytes, compressed } = await compressJsonPayload(remaining, {
            disableCompression: this.disableCompression
          });
          await this.driver.putBundle({
            key: b.key,
            kind: "glossary",
            payload: bytes,
            compressed,
            byteSize: estimateBundleRecordBytes(b.key, bytes.byteLength),
            rawBytes,
            entryCount: remaining.length,
            updatedAt: now,
            lastUsedAt: rec.lastUsedAt,
            expiresAt: NO_EXPIRY_TIMESTAMP
          });
        }
      }

      return {
        deletedCount: result.deletedCount,
        freedBytes: result.freedBytes,
        stats: await this.getStats(maxSizeMb)
      };
    } catch {
      return { deletedCount: 0, freedBytes: 0, stats: await this.getStats(maxSizeMb) };
    }
  }

  /**
   * Read-only export of legacy cross-site domain glossary bundles (`g::v1::domain::*`)
   * for one-time migration into the dedicated local GlossaryStore.
   */
  async exportAllDomainGlossaries(): Promise<
    Array<{ targetLanguage: string; domainSlug: string; entries: GlossaryEntry[] }>
  > {
    try {
      const bundles = await this.driver.listBundleMetadata();
      const out: Array<{ targetLanguage: string; domainSlug: string; entries: GlossaryEntry[] }> = [];
      for (const b of bundles) {
        if (b.kind !== "glossary") continue;
        const parsed = parseDomainGlossaryKey(b.key);
        if (!parsed) continue;
        const rec = await this.driver.getBundle(b.key);
        if (!rec) continue;
        const decoded = await decompressJsonPayload<GlossaryEntry[]>(rec.payload, rec.compressed);
        if (!Array.isArray(decoded) || decoded.length === 0) continue;
        out.push({
          targetLanguage: parsed.targetLanguage,
          domainSlug: parsed.domainSlug,
          entries: decoded
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  /**
   * Surgically invalidates only cached route/origin-ui/content blocks whose source text
   * mentions any of the edited/deleted/newly-learned glossary terms, preserving all
   * unrelated cached translations on the site.
   *
   * When `expectedTargetsByTerm` is provided (e.g. for newly auto-learned terms), blocks
   * whose cached translation ALREADY contains the expected target are preserved.
   */
  async invalidateEntriesMatchingTerms(params: {
    targetLanguage?: string;
    terms: string[];
    domain?: string;
    expectedTargetsByTerm?: Record<string, string | string[]>;
    throwOnError?: boolean;
  }): Promise<number> {
    const normalizedExpected = new Map<string, string | string[]>();
    if (params.expectedTargetsByTerm) {
      for (const [rawKey, rawVal] of Object.entries(params.expectedTargetsByTerm)) {
        const k = rawKey.trim().toLowerCase();
        if (!k || !rawVal) continue;
        if (Array.isArray(rawVal)) {
          const vals = rawVal.map((v) => v?.trim()).filter((v): v is string => Boolean(v));
          if (vals.length > 0) normalizedExpected.set(k, vals);
        } else {
          const v = rawVal.trim();
          if (v) normalizedExpected.set(k, v);
        }
      }
    }

    const matchers: CompiledTermMatcher[] = [];
    const seenTerms = new Set<string>();
    for (const rawTerm of params.terms) {
      const cleaned = rawTerm.trim();
      if (!cleaned) continue;
      const lower = cleaned.toLowerCase();
      if (seenTerms.has(lower)) continue;
      seenTerms.add(lower);
      const compiled = compileTermMatcher(cleaned, {
        expectedTarget: normalizedExpected.get(lower)
      });
      if (compiled) matchers.push(compiled);
    }
    if (matchers.length === 0) return 0;

    const targetDomain = params.domain ? normalizeCacheDomain(params.domain) : "";
    const targetLang = params.targetLanguage?.trim() || "";
    const langMiddle = targetLang ? `::${targetLang}::` : "";
    const langSuffix = targetLang ? `::${targetLang}` : "";
    const matchesKeyScope = (key: string): boolean => {
      if (targetDomain && extractDomainFromCacheKey(key) !== targetDomain) return false;
      if (targetLang && !key.includes(langMiddle) && !key.endsWith(langSuffix)) return false;
      return true;
    };
    const isBriefStale = (brief: TranslationBrief): boolean => {
      const briefTexts = [
        brief.summary,
        brief.domain,
        brief.pageContext?.topic,
        ...(Array.isArray(brief.searchedTerms) ? brief.searchedTerms : []),
        ...(Array.isArray(brief.glossary)
          ? brief.glossary.flatMap((g) => [g?.source ?? "", g?.canonicalName ?? ""])
          : [])
      ]
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .join("\n");
      if (!briefTexts) return false;
      const plain = stripInlineSlotTags(briefTexts);
      const plainLower = plain.toLowerCase();

      const briefTargetsBySource = new Map<string, string>();
      if (Array.isArray(brief.glossary)) {
        for (const g of brief.glossary) {
          if (typeof g?.target !== "string") continue;
          const normTarget = g.target.trim().toLowerCase();
          if (typeof g.source === "string" && g.source.trim()) {
            briefTargetsBySource.set(g.source.trim().toLowerCase(), normTarget);
          }
          if (typeof g.canonicalName === "string" && g.canonicalName.trim()) {
            briefTargetsBySource.set(g.canonicalName.trim().toLowerCase(), normTarget);
          }
        }
      }

      for (const matcher of matchers) {
        if (!matcher.match(plain, plainLower)) continue;
        const expected = matcher.expectedTargetsLower;
        if (!expected || expected.length === 0) return true;
        const existingTarget = briefTargetsBySource.get(matcher.term.toLowerCase());
        if (!existingTarget || !expected.some((exp) => existingTarget.includes(exp))) {
          return true;
        }
      }
      return false;
    };

    let removedCount = 0;
    try {
      const now = this.nowFn();
      const bundles = await this.driver.listBundleMetadata();
      for (const b of bundles) {
        if (b.kind !== "route" && b.kind !== "origin-ui" && b.kind !== "brief") continue;
        if (!matchesKeyScope(b.key)) continue;
        await this.enqueueKeyWrite(b.key, async () => {
          const rec = await this.driver.getBundle(b.key);
          if (!rec) return;
          if (b.kind === "brief") {
            const brief = await decompressJsonPayload<TranslationBrief>(
              rec.payload,
              rec.compressed
            );
            if (brief && typeof brief === "object" && isBriefStale(brief)) {
              await this.driver.deleteBundle(b.key);
              removedCount += 1;
            }
            return;
          }

          const decoded = await decompressJsonPayload<unknown>(rec.payload, rec.compressed);
          const entries = decodeIdentityEntries(decoded);
          if (entries.length === 0) return;
          const remaining = entries.filter(
            (entry) => !isCachedBlockStaleForTerms(entry.source, entry.translated, matchers)
          );
          const delta = entries.length - remaining.length;
          if (delta <= 0) return;
          removedCount += delta;
          if (remaining.length === 0) {
            await this.driver.deleteBundle(b.key);
          } else {
            const encoded = encodeIdentityEntries(remaining);
            const { bytes, rawBytes, compressed } = await compressJsonPayload(encoded, {
              disableCompression: this.disableCompression
            });
            await this.driver.putBundle({
              key: b.key,
              kind: b.kind,
              payload: bytes,
              compressed,
              byteSize: estimateBundleRecordBytes(b.key, bytes.byteLength),
              rawBytes,
              entryCount: remaining.length,
              updatedAt: now,
              lastUsedAt: rec.lastUsedAt,
              expiresAt: NO_EXPIRY_TIMESTAMP
            });
          }
        });
      }

      const contentMeta = await this.driver.listContentMetadata();
      const candidateKeys = contentMeta
        .map((m) => m.key)
        .filter((key) => matchesKeyScope(key));
      const keysToDelete: string[] = [];
      const CHUNK = 200;
      for (let i = 0; i < candidateKeys.length; i += CHUNK) {
        const chunkKeys = candidateKeys.slice(i, i + CHUNK);
        const records = await this.driver.getContentMany(chunkKeys);
        for (let j = 0; j < chunkKeys.length; j++) {
          const rec = records[j];
          if (
            rec &&
            typeof rec.source === "string" &&
            isCachedBlockStaleForTerms(rec.source, rec.translated ?? "", matchers)
          ) {
            keysToDelete.push(chunkKeys[j]!);
          }
        }
      }
      if (keysToDelete.length > 0) {
        await this.driver.deleteContentKeys(keysToDelete);
        removedCount += keysToDelete.length;
      }
    } catch (error) {
      if (params.throwOnError) {
        throw error;
      }
      // Non-fatal
    }
    return removedCount;
  }

  /**
   * Enforce a user-configured size cap.
   * When set to 0 MB, wipes persisted entries cleanly.
   * When usage fits within the cap, leaves all cached entries intact.
   * When usage exceeds the cap, evicts least-recently-used entries down to the low watermark.
   */
  async enforceLimit(maxSizeMb: number): Promise<PersistentCacheStats> {
    const maxBytes = this.resolveMaxBytes(maxSizeMb);
    if (maxBytes <= 0) {
      return this.clearAll(0);
    }

    await this.runEviction(maxBytes, this.nowFn());
    return this.getStats(maxSizeMb);
  }

  private async maybeMaintainQuota(
    meta: StoredMetaRecord,
    maxBytes: number,
    now: number
  ): Promise<void> {
    const highWatermark = Math.floor(maxBytes * EVICT_HIGH_WATERMARK);
    if (meta.totalBytes <= highWatermark) return;
    await this.runEviction(maxBytes, now);
  }

  private async runEviction(maxBytes: number, now: number): Promise<void> {
    if (this.evictionInFlight) {
      await this.evictionInFlight;
      return;
    }

    const work = (async () => {
      try {
        let meta = await this.driver.getMeta();
        const highWatermark = Math.floor(maxBytes * EVICT_HIGH_WATERMARK);
        const lowWatermark = Math.floor(maxBytes * EVICT_LOW_WATERMARK);

        // Capacity is sufficient: never proactively clean up cached records.
        if (meta.totalBytes <= highWatermark) return;

        for (let pass = 0; pass < 64 && meta.totalBytes > lowWatermark; pass++) {
          const bytesToFree = meta.totalBytes - lowWatermark;
          const evicted = await this.driver.evictLruBatch(bytesToFree, 400, now);
          meta = evicted.meta;
          if (evicted.deletedCount === 0) break;
        }
      } catch {
        // Never allow background maintenance errors to break translation
      }
    })();

    this.evictionInFlight = work;
    try {
      await work;
    } finally {
      if (this.evictionInFlight === work) {
        this.evictionInFlight = null;
      }
    }
  }
}

function mergeIdentityEntryList(
  existing: SerializedIdentityCacheEntry[],
  incoming: SerializedIdentityCacheEntry[],
  maxEntries: number,
  now: number
): SerializedIdentityCacheEntry[] {
  const byExactId = new Map<string, SerializedIdentityCacheEntry>();
  for (const item of existing) {
    if (item?.exactId && item.source && item.translated) {
      byExactId.set(item.exactId, item);
    }
  }
  for (const item of incoming) {
    if (item?.exactId && item.source && item.translated) {
      byExactId.set(item.exactId, {
        ...item,
        updatedAt: item.updatedAt || now
      });
    }
  }
  const merged = Array.from(byExactId.values());
  if (merged.length > maxEntries) {
    merged.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return merged.slice(0, maxEntries);
  }
  return merged;
}

export function formatCacheBytes(bytes: number): string {
  const n = Math.max(0, bytes);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

let sharedPersistentCache: PersistentTranslationCache | null = null;

export function getPersistentCache(): PersistentTranslationCache {
  if (!sharedPersistentCache) {
    sharedPersistentCache = new PersistentTranslationCache();
  }
  return sharedPersistentCache;
}
