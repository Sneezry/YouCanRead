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
import type {
  ContentCacheQueryItem,
  GlossaryEntry,
  PersistentCacheStats,
  SerializedIdentityCacheEntry,
  TextBlockRole,
  TranslationBrief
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

export const ROUTE_BUNDLE_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
export const ORIGIN_UI_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const CONTENT_INDEX_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
export const BRIEF_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const ORIGIN_GLOSSARY_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export const SLIDING_REFRESH_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const PERIODIC_CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

export const EVICT_HIGH_WATERMARK = 0.92;
export const EVICT_LOW_WATERMARK = 0.8;

export const MAX_ROUTE_BUNDLE_ENTRIES = 1200;
export const MAX_ORIGIN_UI_BUNDLE_ENTRIES = 600;
export const MAX_ORIGIN_GLOSSARY_TERMS = 100;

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

export interface PersistentCacheDriver {
  getBundle(key: string): Promise<StoredBundleRecord | null>;
  putBundle(record: StoredBundleRecord): Promise<StoredMetaRecord>;
  touchBundle(key: string, lastUsedAt: number, expiresAt: number): Promise<void>;
  deleteBundle(key: string): Promise<void>;

  getContentMany(keys: string[]): Promise<Array<StoredContentRecord | null>>;
  putContentMany(records: StoredContentRecord[]): Promise<StoredMetaRecord>;
  touchContentMany(
    updates: Array<{ key: string; lastUsedAt: number; expiresAt: number }>,
    hitDelta: number,
    savedCharsDelta: number
  ): Promise<void>;
  deleteContentKeys(keys: string[]): Promise<void>;

  recordHits(hitDelta: number, savedCharsDelta: number): Promise<void>;
  getMeta(): Promise<StoredMetaRecord>;
  markCleanupAt(timestamp: number): Promise<void>;

  sweepExpiredBatch(
    now: number,
    maxPerStore: number
  ): Promise<{ deletedCount: number; hasMore: boolean; meta: StoredMetaRecord }>;
  evictLruBatch(
    targetBytesToFree: number,
    maxPerStore: number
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
  source: string;
  role: TextBlockRole;
  hasSlots: boolean;
  slotCount: number;
}): string {
  const fp = computeContentFingerprint128(params);
  return `c::${params.origin}::${params.targetLanguage}::${params.modelId || "default"}::${CACHE_PROMPT_VERSION}::${fp}`;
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

  async touchBundle(key: string, lastUsedAt: number, expiresAt: number): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction(BUNDLES_STORE, "readwrite");
    const store = tx.objectStore(BUNDLES_STORE);
    const req = store.get(key);
    req.onsuccess = () => {
      const rec = req.result as StoredBundleRecord | undefined;
      if (!rec) return;
      rec.lastUsedAt = Math.max(rec.lastUsedAt, lastUsedAt);
      rec.expiresAt = Math.max(rec.expiresAt, expiresAt);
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
    updates: Array<{ key: string; lastUsedAt: number; expiresAt: number }>,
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
        rec.expiresAt = Math.max(rec.expiresAt, u.expiresAt);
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

  async sweepExpiredBatch(
    now: number,
    maxPerStore: number
  ): Promise<{ deletedCount: number; hasMore: boolean; meta: StoredMetaRecord }> {
    const db = await this.openDb();
    const tx = db.transaction([BUNDLES_STORE, CONTENT_STORE, META_STORE], "readwrite");
    const bundleStore = tx.objectStore(BUNDLES_STORE);
    const contentStore = tx.objectStore(CONTENT_STORE);
    const metaStore = tx.objectStore(META_STORE);

    let deletedBundles = 0;
    let deletedContent = 0;
    let hasMoreBundles = false;
    let hasMoreContent = false;
    let bytesFreed = 0;
    let rawBytesFreed = 0;
    const kindDeletes: Record<BundleKind, number> = {
      route: 0,
      "origin-ui": 0,
      brief: 0,
      glossary: 0
    };
    let finalMeta = createEmptyMeta(now);

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("sweepExpiredBatch failed"));
      tx.onabort = () => reject(tx.error ?? new Error("sweepExpiredBatch aborted"));

      let pending = 3;
      let metaRaw: StoredMetaRecord | undefined;

      const finish = () => {
        if (--pending > 0) return;
        const meta = normalizeMeta(metaRaw);
        meta.totalBytes = Math.max(0, meta.totalBytes - bytesFreed);
        meta.totalRawBytes = Math.max(0, meta.totalRawBytes - rawBytesFreed);
        meta.bundleCount = Math.max(0, meta.bundleCount - deletedBundles);
        meta.contentEntryCount = Math.max(0, meta.contentEntryCount - deletedContent);
        applyBundleKindDelta(meta, "route", -kindDeletes.route);
        applyBundleKindDelta(meta, "origin-ui", -kindDeletes["origin-ui"]);
        applyBundleKindDelta(meta, "brief", -kindDeletes.brief);
        applyBundleKindDelta(meta, "glossary", -kindDeletes.glossary);
        meta.lastCleanupAt = now;
        if (deletedBundles > 0 || deletedContent > 0) {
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

      const range = IDBKeyRange.upperBound(now);

      const bundleCursorReq = bundleStore.index("by_expiresAt").openCursor(range);
      bundleCursorReq.onsuccess = () => {
        const cursor = bundleCursorReq.result;
        if (!cursor) {
          finish();
          return;
        }
        if (deletedBundles >= maxPerStore) {
          hasMoreBundles = true;
          finish();
          return;
        }
        const rec = cursor.value as StoredBundleRecord;
        deletedBundles += 1;
        bytesFreed += rec.byteSize;
        rawBytesFreed += rec.rawBytes;
        kindDeletes[rec.kind] = (kindDeletes[rec.kind] ?? 0) + 1;
        cursor.delete();
        cursor.continue();
      };

      const contentCursorReq = contentStore.index("by_expiresAt").openCursor(range);
      contentCursorReq.onsuccess = () => {
        const cursor = contentCursorReq.result;
        if (!cursor) {
          finish();
          return;
        }
        if (deletedContent >= maxPerStore) {
          hasMoreContent = true;
          finish();
          return;
        }
        const rec = cursor.value as StoredContentRecord;
        deletedContent += 1;
        bytesFreed += rec.byteSize;
        rawBytesFreed += rec.byteSize;
        cursor.delete();
        cursor.continue();
      };
    });

    return {
      deletedCount: deletedBundles + deletedContent,
      hasMore: hasMoreBundles || hasMoreContent,
      meta: finalMeta
    };
  }

  async evictLruBatch(
    targetBytesToFree: number,
    maxPerStore: number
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
          meta.updatedAt = Date.now();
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

  async touchBundle(key: string, lastUsedAt: number, expiresAt: number): Promise<void> {
    const rec = this.bundles.get(key);
    if (!rec) return;
    rec.lastUsedAt = Math.max(rec.lastUsedAt, lastUsedAt);
    rec.expiresAt = Math.max(rec.expiresAt, expiresAt);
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
    updates: Array<{ key: string; lastUsedAt: number; expiresAt: number }>,
    hitDelta: number,
    savedCharsDelta: number
  ): Promise<void> {
    for (const u of updates) {
      const rec = this.content.get(u.key);
      if (!rec) continue;
      rec.lastUsedAt = Math.max(rec.lastUsedAt, u.lastUsedAt);
      rec.expiresAt = Math.max(rec.expiresAt, u.expiresAt);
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

  async sweepExpiredBatch(
    now: number,
    maxPerStore: number
  ): Promise<{ deletedCount: number; hasMore: boolean; meta: StoredMetaRecord }> {
    let deletedCount = 0;
    let hasMore = false;

    const expiredBundles = Array.from(this.bundles.values())
      .filter((r) => r.expiresAt <= now)
      .sort((a, b) => a.expiresAt - b.expiresAt);
    if (expiredBundles.length > maxPerStore) hasMore = true;
    for (const rec of expiredBundles.slice(0, maxPerStore)) {
      this.bundles.delete(rec.key);
      this.meta.totalBytes = Math.max(0, this.meta.totalBytes - rec.byteSize);
      this.meta.totalRawBytes = Math.max(0, this.meta.totalRawBytes - rec.rawBytes);
      this.meta.bundleCount = Math.max(0, this.meta.bundleCount - 1);
      applyBundleKindDelta(this.meta, rec.kind, -1);
      deletedCount += 1;
    }

    const expiredContent = Array.from(this.content.values())
      .filter((r) => r.expiresAt <= now)
      .sort((a, b) => a.expiresAt - b.expiresAt);
    if (expiredContent.length > maxPerStore) hasMore = true;
    for (const rec of expiredContent.slice(0, maxPerStore)) {
      this.content.delete(rec.key);
      this.meta.totalBytes = Math.max(0, this.meta.totalBytes - rec.byteSize);
      this.meta.totalRawBytes = Math.max(0, this.meta.totalRawBytes - rec.byteSize);
      this.meta.contentEntryCount = Math.max(0, this.meta.contentEntryCount - 1);
      deletedCount += 1;
    }

    this.meta.lastCleanupAt = now;
    if (deletedCount > 0) this.meta.updatedAt = now;
    return { deletedCount, hasMore, meta: { ...this.meta } };
  }

  async evictLruBatch(
    targetBytesToFree: number,
    maxPerStore: number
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

    if (deletedCount > 0) this.meta.updatedAt = Date.now();
    return { deletedCount, freedBytes, meta: { ...this.meta } };
  }

  async clearAll(): Promise<StoredMetaRecord> {
    this.bundles.clear();
    this.content.clear();
    this.meta = createEmptyMeta(Date.now());
    return { ...this.meta };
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

  // ---- Generic Bundle Read Helper ----

  private async readBundlePayload<T>(
    key: string,
    ttlMs: number,
    maxSizeMb: number
  ): Promise<T | null> {
    if (this.resolveMaxBytes(maxSizeMb) <= 0) return null;

    try {
      const rec = await this.driver.getBundle(key);
      if (!rec) return null;

      const now = this.nowFn();
      if (rec.expiresAt <= now) {
        void this.driver.deleteBundle(key).catch(() => {});
        return null;
      }

      const decoded = await decompressJsonPayload<T>(rec.payload, rec.compressed);
      if (decoded === null) {
        void this.driver.deleteBundle(key).catch(() => {});
        return null;
      }

      // Throttled sliding TTL refresh: pure readonly read on hot revisits
      if (now - rec.lastUsedAt >= SLIDING_REFRESH_MIN_INTERVAL_MS) {
        void this.driver.touchBundle(key, now, now + ttlMs).catch(() => {});
      }

      return decoded;
    } catch {
      return null;
    }
  }

  // ---- L1: Route Identity Bundle ----

  async getRouteEntries(
    routeScopeKey: string,
    maxSizeMb: number
  ): Promise<SerializedIdentityCacheEntry[]> {
    const raw = await this.readBundlePayload<unknown>(
      this.makeRouteKey(routeScopeKey),
      ROUTE_BUNDLE_TTL_MS,
      maxSizeMb
    );
    return decodeIdentityEntries(raw);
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
        if (existingRec && existingRec.expiresAt > now) {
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
          expiresAt: now + ROUTE_BUNDLE_TTL_MS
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
      ORIGIN_UI_TTL_MS,
      maxSizeMb
    );
    return decodeIdentityEntries(raw);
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
        if (existingRec && existingRec.expiresAt > now) {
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
          expiresAt: now + ORIGIN_UI_TTL_MS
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
    items: ContentCacheQueryItem[];
    maxSizeMb: number;
  }): Promise<Record<string, string>> {
    if (this.resolveMaxBytes(params.maxSizeMb) <= 0 || params.items.length === 0) {
      return {};
    }

    const candidates: Array<{ item: ContentCacheQueryItem; canonical: string; key: string }> = [];
    for (const item of params.items) {
      if (!isEligibleForContentIndex(item)) continue;
      const canonical = normalizeContentSource(item.source);
      const key = buildContentIndexKey({
        origin: params.origin,
        targetLanguage: params.targetLanguage,
        modelId: params.modelId,
        source: canonical,
        role: item.role,
        hasSlots: item.hasSlots,
        slotCount: item.slotCount
      });
      candidates.push({ item, canonical, key });
    }

    if (candidates.length === 0) return {};

    try {
      const records = await this.driver.getContentMany(candidates.map((c) => c.key));
      const now = this.nowFn();
      const hits: Record<string, string> = {};
      const expiredKeys: string[] = [];
      const toTouch: Array<{ key: string; lastUsedAt: number; expiresAt: number }> = [];
      let hitCount = 0;
      let savedChars = 0;

      for (let i = 0; i < candidates.length; i++) {
        const rec = records[i];
        if (!rec) continue;
        const { item, canonical, key } = candidates[i]!;

        if (rec.expiresAt <= now) {
          expiredKeys.push(key);
          continue;
        }

        // Exact source & slot-shape verification eliminates hash collision risk completely
        if (
          rec.source !== canonical ||
          rec.role !== item.role ||
          rec.hasSlots !== item.hasSlots ||
          rec.slotCount !== item.slotCount
        ) {
          continue;
        }

        hits[item.id] = rec.translated;
        hitCount += 1;
        savedChars += canonical.length + rec.translated.length;
        if (now - rec.lastUsedAt >= SLIDING_REFRESH_MIN_INTERVAL_MS) {
          toTouch.push({ key, lastUsedAt: now, expiresAt: now + CONTENT_INDEX_TTL_MS });
        }
      }

      if (expiredKeys.length > 0) {
        void this.driver.deleteContentKeys(expiredKeys).catch(() => {});
      }
      if (toTouch.length > 0 || hitCount > 0) {
        void this.driver.touchContentMany(toTouch, hitCount, savedChars).catch(() => {});
      }

      return hits;
    } catch {
      return {};
    }
  }

  async indexContentFromIdentityEntries(params: {
    origin: string;
    targetLanguage: string;
    modelId: string;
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
        expiresAt: now + CONTENT_INDEX_TTL_MS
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
    return this.readBundlePayload<TranslationBrief>(
      this.makeBriefKey(briefScopeKey),
      BRIEF_TTL_MS,
      maxSizeMb
    );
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
          expiresAt: now + BRIEF_TTL_MS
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
      ORIGIN_GLOSSARY_TTL_MS,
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
        if (existingRec && existingRec.expiresAt > now) {
          const decoded = await decompressJsonPayload<GlossaryEntry[]>(
            existingRec.payload,
            existingRec.compressed
          );
          if (Array.isArray(decoded)) existing = decoded;
        }

        const mergedByKey = new Map<string, GlossaryEntry>();
        for (const item of existing) {
          if (item.source && item.target) {
            mergedByKey.set(item.source.toLowerCase(), item);
          }
        }
        for (const item of incoming) {
          if (item.source && item.target) {
            mergedByKey.set(item.source.toLowerCase(), item);
          }
        }
        const mergedList = Array.from(mergedByKey.values()).slice(-MAX_ORIGIN_GLOSSARY_TERMS);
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
          expiresAt: now + ORIGIN_GLOSSARY_TTL_MS
        });
        await this.maybeMaintainQuota(meta, maxBytes, now);
      } catch {
        // Non-fatal
      }
    });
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
      await this.driver.clearAll();
    } catch {
      // Non-fatal
    }
    return this.getStats(maxSizeMb);
  }

  /**
   * Immediately enforce a new user-configured size cap.
   * When set to 0 MB, wipes persisted entries cleanly.
   * When lowered below current usage, sweeps expired records first, then evicts LRU down to 80% of the cap.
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
    const needsQuotaSweep = meta.totalBytes > highWatermark;
    const needsPeriodicCleanup = now - meta.lastCleanupAt >= PERIODIC_CLEANUP_INTERVAL_MS;

    if (!needsQuotaSweep && !needsPeriodicCleanup) return;
    await this.runEviction(maxBytes, now);
  }

  private async runEviction(maxBytes: number, now: number): Promise<void> {
    if (this.evictionInFlight) {
      await this.evictionInFlight;
      return;
    }

    const work = (async () => {
      try {
        // Phase 1: Bounded expired-record sweep via by_expiresAt index
        let meta = await this.driver.getMeta();
        for (let pass = 0; pass < 16; pass++) {
          const swept = await this.driver.sweepExpiredBatch(now, 400);
          meta = swept.meta;
          if (!swept.hasMore) break;
        }

        // Phase 2: Dual-watermark LRU eviction across bundles + content_index
        const highWatermark = Math.floor(maxBytes * EVICT_HIGH_WATERMARK);
        const lowWatermark = Math.floor(maxBytes * EVICT_LOW_WATERMARK);

        if (meta.totalBytes <= highWatermark) return;

        for (let pass = 0; pass < 32 && meta.totalBytes > lowWatermark; pass++) {
          const bytesToFree = meta.totalBytes - lowWatermark;
          const evicted = await this.driver.evictLruBatch(bytesToFree, 200);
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
