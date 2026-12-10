import { isMeaningfulDomainSlug, normalizeDomainSlug, type DomainHintResult } from "../background/domainProviders.js";
import { isVerifiedGlossaryEntry, scoreGlossaryAuthority } from "./persistentCache.js";
import {
  compileTermMatcher,
  stripInlineSlotTags,
  type CompiledTermMatcher
} from "./termMatch.js";
import type {
  GlossaryBroadCategory,
  GlossaryContext,
  GlossaryContextSummary,
  GlossaryEntry,
  GlossaryOriginLayer,
  GlossaryOverview,
  GlossaryPackRecord,
  GlossaryPatchDocument,
  GlossarySnapshot,
  GlossarySortBy,
  GlossarySortDir,
  GlossarySourceType,
  GlossaryTermsPage,
  GlossaryTermsQuery,
  PageDigest,
  StoredGlossaryEntry,
  TranslationBrief,
  UpsertGlossaryTermInput
} from "./types.js";

export const GLOSSARY_DB_NAME = "youcanread_glossary_v1";
export const GLOSSARY_DB_VERSION = 1;
export const TAB_GLOSSARY_STORAGE_KEY = "youcanread_tab_glossary_v1";

const CONTEXTS_STORE = "contexts";
const ENTRIES_STORE = "entries";
const PACKS_STORE = "packs";
const META_STORE = "meta";

const LEGACY_MIGRATION_META_KEY = "legacy_dgloss_migrated_v1";
const CACHE_RECONCILE_META_KEY = "glossary_cache_reconciled_v2";

const ORIGIN_LAYER_RANK: Record<GlossaryOriginLayer, number> = {
  auto: 1,
  pack: 2,
  user: 3
};

const SMALL_TITLE_WORDS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "by",
  "for",
  "in",
  "of",
  "on",
  "or",
  "the",
  "to",
  "vs"
]);

export function normalizeGlossaryTermKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, "")
    .trim();
}

/**
 * Produces a stable, Unicode-friendly context identifier.
 * ASCII names match `normalizeDomainSlug` (e.g. "World of Warcraft" -> "world_of_warcraft"),
 * while non-Latin names (e.g. "魔兽世界") remain readable and collision-free.
 */
export function normalizeGlossaryContextId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const asciiSlug = normalizeDomainSlug(trimmed);
  // If the string is predominantly ASCII letters/numbers, match normalizeDomainSlug directly
  // so legacy domain slugs and provider hints align 1:1.
  if (asciiSlug && /^[\x00-\x7F]+$/.test(trimmed)) {
    return asciiSlug;
  }

  return trimmed
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
}

export function makeGlossaryEntryId(
  targetLanguage: string,
  contextId: string,
  normSource: string
): string {
  return `${targetLanguage.trim()}::${contextId}::${normSource}`;
}

export function humanizeContextSlug(slug: string): string {
  const trimmed = slug.trim();
  if (!trimmed) return "";
  if (!trimmed.includes("_") && !trimmed.includes("-")) {
    return /^[a-z]/.test(trimmed) ? trimmed[0]!.toUpperCase() + trimmed.slice(1) : trimmed;
  }
  const parts = trimmed.split(/[_-]+/).filter(Boolean);
  return parts
    .map((word, idx) => {
      const lower = word.toLowerCase();
      if (idx > 0 && SMALL_TITLE_WORDS.has(lower)) {
        return lower;
      }
      return /^[a-z]/.test(lower) ? lower[0]!.toUpperCase() + lower.slice(1) : word;
    })
    .join(" ");
}

export function inferBroadCategoryFromProvider(
  providerId?: string
): GlossaryBroadCategory | undefined {
  switch (providerId) {
    case "gaming":
      return "games";
    case "developer":
      return "software";
    default:
      return undefined;
  }
}

function dedupeAliases(items: Array<string | undefined | null>, excludeDisplayName?: string): string[] {
  const seen = new Set<string>();
  const excludeNorm = excludeDisplayName ? excludeDisplayName.trim().toLowerCase() : "";
  const out: string[] = [];
  for (const raw of items) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (excludeNorm && lower === excludeNorm) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(trimmed);
    if (out.length >= 24) break;
  }
  return out;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsSignalPhrase(signalText: string, signalLower: string, phrase: string): boolean {
  const trimmed = phrase.trim();
  if (!trimmed) return false;

  const hasNonAscii = /[^\x00-\x7F]/.test(trimmed);
  if (hasNonAscii) {
    return trimmed.length >= 2 && signalLower.includes(trimmed.toLowerCase());
  }

  const normalizedWords = trimmed
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (normalizedWords.length < 3) return false;

  const words = normalizedWords.split(" ").filter(Boolean);
  const pattern = words.map(escapeRegExp).join("[\\s_-]+");
  try {
    return new RegExp(`(?<![a-z0-9])${pattern}(?![a-z0-9])`, "i").test(signalText);
  } catch {
    return signalLower.includes(normalizedWords);
  }
}

export function toGlossaryEntry(
  stored: StoredGlossaryEntry,
  contextDisplayName?: string
): GlossaryEntry {
  const entry: GlossaryEntry = {
    source: stored.source,
    target: stored.target,
    verified: stored.verified,
    sourceType: stored.originLayer === "user" ? "user" : stored.sourceType
  };
  if (stored.note) entry.note = stored.note;
  if (stored.canonicalName) entry.canonicalName = stored.canonicalName;
  if (stored.entityType) entry.entityType = stored.entityType;
  if (contextDisplayName) entry.domain = contextDisplayName;
  if (stored.confidence) entry.confidence = stored.confidence;
  if (stored.sourceUrl) entry.sourceUrl = stored.sourceUrl;
  if (stored.learnedFromDomain) entry.learnedFromDomain = stored.learnedFromDomain;
  return entry;
}

interface StoredGlossaryMeta {
  key: string;
  value: unknown;
  updatedAt: number;
}

export interface GlossaryContextAggregation {
  termCount: number;
  userTermCount: number;
  autoTermCount: number;
  packTermCount: number;
  languages: string[];
  lastUpdatedAt: number;
}

export interface GlossaryEntryStatsAggregation {
  totalTerms: number;
  userTerms: number;
  autoTerms: number;
  packTerms: number;
  languages: string[];
  byContext: Map<string, GlossaryContextAggregation>;
}

export interface GlossaryStoreDriver {
  getContext(id: string): Promise<GlossaryContext | null>;
  listContexts(): Promise<GlossaryContext[]>;
  putContext(context: GlossaryContext): Promise<void>;
  deleteContext(id: string): Promise<void>;

  getEntry(id: string): Promise<StoredGlossaryEntry | null>;
  listEntries(filter?: { targetLanguage?: string; contextId?: string }): Promise<StoredGlossaryEntry[]>;
  listEntriesByUpdatedCursor(options: {
    direction: "prev" | "next";
    offset: number;
    limit: number;
  }): Promise<StoredGlossaryEntry[]>;
  aggregateEntryStats(): Promise<GlossaryEntryStatsAggregation>;
  putEntry(entry: StoredGlossaryEntry): Promise<void>;
  putEntriesMany(entries: StoredGlossaryEntry[]): Promise<void>;
  deleteEntriesMany(ids: string[]): Promise<void>;

  listPacks(): Promise<GlossaryPackRecord[]>;
  putPack(pack: GlossaryPackRecord): Promise<void>;
  deletePack(id: string): Promise<void>;

  getMeta(key: string): Promise<StoredGlossaryMeta | null>;
  putMeta(meta: StoredGlossaryMeta): Promise<void>;
}

function cloneRecord<T>(value: T): T {
  if (typeof structuredClone === "function") {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

export class MemoryGlossaryDriver implements GlossaryStoreDriver {
  private contexts = new Map<string, GlossaryContext>();
  private entries = new Map<string, StoredGlossaryEntry>();
  private packs = new Map<string, GlossaryPackRecord>();
  private meta = new Map<string, StoredGlossaryMeta>();

  async getContext(id: string): Promise<GlossaryContext | null> {
    const rec = this.contexts.get(id);
    return rec ? cloneRecord(rec) : null;
  }

  async listContexts(): Promise<GlossaryContext[]> {
    return Array.from(this.contexts.values()).map(cloneRecord);
  }

  async putContext(context: GlossaryContext): Promise<void> {
    this.contexts.set(context.id, cloneRecord(context));
  }

  async deleteContext(id: string): Promise<void> {
    this.contexts.delete(id);
  }

  async getEntry(id: string): Promise<StoredGlossaryEntry | null> {
    const rec = this.entries.get(id);
    return rec ? cloneRecord(rec) : null;
  }

  async listEntries(filter?: {
    targetLanguage?: string;
    contextId?: string;
  }): Promise<StoredGlossaryEntry[]> {
    const out: StoredGlossaryEntry[] = [];
    for (const rec of this.entries.values()) {
      if (filter?.targetLanguage && rec.targetLanguage !== filter.targetLanguage) continue;
      if (filter?.contextId && rec.contextId !== filter.contextId) continue;
      out.push(cloneRecord(rec));
    }
    return out;
  }

  async listEntriesByUpdatedCursor(options: {
    direction: "prev" | "next";
    offset: number;
    limit: number;
  }): Promise<StoredGlossaryEntry[]> {
    if (options.limit <= 0) return [];
    const active: StoredGlossaryEntry[] = [];
    for (const rec of this.entries.values()) {
      if (!rec.deleted) active.push(rec);
    }
    const dirMul = options.direction === "next" ? 1 : -1;
    active.sort((a, b) => {
      const diff = (a.updatedAt - b.updatedAt) * dirMul;
      if (diff !== 0) return diff;
      return a.id.localeCompare(b.id) * dirMul;
    });
    return active.slice(options.offset, options.offset + options.limit).map(cloneRecord);
  }

  async aggregateEntryStats(): Promise<GlossaryEntryStatsAggregation> {
    const byContextRaw = new Map<
      string,
      {
        termCount: number;
        userTermCount: number;
        autoTermCount: number;
        packTermCount: number;
        languages: Set<string>;
        lastUpdatedAt: number;
      }
    >();
    const languages = new Set<string>();
    let totalTerms = 0;
    let userTerms = 0;
    let autoTerms = 0;
    let packTerms = 0;

    for (const entry of this.entries.values()) {
      if (entry.deleted) continue;
      totalTerms += 1;
      languages.add(entry.targetLanguage);
      if (entry.originLayer === "user") userTerms += 1;
      else if (entry.originLayer === "pack") packTerms += 1;
      else autoTerms += 1;

      let stat = byContextRaw.get(entry.contextId);
      if (!stat) {
        stat = {
          termCount: 0,
          userTermCount: 0,
          autoTermCount: 0,
          packTermCount: 0,
          languages: new Set<string>(),
          lastUpdatedAt: 0
        };
        byContextRaw.set(entry.contextId, stat);
      }
      stat.termCount += 1;
      if (entry.originLayer === "user") stat.userTermCount += 1;
      else if (entry.originLayer === "pack") stat.packTermCount += 1;
      else stat.autoTermCount += 1;
      stat.languages.add(entry.targetLanguage);
      if (entry.updatedAt > stat.lastUpdatedAt) {
        stat.lastUpdatedAt = entry.updatedAt;
      }
    }

    const byContext = new Map<string, GlossaryContextAggregation>();
    for (const [contextId, stat] of byContextRaw.entries()) {
      byContext.set(contextId, {
        termCount: stat.termCount,
        userTermCount: stat.userTermCount,
        autoTermCount: stat.autoTermCount,
        packTermCount: stat.packTermCount,
        languages: Array.from(stat.languages).sort(),
        lastUpdatedAt: stat.lastUpdatedAt
      });
    }

    return {
      totalTerms,
      userTerms,
      autoTerms,
      packTerms,
      languages: Array.from(languages).sort(),
      byContext
    };
  }

  async putEntry(entry: StoredGlossaryEntry): Promise<void> {
    this.entries.set(entry.id, cloneRecord(entry));
  }

  async putEntriesMany(entries: StoredGlossaryEntry[]): Promise<void> {
    for (const entry of entries) {
      this.entries.set(entry.id, cloneRecord(entry));
    }
  }

  async deleteEntriesMany(ids: string[]): Promise<void> {
    for (const id of ids) {
      this.entries.delete(id);
    }
  }

  async listPacks(): Promise<GlossaryPackRecord[]> {
    return Array.from(this.packs.values()).map(cloneRecord);
  }

  async putPack(pack: GlossaryPackRecord): Promise<void> {
    this.packs.set(pack.id, cloneRecord(pack));
  }

  async deletePack(id: string): Promise<void> {
    this.packs.delete(id);
  }

  async getMeta(key: string): Promise<StoredGlossaryMeta | null> {
    const rec = this.meta.get(key);
    return rec ? cloneRecord(rec) : null;
  }

  async putMeta(meta: StoredGlossaryMeta): Promise<void> {
    this.meta.set(meta.key, cloneRecord(meta));
  }
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export class IndexedDbGlossaryDriver implements GlossaryStoreDriver {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB is unavailable"));
        return;
      }
      const req = indexedDB.open(GLOSSARY_DB_NAME, GLOSSARY_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(CONTEXTS_STORE)) {
          db.createObjectStore(CONTEXTS_STORE, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(ENTRIES_STORE)) {
          const store = db.createObjectStore(ENTRIES_STORE, { keyPath: "id" });
          store.createIndex("by_lang", "targetLanguage", { unique: false });
          store.createIndex("by_context", "contextId", { unique: false });
          store.createIndex("by_lang_context", ["targetLanguage", "contextId"], { unique: false });
          store.createIndex("by_lang_source", ["targetLanguage", "normSource"], { unique: false });
          store.createIndex("by_pack", "packId", { unique: false });
          store.createIndex("by_updated", "updatedAt", { unique: false });
        }
        if (!db.objectStoreNames.contains(PACKS_STORE)) {
          db.createObjectStore(PACKS_STORE, { keyPath: "id" });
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
        resolve(db);
      };
      req.onerror = () => {
        this.dbPromise = null;
        reject(req.error ?? new Error("Failed to open glossary IndexedDB"));
      };
    });
    return this.dbPromise;
  }

  async getContext(id: string): Promise<GlossaryContext | null> {
    const db = await this.openDb();
    const tx = db.transaction(CONTEXTS_STORE, "readonly");
    const rec = await idbRequest(tx.objectStore(CONTEXTS_STORE).get(id));
    return (rec as GlossaryContext | undefined) ?? null;
  }

  async listContexts(): Promise<GlossaryContext[]> {
    const db = await this.openDb();
    const tx = db.transaction(CONTEXTS_STORE, "readonly");
    const recs = await idbRequest(tx.objectStore(CONTEXTS_STORE).getAll());
    return (recs as GlossaryContext[]) ?? [];
  }

  async putContext(context: GlossaryContext): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction(CONTEXTS_STORE, "readwrite");
    tx.objectStore(CONTEXTS_STORE).put(context);
    await idbTransactionDone(tx);
  }

  async deleteContext(id: string): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction(CONTEXTS_STORE, "readwrite");
    tx.objectStore(CONTEXTS_STORE).delete(id);
    await idbTransactionDone(tx);
  }

  async getEntry(id: string): Promise<StoredGlossaryEntry | null> {
    const db = await this.openDb();
    const tx = db.transaction(ENTRIES_STORE, "readonly");
    const rec = await idbRequest(tx.objectStore(ENTRIES_STORE).get(id));
    return (rec as StoredGlossaryEntry | undefined) ?? null;
  }

  async listEntries(filter?: {
    targetLanguage?: string;
    contextId?: string;
  }): Promise<StoredGlossaryEntry[]> {
    const db = await this.openDb();
    const tx = db.transaction(ENTRIES_STORE, "readonly");
    const store = tx.objectStore(ENTRIES_STORE);
    let recs: unknown[];

    if (filter?.targetLanguage && filter?.contextId) {
      const range = IDBKeyRange.only([filter.targetLanguage, filter.contextId]);
      recs = await idbRequest(store.index("by_lang_context").getAll(range));
    } else if (filter?.targetLanguage) {
      const range = IDBKeyRange.only(filter.targetLanguage);
      recs = await idbRequest(store.index("by_lang").getAll(range));
    } else if (filter?.contextId) {
      const range = IDBKeyRange.only(filter.contextId);
      recs = await idbRequest(store.index("by_context").getAll(range));
    } else {
      recs = await idbRequest(store.getAll());
    }

    return (recs as StoredGlossaryEntry[]) ?? [];
  }

  async listEntriesByUpdatedCursor(options: {
    direction: "prev" | "next";
    offset: number;
    limit: number;
  }): Promise<StoredGlossaryEntry[]> {
    if (options.limit <= 0) return [];
    const db = await this.openDb();
    return new Promise<StoredGlossaryEntry[]>((resolve, reject) => {
      const tx = db.transaction(ENTRIES_STORE, "readonly");
      const index = tx.objectStore(ENTRIES_STORE).index("by_updated");
      const req = index.openCursor(null, options.direction);
      const out: StoredGlossaryEntry[] = [];
      let skipped = 0;

      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve(out);
          return;
        }
        const value = cursor.value as StoredGlossaryEntry | undefined;
        if (value && !value.deleted) {
          if (skipped < options.offset) {
            skipped += 1;
          } else {
            out.push(value);
            if (out.length >= options.limit) {
              resolve(out);
              return;
            }
          }
        }
        cursor.continue();
      };
      req.onerror = () => reject(req.error ?? new Error("IndexedDB cursor query failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB cursor transaction aborted"));
    });
  }

  async aggregateEntryStats(): Promise<GlossaryEntryStatsAggregation> {
    const db = await this.openDb();
    return new Promise<GlossaryEntryStatsAggregation>((resolve, reject) => {
      const tx = db.transaction(ENTRIES_STORE, "readonly");
      const req = tx.objectStore(ENTRIES_STORE).openCursor();
      const byContextRaw = new Map<
        string,
        {
          termCount: number;
          userTermCount: number;
          autoTermCount: number;
          packTermCount: number;
          languages: Set<string>;
          lastUpdatedAt: number;
        }
      >();
      const languages = new Set<string>();
      let totalTerms = 0;
      let userTerms = 0;
      let autoTerms = 0;
      let packTerms = 0;

      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          const byContext = new Map<string, GlossaryContextAggregation>();
          for (const [contextId, stat] of byContextRaw.entries()) {
            byContext.set(contextId, {
              termCount: stat.termCount,
              userTermCount: stat.userTermCount,
              autoTermCount: stat.autoTermCount,
              packTermCount: stat.packTermCount,
              languages: Array.from(stat.languages).sort(),
              lastUpdatedAt: stat.lastUpdatedAt
            });
          }
          resolve({
            totalTerms,
            userTerms,
            autoTerms,
            packTerms,
            languages: Array.from(languages).sort(),
            byContext
          });
          return;
        }

        const entry = cursor.value as StoredGlossaryEntry | undefined;
        if (entry && !entry.deleted) {
          totalTerms += 1;
          languages.add(entry.targetLanguage);
          if (entry.originLayer === "user") userTerms += 1;
          else if (entry.originLayer === "pack") packTerms += 1;
          else autoTerms += 1;

          let stat = byContextRaw.get(entry.contextId);
          if (!stat) {
            stat = {
              termCount: 0,
              userTermCount: 0,
              autoTermCount: 0,
              packTermCount: 0,
              languages: new Set<string>(),
              lastUpdatedAt: 0
            };
            byContextRaw.set(entry.contextId, stat);
          }
          stat.termCount += 1;
          if (entry.originLayer === "user") stat.userTermCount += 1;
          else if (entry.originLayer === "pack") stat.packTermCount += 1;
          else stat.autoTermCount += 1;
          stat.languages.add(entry.targetLanguage);
          if (entry.updatedAt > stat.lastUpdatedAt) {
            stat.lastUpdatedAt = entry.updatedAt;
          }
        }
        cursor.continue();
      };
      req.onerror = () => reject(req.error ?? new Error("IndexedDB overview cursor failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB overview transaction aborted"));
    });
  }

  async putEntry(entry: StoredGlossaryEntry): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction(ENTRIES_STORE, "readwrite");
    tx.objectStore(ENTRIES_STORE).put(entry);
    await idbTransactionDone(tx);
  }

  async putEntriesMany(entries: StoredGlossaryEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const db = await this.openDb();
    const tx = db.transaction(ENTRIES_STORE, "readwrite");
    const store = tx.objectStore(ENTRIES_STORE);
    for (const entry of entries) {
      store.put(entry);
    }
    await idbTransactionDone(tx);
  }

  async deleteEntriesMany(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const db = await this.openDb();
    const tx = db.transaction(ENTRIES_STORE, "readwrite");
    const store = tx.objectStore(ENTRIES_STORE);
    for (const id of ids) {
      store.delete(id);
    }
    await idbTransactionDone(tx);
  }

  async listPacks(): Promise<GlossaryPackRecord[]> {
    const db = await this.openDb();
    const tx = db.transaction(PACKS_STORE, "readonly");
    const recs = await idbRequest(tx.objectStore(PACKS_STORE).getAll());
    return (recs as GlossaryPackRecord[]) ?? [];
  }

  async putPack(pack: GlossaryPackRecord): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction(PACKS_STORE, "readwrite");
    tx.objectStore(PACKS_STORE).put(pack);
    await idbTransactionDone(tx);
  }

  async deletePack(id: string): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction(PACKS_STORE, "readwrite");
    tx.objectStore(PACKS_STORE).delete(id);
    await idbTransactionDone(tx);
  }

  async getMeta(key: string): Promise<StoredGlossaryMeta | null> {
    const db = await this.openDb();
    const tx = db.transaction(META_STORE, "readonly");
    const rec = await idbRequest(tx.objectStore(META_STORE).get(key));
    return (rec as StoredGlossaryMeta | undefined) ?? null;
  }

  async putMeta(meta: StoredGlossaryMeta): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction(META_STORE, "readwrite");
    tx.objectStore(META_STORE).put(meta);
    await idbTransactionDone(tx);
  }
}

export interface GlossaryStoreOptions {
  driver?: GlossaryStoreDriver;
  now?: () => number;
}

export class GlossaryStore {
  private readonly driver: GlossaryStoreDriver;
  private readonly nowFn: () => number;
  private overviewCache: GlossaryOverview | null = null;

  constructor(options: GlossaryStoreOptions = {}) {
    this.driver =
      options.driver ??
      (typeof indexedDB !== "undefined" ? new IndexedDbGlossaryDriver() : new MemoryGlossaryDriver());
    this.nowFn = options.now ?? (() => Date.now());
  }

  private invalidateOverviewCache(): void {
    this.overviewCache = null;
  }

  // ---- Context Management ----

  async getContext(contextId: string): Promise<GlossaryContext | null> {
    const id = contextId.trim();
    if (!id) return null;
    return this.driver.getContext(id);
  }

  async listContexts(): Promise<GlossaryContext[]> {
    return this.driver.listContexts();
  }

  /**
   * Resolves an existing context by ID, displayName, canonicalName, or alias;
   * otherwise creates a new context with a stable normalized ID.
   */
  async ensureContext(params: {
    contextId?: string;
    displayName?: string;
    canonicalName?: string;
    aliases?: string[];
    broadCategory?: GlossaryBroadCategory;
    wikidataId?: string;
  }): Promise<GlossaryContext> {
    const now = this.nowFn();
    const requestedId = params.contextId?.trim() || "";
    const rawDisplayName = params.displayName?.trim() || "";
    const rawCanonical = params.canonicalName?.trim() || "";

    if (requestedId) {
      const existingById = await this.driver.getContext(requestedId);
      if (existingById) {
        const mergedAliases = dedupeAliases(
          [...existingById.aliases, ...(params.aliases ?? []), rawCanonical],
          existingById.displayName
        );
        const changed =
          mergedAliases.length !== existingById.aliases.length ||
          (!existingById.canonicalName && Boolean(rawCanonical)) ||
          (!existingById.broadCategory && Boolean(params.broadCategory)) ||
          (!existingById.wikidataId && Boolean(params.wikidataId));
        if (changed) {
          const updated: GlossaryContext = {
            ...existingById,
            canonicalName: existingById.canonicalName || rawCanonical || undefined,
            aliases: mergedAliases,
            broadCategory: existingById.broadCategory ?? params.broadCategory,
            wikidataId: existingById.wikidataId ?? params.wikidataId,
            updatedAt: now
          };
          await this.driver.putContext(updated);
          this.invalidateOverviewCache();
          return updated;
        }
        return existingById;
      }
    }

    const candidateNames = [rawDisplayName, rawCanonical, ...(params.aliases ?? [])]
      .map((s) => s.trim())
      .filter(Boolean);
    const candidateIds = new Set<string>(
      [requestedId, ...candidateNames.map((n) => normalizeGlossaryContextId(n))].filter(Boolean)
    );
    const candidateLowers = new Set<string>(candidateNames.map((n) => n.toLowerCase()));

    const allContexts = await this.driver.listContexts();
    for (const ctx of allContexts) {
      const matches =
        candidateIds.has(ctx.id) ||
        candidateLowers.has(ctx.displayName.toLowerCase()) ||
        (ctx.canonicalName && candidateLowers.has(ctx.canonicalName.toLowerCase())) ||
        (params.wikidataId && ctx.wikidataId && ctx.wikidataId === params.wikidataId) ||
        ctx.aliases.some(
          (alias) =>
            candidateLowers.has(alias.toLowerCase()) ||
            candidateIds.has(normalizeGlossaryContextId(alias))
        );
      if (matches) {
        const mergedAliases = dedupeAliases(
          [...ctx.aliases, ...(params.aliases ?? []), rawCanonical],
          ctx.displayName
        );
        const changed =
          mergedAliases.length !== ctx.aliases.length ||
          (!ctx.canonicalName && Boolean(rawCanonical)) ||
          (!ctx.broadCategory && Boolean(params.broadCategory)) ||
          (!ctx.wikidataId && Boolean(params.wikidataId));
        if (changed) {
          const updated: GlossaryContext = {
            ...ctx,
            canonicalName: ctx.canonicalName || rawCanonical || undefined,
            aliases: mergedAliases,
            broadCategory: ctx.broadCategory ?? params.broadCategory,
            wikidataId: ctx.wikidataId ?? params.wikidataId,
            updatedAt: now
          };
          await this.driver.putContext(updated);
          this.invalidateOverviewCache();
          return updated;
        }
        return ctx;
      }
    }

    const displayName =
      rawDisplayName ||
      rawCanonical ||
      (requestedId ? humanizeContextSlug(requestedId) : "") ||
      "General";
    const id =
      requestedId ||
      normalizeGlossaryContextId(rawCanonical || displayName) ||
      `ctx_${now.toString(36)}`;

    const created: GlossaryContext = {
      id,
      displayName,
      ...(rawCanonical && rawCanonical.toLowerCase() !== displayName.toLowerCase()
        ? { canonicalName: rawCanonical }
        : {}),
      aliases: dedupeAliases([...(params.aliases ?? []), rawCanonical], displayName),
      ...(params.broadCategory ? { broadCategory: params.broadCategory } : {}),
      ...(params.wikidataId ? { wikidataId: params.wikidataId } : {}),
      createdAt: now,
      updatedAt: now
    };
    await this.driver.putContext(created);
    this.invalidateOverviewCache();
    return created;
  }

  /**
   * Renames a context's display label while keeping its ID stable and retaining the previous
   * display name in `aliases` so automatic cross-site matching continues working.
   */
  async renameContext(
    contextId: string,
    displayName: string,
    extraAliases?: string[]
  ): Promise<GlossaryContext> {
    const trimmedName = displayName.trim();
    if (!trimmedName) {
      throw new Error("Context name cannot be empty");
    }
    const existing = await this.driver.getContext(contextId);
    if (!existing) {
      throw new Error(`Context not found: ${contextId}`);
    }

    const now = this.nowFn();
    const keepOldAsAlias =
      existing.displayName.toLowerCase() !== trimmedName.toLowerCase()
        ? existing.displayName
        : undefined;
    const baseAliases =
      extraAliases !== undefined
        ? [...extraAliases, keepOldAsAlias, existing.canonicalName]
        : [...existing.aliases, keepOldAsAlias];

    const updated: GlossaryContext = {
      ...existing,
      displayName: trimmedName,
      canonicalName: existing.canonicalName || keepOldAsAlias || undefined,
      aliases: dedupeAliases(baseAliases, trimmedName),
      updatedAt: now
    };
    await this.driver.putContext(updated);
    this.invalidateOverviewCache();
    return updated;
  }

  /**
   * Merges all entries and aliases from `sourceContextId` into `targetContextId`,
   * preserving higher-priority layers (user > pack > auto) and removing `sourceContextId`.
   */
  async mergeContexts(
    sourceContextId: string,
    targetContextId: string
  ): Promise<{ targetContext: GlossaryContext; mergedCount: number }> {
    if (!sourceContextId || !targetContextId || sourceContextId === targetContextId) {
      throw new Error("Source and target contexts must be distinct");
    }

    const [sourceCtx, targetCtx] = await Promise.all([
      this.driver.getContext(sourceContextId),
      this.driver.getContext(targetContextId)
    ]);
    if (!sourceCtx || !targetCtx) {
      throw new Error("Context not found");
    }

    const now = this.nowFn();
    const [sourceEntries, targetEntries] = await Promise.all([
      this.driver.listEntries({ contextId: sourceContextId }),
      this.driver.listEntries({ contextId: targetContextId })
    ]);

    const targetByKey = new Map<string, StoredGlossaryEntry>();
    for (const entry of targetEntries) {
      targetByKey.set(`${entry.targetLanguage}::${entry.normSource}`, entry);
    }

    const toPut: StoredGlossaryEntry[] = [];
    const toDeleteIds: string[] = [];
    let mergedCount = 0;

    for (const src of sourceEntries) {
      toDeleteIds.push(src.id);
      if (src.deleted) continue;

      const lookupKey = `${src.targetLanguage}::${src.normSource}`;
      const destId = makeGlossaryEntryId(src.targetLanguage, targetContextId, src.normSource);
      const existing = targetByKey.get(lookupKey);

      if (!existing || existing.deleted) {
        const moved: StoredGlossaryEntry = {
          ...src,
          id: destId,
          contextId: targetContextId,
          deleted: false,
          deletedAt: undefined,
          updatedAt: now
        };
        targetByKey.set(lookupKey, moved);
        toPut.push(moved);
        mergedCount += 1;
        continue;
      }

      if (this.shouldReplaceEntry(existing, src)) {
        const winner: StoredGlossaryEntry = {
          ...existing,
          ...src,
          id: destId,
          contextId: targetContextId,
          note: src.note ?? existing.note,
          canonicalName: src.canonicalName ?? existing.canonicalName,
          normCanonical: src.normCanonical ?? existing.normCanonical,
          entityType: src.entityType ?? existing.entityType,
          sourceUrl: src.sourceUrl ?? existing.sourceUrl,
          deleted: false,
          deletedAt: undefined,
          updatedAt: now
        };
        targetByKey.set(lookupKey, winner);
        toPut.push(winner);
        mergedCount += 1;
      }
    }

    const updatedTarget: GlossaryContext = {
      ...targetCtx,
      canonicalName: targetCtx.canonicalName ?? sourceCtx.canonicalName,
      broadCategory: targetCtx.broadCategory ?? sourceCtx.broadCategory,
      wikidataId: targetCtx.wikidataId ?? sourceCtx.wikidataId,
      aliases: dedupeAliases(
        [
          ...targetCtx.aliases,
          sourceCtx.displayName,
          sourceCtx.canonicalName,
          ...sourceCtx.aliases
        ],
        targetCtx.displayName
      ),
      updatedAt: now
    };

    await this.driver.putEntriesMany(toPut);
    await this.driver.deleteEntriesMany(toDeleteIds);
    await this.driver.putContext(updatedTarget);
    await this.driver.deleteContext(sourceContextId);
    this.invalidateOverviewCache();

    return { targetContext: updatedTarget, mergedCount };
  }

  async deleteContext(
    contextId: string
  ): Promise<{ deletedCount: number; affectedTerms: string[]; affectedLanguages: string[] }> {
    const entries = await this.driver.listEntries({ contextId });
    const ids = entries.map((e) => e.id);
    const affectedTerms = Array.from(
      new Set(entries.filter((e) => !e.deleted).map((e) => e.source))
    );
    const affectedLanguages = Array.from(
      new Set(entries.filter((e) => !e.deleted).map((e) => e.targetLanguage))
    );
    await this.driver.deleteEntriesMany(ids);
    await this.driver.deleteContext(contextId);
    this.invalidateOverviewCache();
    return {
      deletedCount: entries.filter((e) => !e.deleted).length,
      affectedTerms,
      affectedLanguages
    };
  }

  // ---- Term CRUD & Overlay Precedence ----

  private shouldReplaceEntry(
    existing: StoredGlossaryEntry,
    candidate: StoredGlossaryEntry
  ): boolean {
    const existingRank = ORIGIN_LAYER_RANK[existing.originLayer];
    const candidateRank = ORIGIN_LAYER_RANK[candidate.originLayer];
    if (candidateRank !== existingRank) {
      return candidateRank > existingRank;
    }
    const existingAuth = scoreGlossaryAuthority(toGlossaryEntry(existing));
    const candidateAuth = scoreGlossaryAuthority(toGlossaryEntry(candidate));
    if (candidateAuth !== existingAuth) {
      return candidateAuth > existingAuth;
    }
    return candidate.updatedAt >= existing.updatedAt;
  }

  /**
   * User-initiated create or edit. Always writes into the highest-priority `user` layer,
   * clears any tombstone on the target slot, and cleanly migrates/tombstones the previous slot
   * when the source term, context, or language changed.
   */
  async upsertUserTerm(input: UpsertGlossaryTermInput): Promise<{
    entry: StoredGlossaryEntry;
    context: GlossaryContext;
    invalidatedTerms: string[];
  }> {
    const source = input.source.trim();
    const target = input.target.trim();
    const targetLanguage = input.targetLanguage.trim();
    if (!source || !target || !targetLanguage) {
      throw new Error("Source term, target translation, and target language are required");
    }

    const normSource = normalizeGlossaryTermKey(source);
    if (!normSource) {
      throw new Error("Source term is invalid");
    }

    const context = await this.ensureContext({
      contextId: input.contextId,
      displayName: input.contextName,
      broadCategory: input.broadCategory
    });

    const now = this.nowFn();
    const newId = makeGlossaryEntryId(targetLanguage, context.id, normSource);
    const [existingAtTarget, previousEntry] = await Promise.all([
      this.driver.getEntry(newId),
      input.previousId && input.previousId !== newId
        ? this.driver.getEntry(input.previousId)
        : Promise.resolve(null)
    ]);

    const baseMeta = existingAtTarget ?? previousEntry;
    const canonicalName =
      input.canonicalName !== undefined
        ? input.canonicalName.trim() || undefined
        : baseMeta?.canonicalName;
    const note =
      input.note !== undefined ? input.note.trim() || undefined : baseMeta?.note;
    const entityType =
      input.entityType !== undefined
        ? input.entityType.trim() || undefined
        : baseMeta?.entityType;
    const sourceUrl =
      input.sourceUrl !== undefined
        ? input.sourceUrl.trim() || undefined
        : baseMeta?.sourceUrl;

    const entry: StoredGlossaryEntry = {
      id: newId,
      targetLanguage,
      contextId: context.id,
      source,
      normSource,
      target,
      ...(canonicalName
        ? { canonicalName, normCanonical: normalizeGlossaryTermKey(canonicalName) }
        : {}),
      ...(entityType ? { entityType } : {}),
      ...(note ? { note } : {}),
      originLayer: "user",
      sourceType: "user",
      verified: true,
      confidence: "high",
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(input.learnedFromDomain ?? baseMeta?.learnedFromDomain
        ? { learnedFromDomain: input.learnedFromDomain ?? baseMeta?.learnedFromDomain }
        : {}),
      ...(baseMeta?.wikidataId ? { wikidataId: baseMeta.wikidataId } : {}),
      deleted: false,
      createdAt: existingAtTarget?.createdAt ?? previousEntry?.createdAt ?? now,
      updatedAt: now
    };

    const invalidatedTerms = new Set<string>([source]);
    if (previousEntry) {
      invalidatedTerms.add(previousEntry.source);
      if (previousEntry.originLayer !== "user") {
        await this.driver.putEntry({
          ...previousEntry,
          deleted: true,
          deletedAt: now,
          updatedAt: now
        });
      } else {
        await this.driver.deleteEntriesMany([previousEntry.id]);
      }
    }

    await this.driver.putEntry(entry);
    this.invalidateOverviewCache();
    return {
      entry,
      context,
      invalidatedTerms: Array.from(invalidatedTerms)
    };
  }

  /**
   * Ingests externally verified auto-learned terms from Stage 2.
   * Respects user overrides (`originLayer === "user"`), future pack terms (`pack`),
   * and tombstones (`deleted === true`) so deleted or corrected terms are never overwritten.
   */
  async ingestAutoTerms(params: {
    targetLanguage: string;
    contextId?: string;
    contextName: string;
    canonicalName?: string;
    aliases?: string[];
    broadCategory?: GlossaryBroadCategory;
    entries: GlossaryEntry[];
  }): Promise<{
    inserted: number;
    updated: number;
    skipped: number;
    context: GlossaryContext;
    changedTerms: Array<{ source: string; target: string; canonicalName?: string }>;
  }> {
    const eligible = params.entries.filter((e) => isVerifiedGlossaryEntry(e) && e.sourceType !== "user");
    const context = await this.ensureContext({
      contextId: params.contextId,
      displayName: params.contextName,
      canonicalName: params.canonicalName,
      aliases: params.aliases,
      broadCategory: params.broadCategory
    });

    if (eligible.length === 0) {
      return { inserted: 0, updated: 0, skipped: params.entries.length, context, changedTerms: [] };
    }

    const now = this.nowFn();
    const existingList = await this.driver.listEntries({
      targetLanguage: params.targetLanguage,
      contextId: context.id
    });
    const existingById = new Map(existingList.map((e) => [e.id, e]));
    const toWrite: StoredGlossaryEntry[] = [];
    const changedByNorm = new Map<
      string,
      { source: string; target: string; canonicalName?: string }
    >();
    let inserted = 0;
    let updated = 0;
    let skipped = params.entries.length - eligible.length;

    const recordChangedCandidate = (candidate: StoredGlossaryEntry): void => {
      changedByNorm.set(candidate.normSource, {
        source: candidate.source,
        target: candidate.target,
        ...(candidate.canonicalName &&
        candidate.normCanonical &&
        candidate.normCanonical !== candidate.normSource
          ? { canonicalName: candidate.canonicalName }
          : {})
      });
    };

    for (const raw of eligible) {
      const source = raw.source.trim();
      const target = raw.target.trim();
      const normSource = normalizeGlossaryTermKey(source);
      if (!source || !target || !normSource) {
        skipped += 1;
        continue;
      }

      const id = makeGlossaryEntryId(params.targetLanguage, context.id, normSource);
      const existing = existingById.get(id);

      // Never resurrect a user-deleted tombstone or overwrite user/pack layers
      if (existing?.deleted) {
        skipped += 1;
        continue;
      }
      if (existing && (existing.originLayer === "user" || existing.originLayer === "pack")) {
        skipped += 1;
        continue;
      }

      const sourceType: GlossarySourceType =
        raw.sourceType && raw.sourceType !== "model" ? raw.sourceType : "community";
      const canonicalName = raw.canonicalName?.trim() || existing?.canonicalName;
      const candidate: StoredGlossaryEntry = {
        id,
        targetLanguage: params.targetLanguage,
        contextId: context.id,
        source,
        normSource,
        target,
        ...(canonicalName
          ? { canonicalName, normCanonical: normalizeGlossaryTermKey(canonicalName) }
          : {}),
        ...(raw.entityType ?? existing?.entityType
          ? { entityType: raw.entityType ?? existing?.entityType }
          : {}),
        ...(raw.note ?? existing?.note ? { note: raw.note ?? existing?.note } : {}),
        originLayer: "auto",
        sourceType,
        verified: true,
        confidence: raw.confidence ?? existing?.confidence ?? "high",
        ...(raw.sourceUrl ?? existing?.sourceUrl
          ? { sourceUrl: raw.sourceUrl ?? existing?.sourceUrl }
          : {}),
        ...(raw.learnedFromDomain ?? existing?.learnedFromDomain
          ? { learnedFromDomain: raw.learnedFromDomain ?? existing?.learnedFromDomain }
          : {}),
        deleted: false,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      };

      if (!existing) {
        existingById.set(id, candidate);
        toWrite.push(candidate);
        recordChangedCandidate(candidate);
        inserted += 1;
        continue;
      }

      const existingScore = scoreGlossaryAuthority(toGlossaryEntry(existing));
      const candidateScore = scoreGlossaryAuthority(toGlossaryEntry(candidate));
      if (existingScore > candidateScore) {
        skipped += 1;
        continue;
      }

      const targetChanged =
        existing.target.trim().toLowerCase() !== candidate.target.trim().toLowerCase();
      existingById.set(id, candidate);
      toWrite.push(candidate);
      if (targetChanged) {
        recordChangedCandidate(candidate);
      }
      updated += 1;
    }

    if (toWrite.length > 0) {
      await this.driver.putEntriesMany(toWrite);
      this.invalidateOverviewCache();
    }

    return {
      inserted,
      updated,
      skipped,
      context,
      changedTerms: Array.from(changedByNorm.values())
    };
  }

  /**
   * Future hook for community/imported pack ingestion.
   * Writes into the `pack` layer (`user > pack > auto`) while honoring user edits and tombstones.
   */
  async ingestPackEntries(params: {
    pack: GlossaryPackRecord;
    context: {
      id?: string;
      displayName: string;
      canonicalName?: string;
      aliases?: string[];
      broadCategory?: GlossaryBroadCategory;
      wikidataId?: string;
    };
    entries: GlossaryEntry[];
    chunkHash?: string;
  }): Promise<{ inserted: number; updated: number; skipped: number }> {
    const context = await this.ensureContext({
      contextId: params.context.id,
      displayName: params.context.displayName,
      canonicalName: params.context.canonicalName,
      aliases: params.context.aliases,
      broadCategory: params.context.broadCategory ?? params.pack.broadCategory,
      wikidataId: params.context.wikidataId
    });

    const now = this.nowFn();
    const existingList = await this.driver.listEntries({
      targetLanguage: params.pack.targetLanguage,
      contextId: context.id
    });
    const existingById = new Map(existingList.map((e) => [e.id, e]));
    const toWrite: StoredGlossaryEntry[] = [];
    let inserted = 0;
    let updated = 0;
    let skipped = 0;

    for (const raw of params.entries) {
      const source = raw.source?.trim();
      const target = raw.target?.trim();
      const normSource = source ? normalizeGlossaryTermKey(source) : "";
      if (!source || !target || !normSource) {
        skipped += 1;
        continue;
      }

      const id = makeGlossaryEntryId(params.pack.targetLanguage, context.id, normSource);
      const existing = existingById.get(id);
      if (existing?.deleted || existing?.originLayer === "user") {
        skipped += 1;
        continue;
      }

      const canonicalName = raw.canonicalName?.trim() || existing?.canonicalName;
      const record: StoredGlossaryEntry = {
        id,
        targetLanguage: params.pack.targetLanguage,
        contextId: context.id,
        source,
        normSource,
        target,
        ...(canonicalName
          ? { canonicalName, normCanonical: normalizeGlossaryTermKey(canonicalName) }
          : {}),
        ...(raw.entityType ? { entityType: raw.entityType } : {}),
        ...(raw.note ? { note: raw.note } : {}),
        originLayer: "pack",
        sourceType: raw.sourceType && raw.sourceType !== "model" ? raw.sourceType : "community",
        verified: true,
        confidence: raw.confidence ?? "high",
        ...(raw.sourceUrl ? { sourceUrl: raw.sourceUrl } : {}),
        packId: params.pack.id,
        ...(params.chunkHash ? { chunkHash: params.chunkHash } : {}),
        deleted: false,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      };

      existingById.set(id, record);
      toWrite.push(record);
      if (existing) updated += 1;
      else inserted += 1;
    }

    await this.driver.putPack({ ...params.pack, updatedAt: now });
    if (toWrite.length > 0) {
      await this.driver.putEntriesMany(toWrite);
      this.invalidateOverviewCache();
    }
    return { inserted, updated, skipped };
  }

  /**
   * Deletes one or more terms by ID.
   * Marks entries as tombstoned so automatic Stage 2 search (or future packs) will not
   * resurrect a term the user explicitly deleted.
   */
  async deleteTerms(ids: string[]): Promise<{
    deletedIds: string[];
    affectedTerms: string[];
    affectedLanguages: string[];
  }> {
    const uniqueIds = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) {
      return { deletedIds: [], affectedTerms: [], affectedLanguages: [] };
    }

    const now = this.nowFn();
    const toTombstone: StoredGlossaryEntry[] = [];
    const deletedIds: string[] = [];
    const affectedTerms = new Set<string>();
    const affectedLanguages = new Set<string>();

    for (const id of uniqueIds) {
      const existing = await this.driver.getEntry(id);
      if (!existing || existing.deleted) continue;
      deletedIds.push(id);
      affectedTerms.add(existing.source);
      affectedLanguages.add(existing.targetLanguage);
      toTombstone.push({
        ...existing,
        deleted: true,
        deletedAt: now,
        updatedAt: now
      });
    }

    if (toTombstone.length > 0) {
      await this.driver.putEntriesMany(toTombstone);
      this.invalidateOverviewCache();
    }

    return {
      deletedIds,
      affectedTerms: Array.from(affectedTerms),
      affectedLanguages: Array.from(affectedLanguages)
    };
  }

  /**
   * Moves selected terms to a different real-world context (creating it if needed).
   */
  async moveTerms(
    ids: string[],
    target: { contextId?: string; contextName?: string }
  ): Promise<{ movedCount: number; targetContext: GlossaryContext }> {
    const targetContext = await this.ensureContext({
      contextId: target.contextId,
      displayName: target.contextName
    });

    const uniqueIds = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)));
    const now = this.nowFn();
    const toPut: StoredGlossaryEntry[] = [];
    const toDeleteIds: string[] = [];
    let movedCount = 0;

    for (const id of uniqueIds) {
      const src = await this.driver.getEntry(id);
      if (!src || src.deleted || src.contextId === targetContext.id) continue;

      const destId = makeGlossaryEntryId(src.targetLanguage, targetContext.id, src.normSource);
      const destExisting = await this.driver.getEntry(destId);

      const moved: StoredGlossaryEntry = {
        ...src,
        id: destId,
        contextId: targetContext.id,
        deleted: false,
        deletedAt: undefined,
        updatedAt: now
      };

      if (!destExisting || destExisting.deleted || this.shouldReplaceEntry(destExisting, moved)) {
        toPut.push(moved);
      }

      if (src.originLayer !== "user") {
        toPut.push({
          ...src,
          deleted: true,
          deletedAt: now,
          updatedAt: now
        });
      } else {
        toDeleteIds.push(src.id);
      }
      movedCount += 1;
    }

    if (toPut.length > 0) {
      await this.driver.putEntriesMany(toPut);
    }
    if (toDeleteIds.length > 0) {
      await this.driver.deleteEntriesMany(toDeleteIds);
    }
    if (toPut.length > 0 || toDeleteIds.length > 0) {
      this.invalidateOverviewCache();
    }

    return { movedCount, targetContext };
  }

  // ---- Querying, Page Matching & Brief Overlay ----

  async getEntriesForContexts(
    contextIds: string[],
    targetLanguage: string,
    options?: { includeDeleted?: boolean }
  ): Promise<StoredGlossaryEntry[]> {
    if (contextIds.length === 0 || !targetLanguage) return [];
    const unique = Array.from(new Set(contextIds));
    const batches = await Promise.all(
      unique.map((contextId) => this.driver.listEntries({ targetLanguage, contextId }))
    );
    const flat = batches.flat();
    return options?.includeDeleted ? flat : flat.filter((e) => !e.deleted);
  }

  /**
   * Matches stored real-world contexts against a webpage's digest and domain hints.
   * Uses context ID, canonicalName, displayName, and aliases (supporting both ASCII & CJK).
   */
  async matchContextsForPage(
    digest: PageDigest,
    domainHints?: DomainHintResult
  ): Promise<GlossaryContext[]> {
    const contexts = await this.driver.listContexts();
    if (contexts.length === 0) return [];

    const hintCandidates = new Set<string>();
    const strongHintSlugs = new Set<string>();
    const strongHintPhrases = new Set<string>();
    const addHint = (value?: string, strong = false) => {
      if (!value) return;
      const trimmed = value.trim();
      if (!trimmed) return;
      hintCandidates.add(trimmed.toLowerCase());
      const slug = normalizeGlossaryContextId(trimmed);
      if (slug) hintCandidates.add(slug);
      if (strong) {
        if (slug && slug.length >= 4 && isMeaningfulDomainSlug(slug)) {
          strongHintSlugs.add(slug);
        }
        if (trimmed.length >= 3 && isMeaningfulDomainSlug(slug)) {
          strongHintPhrases.add(trimmed);
        }
      }
    };

    const inferred = domainHints?.inferredContext;
    if (inferred) {
      addHint(inferred.product, true);
      addHint(inferred.franchise, true);
      addHint(inferred.domain, true);
      addHint(inferred.topic, false);
    }

    const signalText = [
      digest.url,
      digest.title,
      digest.siteName,
      digest.description,
      ...(digest.breadcrumbs ?? []),
      ...(digest.tags ?? []),
      ...(digest.structuredEntities ?? []),
      ...digest.headings.slice(0, 10)
    ]
      .filter(Boolean)
      .join(" ");
    const signalLower = signalText.toLowerCase();

    const scoredMap = new Map<string, { context: GlossaryContext; score: number }>();

    for (const ctx of contexts) {
      let score = 0;
      const names = [ctx.displayName, ctx.canonicalName, ...ctx.aliases].filter(
        (v): v is string => Boolean(v && v.trim())
      );

      // 1. Direct match against DomainProvider inferred context (highest precision)
      if (
        hintCandidates.has(ctx.id) ||
        names.some(
          (n) =>
            hintCandidates.has(n.toLowerCase()) ||
            hintCandidates.has(normalizeGlossaryContextId(n))
        )
      ) {
        score += 100;
      }

      // 1.5. Sub-context / parent-context match against strong product/franchise/domain hints
      // (recovers existing fragmented contexts like `world_of_warcraft_timewalking` on Wowhead)
      if (score === 0 && (strongHintSlugs.size > 0 || strongHintPhrases.size > 0)) {
        const prefixMatch = Array.from(strongHintSlugs).some(
          (slug) =>
            ctx.id.startsWith(`${slug}_`) ||
            (ctx.id.length >= 4 && isMeaningfulDomainSlug(ctx.id) && slug.startsWith(`${ctx.id}_`))
        );
        const nameContainsStrongHint =
          !prefixMatch &&
          names.some((n) => {
            const nLower = n.toLowerCase();
            for (const phrase of strongHintPhrases) {
              if (containsSignalPhrase(n, nLower, phrase)) return true;
            }
            return false;
          });
        if (prefixMatch || nameContainsStrongHint) {
          score += 75;
        }
      }

      // 2. Signal-text match (URL, title, headings, breadcrumbs, tags, entities)
      if (score === 0) {
        for (const name of names) {
          if (containsSignalPhrase(signalText, signalLower, name)) {
            score += 50;
            break;
          }
        }
        if (score === 0 && ctx.id.length >= 4 && isMeaningfulDomainSlug(ctx.id)) {
          if (containsSignalPhrase(signalText, signalLower, ctx.id.replace(/_/g, " "))) {
            score += 40;
          }
        }
      }

      if (score > 0) {
        scoredMap.set(ctx.id, { context: ctx, score });
      }
    }

    // 3. Also pull in child sub-contexts of any directly matched parent context
    // (covers non-DomainProvider pages whose parent context matched via signalText)
    const matchedParents = Array.from(scoredMap.values()).filter(
      (s) => s.context.id.length >= 4 && isMeaningfulDomainSlug(s.context.id)
    );
    if (matchedParents.length > 0) {
      for (const ctx of contexts) {
        if (scoredMap.has(ctx.id)) continue;
        const parent = matchedParents.find((p) => ctx.id.startsWith(`${p.context.id}_`));
        if (parent) {
          scoredMap.set(ctx.id, {
            context: ctx,
            score: Math.max(30, parent.score - 25)
          });
        }
      }
    }

    const scored = Array.from(scoredMap.values());
    scored.sort((a, b) => b.score - a.score || b.context.updatedAt - a.context.updatedAt);
    return scored.slice(0, 10).map((s) => s.context);
  }

  /**
   * Resolves a term from matched contexts (plus an optional domain query) with
   * strict layer precedence: user > pack > auto. Ignores tombstoned entries.
   */
  async lookupTerm(params: {
    contextIds: string[];
    targetLanguage: string;
    canonicalName?: string;
    term?: string;
    domainQuery?: string;
  }): Promise<StoredGlossaryEntry | null> {
    const canonicalNorm = params.canonicalName
      ? normalizeGlossaryTermKey(params.canonicalName)
      : "";
    const termNorm = params.term ? normalizeGlossaryTermKey(params.term) : "";
    if (!canonicalNorm && !termNorm) return null;

    const candidateContextIds = new Set<string>(params.contextIds);
    if (params.domainQuery?.trim()) {
      const qLower = params.domainQuery.trim().toLowerCase();
      const qId = normalizeGlossaryContextId(params.domainQuery);
      const contexts = await this.driver.listContexts();
      for (const ctx of contexts) {
        if (
          ctx.id === qId ||
          ctx.displayName.toLowerCase() === qLower ||
          ctx.canonicalName?.toLowerCase() === qLower ||
          ctx.aliases.some(
            (a) => a.toLowerCase() === qLower || normalizeGlossaryContextId(a) === qId
          )
        ) {
          candidateContextIds.add(ctx.id);
        }
      }
    }

    if (candidateContextIds.size === 0) return null;
    const entries = await this.getEntriesForContexts(
      Array.from(candidateContextIds),
      params.targetLanguage
    );

    let best: StoredGlossaryEntry | null = null;
    let bestScore = -1;

    for (const entry of entries) {
      if (entry.deleted) continue;
      let matchBonus = 0;
      if (canonicalNorm && entry.normCanonical && canonicalNorm === entry.normCanonical) {
        matchBonus = 200;
      } else if (canonicalNorm && canonicalNorm === entry.normSource) {
        matchBonus = 150;
      } else if (termNorm && termNorm === entry.normSource) {
        matchBonus = 120;
      } else if (termNorm && entry.normCanonical && termNorm === entry.normCanonical) {
        matchBonus = 100;
      } else {
        continue;
      }

      const layerBonus = ORIGIN_LAYER_RANK[entry.originLayer] * 100;
      const authScore = scoreGlossaryAuthority(toGlossaryEntry(entry));
      const total = matchBonus + layerBonus + authScore;
      if (total > bestScore) {
        bestScore = total;
        best = entry;
      }
    }

    return best;
  }

  /**
   * Live-overlays current local glossary overrides and tombstones onto a cached TranslationBrief
   * so user edits or deletions take effect immediately without redoing Stage 2 web searches.
   */
  async applyToBrief(
    brief: TranslationBrief,
    contextIds: string[],
    targetLanguage: string,
    pageSignalText?: string
  ): Promise<TranslationBrief> {
    if (contextIds.length === 0 || !targetLanguage) return brief;

    const [contexts, allEntries] = await Promise.all([
      this.driver.listContexts(),
      this.getEntriesForContexts(contextIds, targetLanguage, { includeDeleted: true })
    ]);
    if (allEntries.length === 0) return brief;

    const contextMap = new Map(contexts.map((c) => [c.id, c]));
    const activeBySource = new Map<string, StoredGlossaryEntry>();
    const deletedNormSources = new Set<string>();

    for (const entry of allEntries) {
      if (entry.deleted) {
        deletedNormSources.add(entry.normSource);
        continue;
      }
      const prev = activeBySource.get(entry.normSource);
      if (!prev || this.shouldReplaceEntry(prev, entry)) {
        activeBySource.set(entry.normSource, entry);
      }
    }

    const updatedGlossary: GlossaryEntry[] = [];
    const seenNorm = new Set<string>();

    for (const item of brief.glossary) {
      const norm = normalizeGlossaryTermKey(item.source);
      if (!norm) continue;

      const active = activeBySource.get(norm);
      if (active) {
        seenNorm.add(norm);
        const ctxName = contextMap.get(active.contextId)?.displayName;
        if (
          active.originLayer === "user" ||
          scoreGlossaryAuthority(toGlossaryEntry(active, ctxName)) >= scoreGlossaryAuthority(item)
        ) {
          updatedGlossary.push(toGlossaryEntry(active, ctxName));
        } else {
          updatedGlossary.push(item);
        }
        continue;
      }

      // If the user explicitly deleted this term in one of the matched contexts, drop it
      if (deletedNormSources.has(norm)) {
        continue;
      }

      seenNorm.add(norm);
      updatedGlossary.push(item);
    }

    const plainSignal = pageSignalText ? stripInlineSlotTags(pageSignalText) : "";
    const plainSignalLower = plainSignal ? plainSignal.toLowerCase() : "";
    const matchesPageSignal = (entry: StoredGlossaryEntry): boolean => {
      if (!plainSignal) return false;
      const sourceMatcher = compileTermMatcher(entry.source);
      if (sourceMatcher?.match(plainSignal, plainSignalLower)) return true;
      if (entry.canonicalName && entry.normCanonical !== entry.normSource) {
        const canonicalMatcher = compileTermMatcher(entry.canonicalName);
        if (canonicalMatcher?.match(plainSignal, plainSignalLower)) return true;
      }
      return false;
    };

    // 1. Include user-locked terms from the matched contexts (prioritizing ones seen in pageSignalText,
    // while still carrying additional user terms so below-the-fold sections honor user edits too).
    const remainingUserEntries = Array.from(activeBySource.entries()).filter(
      ([norm, entry]) => !seenNorm.has(norm) && entry.originLayer === "user"
    );
    if (remainingUserEntries.length > 0) {
      if (plainSignal) {
        remainingUserEntries.sort(([, a], [, b]) => {
          const aHit = matchesPageSignal(a) ? 1 : 0;
          const bHit = matchesPageSignal(b) ? 1 : 0;
          return bHit - aHit || b.updatedAt - a.updatedAt;
        });
      }
      for (const [norm, entry] of remainingUserEntries) {
        if (updatedGlossary.length >= 60) break;
        const ctxName = contextMap.get(entry.contextId)?.displayName;
        updatedGlossary.push(toGlossaryEntry(entry, ctxName));
        seenNorm.add(norm);
      }
    }

    // 2. Carry verified auto-learned / pack terms from matched contexts that appear in this
    // page's signal text even if Stage 2 omitted them from its JSON response.
    if (plainSignal) {
      const remainingVerifiedHits = Array.from(activeBySource.entries()).filter(
        ([norm, entry]) =>
          !seenNorm.has(norm) &&
          entry.originLayer !== "user" &&
          (entry.originLayer === "pack" || entry.verified) &&
          matchesPageSignal(entry)
      );
      if (remainingVerifiedHits.length > 0) {
        remainingVerifiedHits.sort(([, a], [, b]) => {
          const layerDiff = ORIGIN_LAYER_RANK[b.originLayer] - ORIGIN_LAYER_RANK[a.originLayer];
          if (layerDiff !== 0) return layerDiff;
          const authDiff =
            scoreGlossaryAuthority(toGlossaryEntry(b)) -
            scoreGlossaryAuthority(toGlossaryEntry(a));
          if (authDiff !== 0) return authDiff;
          return b.updatedAt - a.updatedAt;
        });
        for (const [norm, entry] of remainingVerifiedHits) {
          if (updatedGlossary.length >= 80) break;
          const ctxName = contextMap.get(entry.contextId)?.displayName;
          updatedGlossary.push(toGlossaryEntry(entry, ctxName));
          seenNorm.add(norm);
        }
      }
    }

    return {
      ...brief,
      glossary: updatedGlossary
    };
  }

  /**
   * Matches active local glossary entries from the given contexts against a batch of
   * block source texts (stripping inline `<tN>`/`<keep>` slot tags and enforcing word
   * boundaries). Used during Stage 3 (`TRANSLATE_BATCH`) to catch terms appearing in
   * nav bars, sidebars, related guides, or below-the-fold sections missed by Stage 2.
   */
  async matchEntriesForText(params: {
    contextIds: string[];
    targetLanguage: string;
    texts: string[];
    excludeSources?: Iterable<string>;
    maxResults?: number;
  }): Promise<GlossaryEntry[]> {
    if (
      params.contextIds.length === 0 ||
      !params.targetLanguage ||
      params.texts.length === 0
    ) {
      return [];
    }

    const combinedPlain = params.texts
      .map((t) => (typeof t === "string" ? stripInlineSlotTags(t) : ""))
      .filter((t) => t.trim().length > 0)
      .join("\n");
    if (!combinedPlain) return [];
    const combinedLower = combinedPlain.toLowerCase();

    const [contexts, allEntries] = await Promise.all([
      this.driver.listContexts(),
      this.getEntriesForContexts(params.contextIds, params.targetLanguage)
    ]);
    if (allEntries.length === 0) return [];

    const contextMap = new Map(contexts.map((c) => [c.id, c]));
    const activeBySource = new Map<string, StoredGlossaryEntry>();
    for (const entry of allEntries) {
      if (entry.deleted) continue;
      const prev = activeBySource.get(entry.normSource);
      if (!prev || this.shouldReplaceEntry(prev, entry)) {
        activeBySource.set(entry.normSource, entry);
      }
    }

    const excluded = new Set<string>();
    if (params.excludeSources) {
      for (const raw of params.excludeSources) {
        const norm = normalizeGlossaryTermKey(raw);
        if (norm) excluded.add(norm);
      }
    }

    const matched: StoredGlossaryEntry[] = [];
    for (const [norm, entry] of activeBySource.entries()) {
      if (excluded.has(norm)) continue;
      if (entry.originLayer === "auto" && !entry.verified) continue;
      const matcher = compileTermMatcher(entry.source);
      if (matcher && matcher.match(combinedPlain, combinedLower)) {
        matched.push(entry);
        continue;
      }
      if (entry.canonicalName && entry.normCanonical !== entry.normSource) {
        const canonicalMatcher = compileTermMatcher(entry.canonicalName);
        if (canonicalMatcher && canonicalMatcher.match(combinedPlain, combinedLower)) {
          matched.push(entry);
        }
      }
    }

    if (matched.length === 0) return [];

    matched.sort((a, b) => {
      const layerDiff = ORIGIN_LAYER_RANK[b.originLayer] - ORIGIN_LAYER_RANK[a.originLayer];
      if (layerDiff !== 0) return layerDiff;
      const authDiff =
        scoreGlossaryAuthority(toGlossaryEntry(b)) -
        scoreGlossaryAuthority(toGlossaryEntry(a));
      if (authDiff !== 0) return authDiff;
      if (b.source.length !== a.source.length) return b.source.length - a.source.length;
      return b.updatedAt - a.updatedAt;
    });

    const limit = params.maxResults ?? 30;
    return matched
      .slice(0, limit)
      .map((entry) => toGlossaryEntry(entry, contextMap.get(entry.contextId)?.displayName));
  }

  /**
   * Compiles read-time staleness matchers for verified/user/pack entries in the given contexts.
   * Used during cache reads (`GET_IDENTITY_CACHE` / `LOOKUP_CONTENT_CACHE`) so stale blocks
   * contradicting the active local glossary are rejected and self-healed on the fly.
   */
  async compileReadTimeMatchersForContexts(
    contextIds: string[],
    targetLanguage: string
  ): Promise<CompiledTermMatcher[]> {
    if (contextIds.length === 0 || !targetLanguage) return [];
    const allEntries = await this.getEntriesForContexts(contextIds, targetLanguage);
    if (allEntries.length === 0) return [];

    const activeBySource = new Map<string, StoredGlossaryEntry>();
    for (const entry of allEntries) {
      if (entry.deleted) continue;
      if (entry.originLayer === "auto" && !entry.verified) continue;
      const prev = activeBySource.get(entry.normSource);
      if (!prev || this.shouldReplaceEntry(prev, entry)) {
        activeBySource.set(entry.normSource, entry);
      }
    }

    const matchers: CompiledTermMatcher[] = [];
    const seenTermKeys = new Set<string>();
    const addMatcher = (term: string, entry: StoredGlossaryEntry): void => {
      const cleaned = term.trim();
      if (!cleaned) return;
      const key = cleaned.toLowerCase();
      if (seenTermKeys.has(key)) return;
      seenTermKeys.add(key);
      const compiled = compileTermMatcher(cleaned, {
        expectedTarget: entry.target,
        updatedAt: entry.updatedAt
      });
      if (compiled) matchers.push(compiled);
    };

    for (const entry of activeBySource.values()) {
      addMatcher(entry.source, entry);
      if (entry.canonicalName && entry.normCanonical !== entry.normSource) {
        addMatcher(entry.canonicalName, entry);
      }
    }

    return matchers;
  }

  /**
   * Builds a full snapshot for the local Glossary management UI.
   * Excludes tombstones from the visible entry list and computes per-context counts.
   */
  async getSnapshot(filter?: {
    targetLanguage?: string;
    contextId?: string;
  }): Promise<GlossarySnapshot> {
    const [contexts, rawEntries] = await Promise.all([
      this.driver.listContexts(),
      this.driver.listEntries(filter)
    ]);

    const activeEntries = rawEntries.filter((e) => !e.deleted);
    const ctxStats = new Map<
      string,
      {
        termCount: number;
        userTermCount: number;
        autoTermCount: number;
        packTermCount: number;
        languages: Set<string>;
        lastUpdatedAt: number;
      }
    >();

    const allLanguages = new Set<string>();
    let userTerms = 0;
    let autoTerms = 0;
    let packTerms = 0;

    for (const entry of activeEntries) {
      allLanguages.add(entry.targetLanguage);
      if (entry.originLayer === "user") userTerms += 1;
      else if (entry.originLayer === "pack") packTerms += 1;
      else autoTerms += 1;

      let stat = ctxStats.get(entry.contextId);
      if (!stat) {
        stat = {
          termCount: 0,
          userTermCount: 0,
          autoTermCount: 0,
          packTermCount: 0,
          languages: new Set<string>(),
          lastUpdatedAt: 0
        };
        ctxStats.set(entry.contextId, stat);
      }
      stat.termCount += 1;
      if (entry.originLayer === "user") stat.userTermCount += 1;
      else if (entry.originLayer === "pack") stat.packTermCount += 1;
      else stat.autoTermCount += 1;
      stat.languages.add(entry.targetLanguage);
      stat.lastUpdatedAt = Math.max(stat.lastUpdatedAt, entry.updatedAt);
    }

    const contextSummaries: GlossaryContextSummary[] = contexts.map((ctx) => {
      const stat = ctxStats.get(ctx.id);
      return {
        ...ctx,
        termCount: stat?.termCount ?? 0,
        userTermCount: stat?.userTermCount ?? 0,
        autoTermCount: stat?.autoTermCount ?? 0,
        packTermCount: stat?.packTermCount ?? 0,
        languages: stat ? Array.from(stat.languages).sort() : [],
        lastUpdatedAt: Math.max(ctx.updatedAt, stat?.lastUpdatedAt ?? 0)
      };
    });

    contextSummaries.sort(
      (a, b) =>
        b.termCount - a.termCount ||
        b.lastUpdatedAt - a.lastUpdatedAt ||
        a.displayName.localeCompare(b.displayName)
    );

    activeEntries.sort(
      (a, b) => b.updatedAt - a.updatedAt || a.source.localeCompare(b.source)
    );

    return {
      contexts: contextSummaries,
      entries: activeEntries,
      stats: {
        totalTerms: activeEntries.length,
        contextCount: contextSummaries.length,
        userTerms,
        autoTerms,
        packTerms,
        languages: Array.from(allLanguages).sort()
      }
    };
  }

  /**
   * Returns lightweight context metadata and aggregate counts without loading entry payloads.
   * Uses a cursor-based O(1)-memory aggregation and caches the result until the next write.
   */
  async getOverview(): Promise<GlossaryOverview> {
    if (this.overviewCache) {
      return cloneRecord(this.overviewCache);
    }

    const [contexts, agg] = await Promise.all([
      this.driver.listContexts(),
      this.driver.aggregateEntryStats()
    ]);

    const contextSummaries: GlossaryContextSummary[] = contexts.map((ctx) => {
      const stat = agg.byContext.get(ctx.id);
      return {
        ...ctx,
        termCount: stat?.termCount ?? 0,
        userTermCount: stat?.userTermCount ?? 0,
        autoTermCount: stat?.autoTermCount ?? 0,
        packTermCount: stat?.packTermCount ?? 0,
        languages: stat ? [...stat.languages] : [],
        lastUpdatedAt: Math.max(ctx.updatedAt, stat?.lastUpdatedAt ?? 0)
      };
    });

    contextSummaries.sort(
      (a, b) =>
        b.termCount - a.termCount ||
        b.lastUpdatedAt - a.lastUpdatedAt ||
        a.displayName.localeCompare(b.displayName)
    );

    const overview: GlossaryOverview = {
      contexts: contextSummaries,
      stats: {
        totalTerms: agg.totalTerms,
        contextCount: contextSummaries.length,
        userTerms: agg.userTerms,
        autoTerms: agg.autoTerms,
        packTerms: agg.packTerms,
        languages: [...agg.languages]
      }
    };
    this.overviewCache = overview;
    return cloneRecord(overview);
  }

  /**
   * Database-style lazy paginated query over stored glossary terms.
   * Uses an indexed cursor fast-path for default unfiltered views (O(offset + pageSize)),
   * narrows IndexedDB reads by `by_lang_context` / `by_context` / `by_lang` when filtered,
   * and returns only a single page of rows plus context display names for that page.
   */
  async queryTerms(query: GlossaryTermsQuery = {}): Promise<GlossaryTermsPage> {
    const rawPageSize = Number.isFinite(query.pageSize) ? Math.floor(query.pageSize!) : 25;
    const pageSize = Math.min(200, Math.max(1, rawPageSize || 25));
    const requestedPage =
      Number.isFinite(query.page) && query.page! >= 1 ? Math.floor(query.page!) : 1;

    const contextId = query.contextId?.trim() ?? "";
    const targetLanguage = query.targetLanguage?.trim() ?? "";
    const origin = query.origin ?? "";
    const search = query.search?.trim().toLowerCase() ?? "";
    const sortBy: GlossarySortBy = query.sortBy ?? "updated";
    const sortDir: GlossarySortDir = query.sortDir ?? (sortBy === "updated" ? "desc" : "asc");

    const overview = await this.getOverview();
    const contextById = new Map(overview.contexts.map((c) => [c.id, c]));

    let items: StoredGlossaryEntry[];
    let totalMatching: number;
    let totalPages: number;
    let page: number;

    const canUseUpdatedCursor =
      !contextId && !targetLanguage && !origin && !search && sortBy === "updated";

    if (canUseUpdatedCursor) {
      totalMatching = overview.stats.totalTerms;
      totalPages = Math.max(1, Math.ceil(totalMatching / pageSize));
      page = Math.min(requestedPage, totalPages);
      const offset = (page - 1) * pageSize;
      items =
        totalMatching === 0
          ? []
          : await this.driver.listEntriesByUpdatedCursor({
              direction: sortDir === "asc" ? "next" : "prev",
              offset,
              limit: pageSize
            });
    } else {
      const driverFilter: { targetLanguage?: string; contextId?: string } = {};
      if (targetLanguage) driverFilter.targetLanguage = targetLanguage;
      if (contextId) driverFilter.contextId = contextId;

      const rawEntries = await this.driver.listEntries(
        driverFilter.targetLanguage || driverFilter.contextId ? driverFilter : undefined
      );

      const filtered: StoredGlossaryEntry[] = [];
      for (const entry of rawEntries) {
        if (entry.deleted) continue;
        if (origin && entry.originLayer !== origin) continue;
        if (search) {
          const ctx = contextById.get(entry.contextId);
          const haystackParts = [
            entry.source,
            entry.target,
            entry.canonicalName,
            entry.note,
            entry.learnedFromDomain
          ];
          if (!contextId && ctx) {
            haystackParts.push(ctx.displayName, ctx.canonicalName, ...ctx.aliases);
          }
          const matched = haystackParts.some(
            (part) => typeof part === "string" && part.toLowerCase().includes(search)
          );
          if (!matched) continue;
        }
        filtered.push(entry);
      }

      const dirMul = sortDir === "desc" ? -1 : 1;
      filtered.sort((a, b) => {
        let cmp = 0;
        if (sortBy === "updated") {
          cmp = a.updatedAt - b.updatedAt;
          if (cmp === 0) return a.id.localeCompare(b.id) * dirMul;
          return cmp * dirMul;
        }
        if (sortBy === "source") {
          cmp = a.source.localeCompare(b.source);
          if (cmp !== 0) return cmp * dirMul;
          return b.updatedAt - a.updatedAt;
        }
        if (sortBy === "target") {
          cmp = a.target.localeCompare(b.target);
          if (cmp !== 0) return cmp * dirMul;
          return a.source.localeCompare(b.source);
        }
        const aCtx = contextById.get(a.contextId)?.displayName ?? a.contextId;
        const bCtx = contextById.get(b.contextId)?.displayName ?? b.contextId;
        cmp = aCtx.localeCompare(bCtx);
        if (cmp !== 0) return cmp * dirMul;
        return a.source.localeCompare(b.source);
      });

      totalMatching = filtered.length;
      totalPages = Math.max(1, Math.ceil(totalMatching / pageSize));
      page = Math.min(requestedPage, totalPages);
      const offset = (page - 1) * pageSize;
      items = filtered.slice(offset, offset + pageSize);
    }

    const contextNames: Record<string, string> = {};
    for (const item of items) {
      if (!(item.contextId in contextNames)) {
        contextNames[item.contextId] =
          contextById.get(item.contextId)?.displayName ?? item.contextId;
      }
    }

    return {
      items,
      totalMatching,
      page,
      pageSize,
      totalPages,
      contextNames
    };
  }

  // ---- One-Time Migration & Future Sharing Hooks ----

  /**
   * Idempotent one-time migration of verified legacy domain glossary bundles
   * from `PersistentCache` (`g::v1::domain::*`) into the dedicated `GlossaryStore`.
   */
  async migrateLegacyDomainGlossaries(
    bundles: Array<{ targetLanguage: string; domainSlug: string; entries: GlossaryEntry[] }>
  ): Promise<number> {
    const marker = await this.driver.getMeta(LEGACY_MIGRATION_META_KEY);
    if (marker?.value === true) return 0;

    let migrated = 0;
    for (const bundle of bundles) {
      if (!bundle.domainSlug || !bundle.targetLanguage || bundle.entries.length === 0) continue;
      const result = await this.ingestAutoTerms({
        targetLanguage: bundle.targetLanguage,
        contextId: bundle.domainSlug,
        contextName: humanizeContextSlug(bundle.domainSlug),
        canonicalName: humanizeContextSlug(bundle.domainSlug),
        entries: bundle.entries
      });
      migrated += result.inserted;
    }

    await this.driver.putMeta({
      key: LEGACY_MIGRATION_META_KEY,
      value: true,
      updatedAt: this.nowFn()
    });
    return migrated;
  }

  /**
   * Idempotent one-time reconciliation that aligns pre-existing persistent translation cache
   * entries with already-stored verified/user/pack glossary terms. Uses target-aware matching so
   * already-consistent blocks are preserved, resolves layer precedence (`user > pack > auto`)
   * across contexts, accepts all unique targets at the winning layer (instead of skipping terms
   * with multiple contexts), and includes `canonicalName` aliases.
   */
  async reconcilePersistentCacheOnce(
    invalidateFn: (params: {
      targetLanguage: string;
      terms: string[];
      expectedTargetsByTerm: Record<string, string | string[]>;
    }) => Promise<number>
  ): Promise<number> {
    const marker = await this.driver.getMeta(CACHE_RECONCILE_META_KEY);
    if (marker?.value === true) return 0;

    const allEntries = await this.driver.listEntries();
    interface ReconcileBucket {
      source: string;
      maxLayerRank: number;
      targets: Map<string, string>; // normTarget -> original target string
    }
    const byLang = new Map<string, Map<string, ReconcileBucket>>();

    const registerCandidate = (
      targetLanguage: string,
      term: string,
      entry: StoredGlossaryEntry
    ): void => {
      const cleaned = term.trim();
      if (!cleaned) return;
      const key = cleaned.toLowerCase();
      const target = entry.target.trim();
      const normTarget = target.toLowerCase();
      if (!normTarget) return;

      let langMap = byLang.get(targetLanguage);
      if (!langMap) {
        langMap = new Map();
        byLang.set(targetLanguage, langMap);
      }

      const layerRank = ORIGIN_LAYER_RANK[entry.originLayer];
      const existing = langMap.get(key);
      if (!existing) {
        langMap.set(key, {
          source: cleaned,
          maxLayerRank: layerRank,
          targets: new Map([[normTarget, target]])
        });
        return;
      }

      if (layerRank > existing.maxLayerRank) {
        // Higher-precedence layer (e.g. user > pack > auto) supersedes lower-layer targets
        existing.source = cleaned;
        existing.maxLayerRank = layerRank;
        existing.targets = new Map([[normTarget, target]]);
      } else if (layerRank === existing.maxLayerRank) {
        existing.targets.set(normTarget, target);
      }
    };

    for (const entry of allEntries) {
      if (entry.deleted) continue;
      if (entry.originLayer === "auto" && !entry.verified) continue;
      registerCandidate(entry.targetLanguage, entry.source, entry);
      if (entry.canonicalName && entry.normCanonical !== entry.normSource) {
        registerCandidate(entry.targetLanguage, entry.canonicalName, entry);
      }
    }

    let removedTotal = 0;
    for (const [targetLanguage, entriesMap] of byLang) {
      const terms: string[] = [];
      const expectedTargetsByTerm: Record<string, string | string[]> = {};
      for (const [key, bucket] of entriesMap.entries()) {
        const targetList = Array.from(bucket.targets.values());
        if (targetList.length === 0) continue;
        terms.push(bucket.source);
        expectedTargetsByTerm[key] = targetList.length === 1 ? targetList[0]! : targetList;
      }
      if (terms.length === 0) continue;
      removedTotal += await invalidateFn({
        targetLanguage,
        terms,
        expectedTargetsByTerm
      });
    }

    await this.driver.putMeta({
      key: CACHE_RECONCILE_META_KEY,
      value: true,
      updatedAt: this.nowFn()
    });
    return removedTotal;
  }

  /**
   * Future-proof open-format patch serializer for a single context + target language.
   * Strips local-only browsing provenance (`learnedFromDomain`) and tombstones.
   */
  async serializeContextPatch(
    contextId: string,
    targetLanguage: string
  ): Promise<GlossaryPatchDocument | null> {
    const context = await this.driver.getContext(contextId);
    if (!context) return null;

    const entries = (await this.driver.listEntries({ targetLanguage, contextId }))
      .filter((e) => !e.deleted)
      .sort((a, b) => a.normSource.localeCompare(b.normSource));

    return {
      schemaVersion: 1,
      targetLanguage,
      context: {
        id: context.id,
        displayName: context.displayName,
        ...(context.canonicalName ? { canonicalName: context.canonicalName } : {}),
        aliases: [...context.aliases],
        ...(context.broadCategory ? { broadCategory: context.broadCategory } : {}),
        ...(context.wikidataId ? { wikidataId: context.wikidataId } : {})
      },
      entries: entries.map((e) => ({
        source: e.source,
        target: e.target,
        ...(e.canonicalName ? { canonicalName: e.canonicalName } : {}),
        ...(e.entityType ? { entityType: e.entityType } : {}),
        ...(e.note ? { note: e.note } : {}),
        sourceType: e.sourceType,
        ...(e.sourceUrl ? { sourceUrl: e.sourceUrl } : {}),
        ...(e.wikidataId ? { wikidataId: e.wikidataId } : {})
      }))
    };
  }

  // ---- Reserved Pack Metadata Hooks ----

  async listPacks(): Promise<GlossaryPackRecord[]> {
    return this.driver.listPacks();
  }

  async putPack(pack: GlossaryPackRecord): Promise<void> {
    await this.driver.putPack(pack);
  }

  async deletePack(packId: string): Promise<void> {
    await this.driver.deletePack(packId);
  }
}

let sharedGlossaryStore: GlossaryStore | null = null;

export function getGlossaryStore(): GlossaryStore {
  if (!sharedGlossaryStore) {
    sharedGlossaryStore = new GlossaryStore();
  }
  return sharedGlossaryStore;
}
