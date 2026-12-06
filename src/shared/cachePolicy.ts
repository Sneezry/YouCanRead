import type { TextBlockRole } from "./types.js";

/**
 * User-selectable persistent cache size limits (MB).
 * Cached translations are retained as long as usage stays within the chosen cap;
 * oldest unused entries are evicted via LRU only when the cap is exceeded.
 * Upper bound is capped at 200 MB to avoid excessive IndexedDB/LevelDB background
 * compaction overhead in the MV3 Service Worker.
 */
export const CACHE_SIZE_PRESETS_MB = [0, 10, 25, 50, 100, 200] as const;
export type CacheSizePresetMb = (typeof CACHE_SIZE_PRESETS_MB)[number];
export const DEFAULT_CACHE_MAX_SIZE_MB = 50;
export const MIN_CACHE_MAX_SIZE_MB = 0;
export const MAX_CACHE_MAX_SIZE_MB = 200;

export const MAX_CONTENT_SOURCE_CHARS = 2400;
export const MAX_CONTENT_TRANSLATED_CHARS = 3600;
export const MIN_CONTENT_INDEX_CHARS = 40;
export const MIN_CONTENT_INDEX_WORDS = 6;
export const MIN_CONTENT_INDEX_CJK_CHARS = 20;

const SLOT_TAG_STRIP_RE = /<\/?t\d+>/g;
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;

export function normalizeCacheMaxSizeMb(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_CACHE_MAX_SIZE_MB;
  }
  const rounded = Math.round(value);
  if (rounded <= MIN_CACHE_MAX_SIZE_MB) return 0;
  if (rounded >= MAX_CACHE_MAX_SIZE_MB) return MAX_CACHE_MAX_SIZE_MB;
  return rounded;
}

export function normalizeContentSource(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function isEligibleForContentIndex(item: {
  source: string;
  translated?: string;
  role: TextBlockRole;
}): boolean {
  if (item.role === "placeholder") return false;
  const source = normalizeContentSource(item.source);
  if (source.length === 0 || source.length > MAX_CONTENT_SOURCE_CHARS) {
    return false;
  }
  if (item.translated !== undefined) {
    const translated = item.translated.trim();
    if (!translated || translated.length > MAX_CONTENT_TRANSLATED_CHARS) {
      return false;
    }
  }

  const plain = source.replace(SLOT_TAG_STRIP_RE, " ").replace(/\s+/g, " ").trim();
  const cjkMatches = plain.match(CJK_CHAR_RE);
  if (cjkMatches && cjkMatches.length >= MIN_CONTENT_INDEX_CJK_CHARS) {
    return true;
  }

  if (plain.length < MIN_CONTENT_INDEX_CHARS) return false;
  const wordCount = plain.split(/\s+/).filter(Boolean).length;
  return wordCount >= MIN_CONTENT_INDEX_WORDS;
}
