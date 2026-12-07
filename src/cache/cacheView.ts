import type { DomainCacheSummary, TranslationStyle } from "../shared/types.js";
import { LOCAL_FILE_CACHE_DOMAIN } from "../shared/urlRoute.js";

export type SiteSortKey = "size" | "recent" | "domain";

export const DEFAULT_VISIBLE_SITES = 100;
export const SITES_PAGE_STEP = 100;

export const CANONICAL_STYLE_ORDER: readonly TranslationStyle[] = [
  "balanced",
  "professional",
  "casual",
  "humorous"
];

export interface FilterDomainsOptions {
  query: string;
  style: TranslationStyle | "";
  sort: SiteSortKey;
  localFilesLabel?: string;
}

export interface VisibleDomainsSlice {
  visible: DomainCacheSummary[];
  shown: number;
  total: number;
  remaining: number;
  hasMore: boolean;
}

export function formatDomainLabel(domain: string, localFilesLabel: string): string {
  return domain === LOCAL_FILE_CACHE_DOMAIN ? localFilesLabel : domain;
}

export function getDomainPageCount(item: DomainCacheSummary): number {
  return Math.max(item.routeBundleCount, item.briefCount);
}

export function getAvailableStyles(domains: readonly DomainCacheSummary[]): TranslationStyle[] {
  const present = new Set<TranslationStyle>();
  for (const item of domains) {
    for (const style of item.styles) {
      present.add(style);
    }
  }
  return CANONICAL_STYLE_ORDER.filter((style) => present.has(style));
}

export function filterAndSortDomains(
  domains: readonly DomainCacheSummary[],
  options: FilterDomainsOptions
): DomainCacheSummary[] {
  const normalizedQuery = options.query.trim().toLowerCase();
  const localLabelLower = (options.localFilesLabel ?? "").trim().toLowerCase();

  const filtered = domains.filter((item) => {
    if (options.style && !item.styles.includes(options.style)) {
      return false;
    }
    if (!normalizedQuery) return true;
    if (item.domain.toLowerCase().includes(normalizedQuery)) return true;
    if (
      item.domain === LOCAL_FILE_CACHE_DOMAIN &&
      localLabelLower &&
      localLabelLower.includes(normalizedQuery)
    ) {
      return true;
    }
    return false;
  });

  return filtered.sort((a, b) => {
    switch (options.sort) {
      case "recent":
        return (
          b.lastUsedAt - a.lastUsedAt ||
          b.totalBytes - a.totalBytes ||
          a.domain.localeCompare(b.domain)
        );
      case "domain":
        return a.domain.localeCompare(b.domain) || b.totalBytes - a.totalBytes;
      case "size":
      default:
        return (
          b.totalBytes - a.totalBytes ||
          b.lastUsedAt - a.lastUsedAt ||
          a.domain.localeCompare(b.domain)
        );
    }
  });
}

export function sliceVisibleDomains(
  domains: readonly DomainCacheSummary[],
  visibleLimit: number
): VisibleDomainsSlice {
  const total = domains.length;
  const safeLimit = Math.max(1, Math.floor(visibleLimit));
  const shown = Math.min(total, safeLimit);
  const visible = domains.slice(0, shown);
  const remaining = Math.max(0, total - shown);
  return {
    visible,
    shown,
    total,
    remaining,
    hasMore: remaining > 0
  };
}
