export interface RouteSignature {
  origin: string;
  pathname: string;
  contentQuery: string;
  normalizedKey: string;
}

export type UrlChangeKind = "same" | "minor" | "route-changed";

/**
 * Query parameters that typically identify a distinct document/entity on an SPA
 * even when `pathname` remains unchanged (e.g. YouTube `?v=`, search `?q=`,
 * forums/docs `?id=` / `?topic=` / `?thread=`).
 */
const CONTENT_QUERY_KEYS = new Set([
  "v",
  "q",
  "query",
  "search",
  "s",
  "id",
  "article",
  "post",
  "p",
  "slug",
  "doc",
  "topic",
  "thread",
  "issue",
  "pr",
  "file",
  "path",
  "page_id",
  "item",
  "watch",
  "list",
  "channel",
  "room",
  "view",
  "section",
  "book",
  "chapter",
  "entry",
  "title"
]);

export const LOCAL_FILE_CACHE_DOMAIN = "file://";

export function extractOriginSafe(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.origin && parsed.origin !== "null") {
      return parsed.origin;
    }
    return `${parsed.protocol}//${parsed.hostname || "local"}`;
  } catch {
    return "unknown";
  }
}

/**
 * Extracts a normalized site/domain identifier (e.g. `github.com`, `localhost:3000`,
 * `[::1]:8080`, or `file://`) from a full URL or origin string.
 */
export function extractDomainFromUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === LOCAL_FILE_CACHE_DOMAIN) {
    return LOCAL_FILE_CACHE_DOMAIN;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "file:") {
      return LOCAL_FILE_CACHE_DOMAIN;
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.host ? parsed.host.toLowerCase() : null;
    }
    return null;
  } catch {
    return null;
  }
}

export function normalizeCacheDomain(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  if (/^(?:https?|file):\/\//i.test(trimmed)) {
    return extractDomainFromUrl(trimmed) ?? "";
  }
  return trimmed.replace(/\/+$/, "").toLowerCase();
}

const INDEXED_DB_PREFIX_RE = /^(?:[rubg]::v\d+::|c::)/;

/**
 * Extracts the normalized cache domain from either an IndexedDB cache key
 * (`r::v1::...`, `u::v1::...`, `b::v1::...`, `g::v1::...`, `c::...`) or a
 * session-storage scope key (`<routeOrOrigin>::<lang>...`).
 */
export function extractDomainFromCacheKey(key: string): string | null {
  if (!key) return null;
  const rest = key.replace(INDEXED_DB_PREFIX_RE, "");
  let sep = -1;
  if (/^https?:\/\/\[/i.test(rest)) {
    const bracketEnd = rest.indexOf("]");
    sep = bracketEnd >= 0 ? rest.indexOf("::", bracketEnd + 1) : rest.indexOf("::");
  } else {
    sep = rest.indexOf("::");
  }
  const urlPart = sep >= 0 ? rest.slice(0, sep) : rest;
  return extractDomainFromUrl(urlPart);
}

export function extractRouteSignature(rawUrl: string): RouteSignature {
  try {
    const parsed = new URL(rawUrl);
    const origin =
      parsed.origin && parsed.origin !== "null"
        ? parsed.origin
        : `${parsed.protocol}//${parsed.hostname || "local"}`;
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";

    const entries: Array<[string, string]> = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      const lower = k.toLowerCase();
      if (CONTENT_QUERY_KEYS.has(lower)) {
        entries.push([lower, v]);
      }
    }
    entries.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const contentQuery = entries.map(([k, v]) => `${k}=${v}`).join("&");
    const normalizedKey = contentQuery
      ? `${origin}${pathname}?${contentQuery}`
      : `${origin}${pathname}`;

    return { origin, pathname, contentQuery, normalizedKey };
  } catch {
    const clean = rawUrl.split("#")[0] ?? rawUrl;
    return {
      origin: "unknown",
      pathname: clean,
      contentQuery: "",
      normalizedKey: clean
    };
  }
}

/**
 * Classifies how a URL transition affects page translation context:
 * - "same": identical href
 * - "minor": only `#hash` or non-content query params changed (e.g. utm_*, sort, tab, page)
 *            -> reuse existing TranslationBrief, only translate any incremental DOM
 * - "route-changed": origin, pathname, or content-identifying query changed
 *            -> abort old route requests, wait for new DOM, and reload/reuse context brief
 */
export function classifyUrlChange(prevUrl: string, nextUrl: string): UrlChangeKind {
  if (prevUrl === nextUrl) return "same";
  const prev = extractRouteSignature(prevUrl);
  const next = extractRouteSignature(nextUrl);
  if (
    prev.origin === next.origin &&
    prev.pathname === next.pathname &&
    prev.contentQuery === next.contentQuery
  ) {
    return "minor";
  }
  return "route-changed";
}
