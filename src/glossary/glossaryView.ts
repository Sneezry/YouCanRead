import type {
  GlossaryContextSummary,
  GlossaryOriginLayer,
  GlossarySortBy,
  GlossarySortDir
} from "../shared/types.js";

export type GlossaryOriginFilter = "" | GlossaryOriginLayer;

export const DEFAULT_GLOSSARY_PAGE_SIZE = 25;
export const GLOSSARY_PAGE_SIZE_OPTIONS = [25, 50, 100] as const;
export const DEFAULT_CONTEXT_PICKER_LIMIT = 30;
export const CONTEXT_PICKER_STEP = 30;

export interface GlossaryQueryState {
  search: string;
  contextId: string;
  targetLanguage: string;
  origin: GlossaryOriginFilter;
  sortBy: GlossarySortBy;
  sortDir: GlossarySortDir;
  page: number;
  pageSize: number;
}

export interface GlossaryPageRange {
  page: number;
  totalPages: number;
  start: number;
  end: number;
  total: number;
  hasPrev: boolean;
  hasNext: boolean;
}

export interface ContextListSlice {
  visible: GlossaryContextSummary[];
  total: number;
  remaining: number;
  hasMore: boolean;
}

export function createDefaultGlossaryQueryState(): GlossaryQueryState {
  return {
    search: "",
    contextId: "",
    targetLanguage: "",
    origin: "",
    sortBy: "updated",
    sortDir: "desc",
    page: 1,
    pageSize: DEFAULT_GLOSSARY_PAGE_SIZE
  };
}

export function hasActiveToolbarFilters(
  state: Pick<GlossaryQueryState, "search" | "targetLanguage" | "origin">
): boolean {
  return Boolean(state.search.trim() || state.targetLanguage || state.origin);
}

export function sortGlossaryContexts(
  contexts: readonly GlossaryContextSummary[]
): GlossaryContextSummary[] {
  return [...contexts].sort(
    (a, b) =>
      b.termCount - a.termCount ||
      b.lastUpdatedAt - a.lastUpdatedAt ||
      a.displayName.localeCompare(b.displayName)
  );
}

export function filterGlossaryContexts(
  contexts: readonly GlossaryContextSummary[],
  rawQuery: string
): GlossaryContextSummary[] {
  const sorted = sortGlossaryContexts(contexts);
  const query = rawQuery.trim().toLowerCase();
  if (!query) return sorted;

  return sorted.filter((ctx) => {
    if (ctx.displayName.toLowerCase().includes(query)) return true;
    if (ctx.canonicalName?.toLowerCase().includes(query)) return true;
    if (ctx.id.toLowerCase().includes(query)) return true;
    return ctx.aliases.some((alias) => alias.toLowerCase().includes(query));
  });
}

/**
 * Lazily slices context picker options while keeping the currently selected
 * context visible even if it sits beyond the current slice limit.
 */
export function sliceContextList(
  contexts: readonly GlossaryContextSummary[],
  limit: number,
  activeContextId?: string
): ContextListSlice {
  const total = contexts.length;
  const safeLimit = Math.max(1, Math.floor(limit));
  if (total <= safeLimit) {
    return {
      visible: [...contexts],
      total,
      remaining: 0,
      hasMore: false
    };
  }

  const visible = contexts.slice(0, safeLimit);
  if (activeContextId && !visible.some((ctx) => ctx.id === activeContextId)) {
    const active = contexts.find((ctx) => ctx.id === activeContextId);
    if (active) {
      visible.push(active);
    }
  }

  const remaining = Math.max(0, total - visible.length);
  return {
    visible,
    total,
    remaining,
    hasMore: remaining > 0
  };
}

export function computePageRange(
  page: number,
  pageSize: number,
  total: number
): GlossaryPageRange {
  const safeTotal = Math.max(0, Math.floor(total));
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const totalPages = Math.max(1, Math.ceil(safeTotal / safePageSize));
  const safePage = Math.min(Math.max(1, Math.floor(page || 1)), totalPages);

  if (safeTotal === 0) {
    return {
      page: 1,
      totalPages: 1,
      start: 0,
      end: 0,
      total: 0,
      hasPrev: false,
      hasNext: false
    };
  }

  const start = (safePage - 1) * safePageSize + 1;
  const end = Math.min(safeTotal, safePage * safePageSize);
  return {
    page: safePage,
    totalPages,
    start,
    end,
    total: safeTotal,
    hasPrev: safePage > 1,
    hasNext: safePage < totalPages
  };
}

export function getDefaultSortDir(sortBy: GlossarySortBy): GlossarySortDir {
  return sortBy === "updated" ? "desc" : "asc";
}

export function toggleColumnSort(
  currentBy: GlossarySortBy,
  currentDir: GlossarySortDir,
  clickedBy: GlossarySortBy
): { sortBy: GlossarySortBy; sortDir: GlossarySortDir } {
  if (currentBy === clickedBy) {
    return {
      sortBy: clickedBy,
      sortDir: currentDir === "asc" ? "desc" : "asc"
    };
  }
  return {
    sortBy: clickedBy,
    sortDir: getDefaultSortDir(clickedBy)
  };
}

export function parseInitialGlossaryParams(search: string): {
  contextId: string;
  query: string;
} {
  try {
    const params = new URLSearchParams(search);
    return {
      contextId: params.get("context")?.trim() ?? "",
      query: params.get("q")?.trim() ?? ""
    };
  } catch {
    return { contextId: "", query: "" };
  }
}
