import { getTargetLanguage } from "../shared/languages.js";

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  source: "duckduckgo" | "wikipedia";
}

export interface OfficialTermMatch {
  source: "wikidata" | "wikipedia";
  sourceLabel: string;
  targetLabel?: string;
  aliases?: string[];
  description?: string;
}

const SEARCH_TIMEOUT_MS = 6000;

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'");
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function unwrapDuckDuckGoUrl(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref).trim();
  const normalized = decoded.startsWith("//") ? `https:${decoded}` : decoded;
  try {
    const parsed = new URL(normalized, "https://duckduckgo.com");
    const uddg = parsed.searchParams.get("uddg");
    return uddg || parsed.toString();
  } catch {
    return normalized;
  }
}

export function parseDuckDuckGoHtml(html: string, maxResults = 6): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const linkRegex = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const matches = Array.from(html.matchAll(linkRegex));

  for (let i = 0; i < matches.length && results.length < maxResults; i++) {
    const match = matches[i]!;
    const nextStart = matches[i + 1]?.index ?? html.length;
    const block = html.slice(match.index ?? 0, nextStart);

    const url = unwrapDuckDuckGoUrl(match[1] ?? "");
    const title = stripTags(match[2] ?? "");
    if (!title || !url) continue;
    if (/duckduckgo\.com\/y\.js|[?&]ad_domain=/i.test(url)) continue;

    const snippetMatch = block.match(
      /<(?:a|div|span)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i
    );
    const snippet = snippetMatch ? stripTags(snippetMatch[1] ?? "") : "";

    results.push({
      title,
      url,
      snippet,
      source: "duckduckgo"
    });
  }

  return results;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onParentAbort = () => controller.abort();
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    return await fetchImpl(url, {
      ...init,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

function normalizeWikiSourceLang(langHint?: string): string {
  const cleaned = (langHint || "en").toLowerCase().split("-")[0] || "en";
  return /^[a-z]{2,3}$/.test(cleaned) ? cleaned : "en";
}

async function lookupWikidataTerm(
  query: string,
  targetLanguageCode: string,
  sourceLang: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<OfficialTermMatch[]> {
  const targetLang = getTargetLanguage(targetLanguageCode);
  const searchUrl = new URL("https://www.wikidata.org/w/api.php");
  searchUrl.searchParams.set("action", "wbsearchentities");
  searchUrl.searchParams.set("search", query);
  searchUrl.searchParams.set("language", sourceLang);
  searchUrl.searchParams.set("limit", "3");
  searchUrl.searchParams.set("format", "json");

  const searchRes = await fetchWithTimeout(
    searchUrl.toString(),
    { headers: { Accept: "application/json" } },
    SEARCH_TIMEOUT_MS,
    signal,
    fetchImpl
  );
  if (!searchRes.ok) return [];

  const searchJson = (await searchRes.json()) as {
    search?: Array<{ id?: string; label?: string; description?: string }>;
  };
  const ids = (searchJson.search ?? []).map((item) => item.id).filter(Boolean) as string[];
  if (ids.length === 0) return [];

  const langSet = Array.from(new Set([...targetLang.wikidataCodes, sourceLang, "en"]));
  const entityUrl = new URL("https://www.wikidata.org/w/api.php");
  entityUrl.searchParams.set("action", "wbgetentities");
  entityUrl.searchParams.set("ids", ids.join("|"));
  entityUrl.searchParams.set("props", "labels|aliases|descriptions");
  entityUrl.searchParams.set("languages", langSet.join("|"));
  entityUrl.searchParams.set("format", "json");

  const entityRes = await fetchWithTimeout(
    entityUrl.toString(),
    { headers: { Accept: "application/json" } },
    SEARCH_TIMEOUT_MS,
    signal,
    fetchImpl
  );
  if (!entityRes.ok) return [];

  const entityJson = (await entityRes.json()) as {
    entities?: Record<
      string,
      {
        labels?: Record<string, { value: string }>;
        aliases?: Record<string, Array<{ value: string }>>;
        descriptions?: Record<string, { value: string }>;
      }
    >;
  };

  const matches: OfficialTermMatch[] = [];
  for (const id of ids) {
    const entity = entityJson.entities?.[id];
    if (!entity) continue;

    const sourceLabel =
      entity.labels?.[sourceLang]?.value || entity.labels?.en?.value || query;

    let targetLabel: string | undefined;
    const aliases = new Set<string>();
    for (const code of targetLang.wikidataCodes) {
      if (!targetLabel && entity.labels?.[code]?.value) {
        targetLabel = entity.labels[code]!.value;
      }
      for (const alias of entity.aliases?.[code] ?? []) {
        if (alias.value && alias.value !== targetLabel) {
          aliases.add(alias.value);
        }
      }
    }

    const description =
      targetLang.wikidataCodes
        .map((code) => entity.descriptions?.[code]?.value)
        .find(Boolean) ||
      entity.descriptions?.en?.value ||
      entity.descriptions?.[sourceLang]?.value;

    if (targetLabel || description) {
      matches.push({
        source: "wikidata",
        sourceLabel,
        targetLabel,
        aliases: aliases.size > 0 ? Array.from(aliases).slice(0, 4) : undefined,
        description
      });
    }
  }

  return matches;
}

async function lookupWikipediaTerm(
  query: string,
  targetLanguageCode: string,
  sourceLang: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<OfficialTermMatch[]> {
  const targetLang = getTargetLanguage(targetLanguageCode);
  const apiUrl = new URL(`https://${sourceLang}.wikipedia.org/w/api.php`);
  apiUrl.searchParams.set("action", "query");
  apiUrl.searchParams.set("generator", "search");
  apiUrl.searchParams.set("gsrsearch", query);
  apiUrl.searchParams.set("gsrlimit", "3");
  apiUrl.searchParams.set("prop", "langlinks|extracts");
  apiUrl.searchParams.set("lllang", targetLang.wikiCode);
  apiUrl.searchParams.set("lllimit", "5");
  apiUrl.searchParams.set("exintro", "1");
  apiUrl.searchParams.set("explaintext", "1");
  apiUrl.searchParams.set("exchars", "220");
  apiUrl.searchParams.set("format", "json");

  const res = await fetchWithTimeout(
    apiUrl.toString(),
    { headers: { Accept: "application/json" } },
    SEARCH_TIMEOUT_MS,
    signal,
    fetchImpl
  );
  if (!res.ok) return [];

  const json = (await res.json()) as {
    query?: {
      pages?: Record<
        string,
        {
          index?: number;
          title?: string;
          extract?: string;
          langlinks?: Array<{ lang: string; "*": string }>;
        }
      >;
    };
  };

  const pages = Object.values(json.query?.pages ?? {}).sort(
    (a, b) => (a.index ?? 99) - (b.index ?? 99)
  );

  const results: OfficialTermMatch[] = [];
  for (const page of pages) {
    if (!page.title) continue;
    let targetLabel = page.langlinks?.[0]?.["*"];

    // Convert Simplified/Traditional Chinese article title via zh.wikipedia variant if applicable
    if (
      targetLabel &&
      (targetLanguageCode === "zh-CN" || targetLanguageCode === "zh-TW")
    ) {
      const converted = await fetchZhVariantTitle(
        targetLabel,
        targetLanguageCode === "zh-CN" ? "zh-cn" : "zh-tw",
        signal,
        fetchImpl
      );
      if (converted) targetLabel = converted;
    }

    results.push({
      source: "wikipedia",
      sourceLabel: page.title,
      targetLabel,
      description: page.extract?.replace(/\s+/g, " ").trim()
    });
  }

  return results;
}

async function fetchZhVariantTitle(
  zhTitle: string,
  variant: "zh-cn" | "zh-tw",
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<string | null> {
  try {
    const url = new URL("https://zh.wikipedia.org/w/api.php");
    url.searchParams.set("action", "parse");
    url.searchParams.set("page", zhTitle);
    url.searchParams.set("prop", "displaytitle");
    url.searchParams.set("variant", variant);
    url.searchParams.set("format", "json");
    const res = await fetchWithTimeout(
      url.toString(),
      { headers: { Accept: "application/json" } },
      3500,
      signal,
      fetchImpl
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { parse?: { displaytitle?: string } };
    const display = data.parse?.displaytitle ? stripTags(data.parse.displaytitle) : "";
    return display || null;
  } catch {
    return null;
  }
}

export async function lookupOfficialTerm(
  query: string,
  targetLanguageCode: string,
  sourceLangHint?: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<OfficialTermMatch[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const sourceLang = normalizeWikiSourceLang(sourceLangHint);

  const [wdResult, wpResult] = await Promise.allSettled([
    lookupWikidataTerm(trimmed, targetLanguageCode, sourceLang, signal, fetchImpl),
    lookupWikipediaTerm(trimmed, targetLanguageCode, sourceLang, signal, fetchImpl)
  ]);

  const combined: OfficialTermMatch[] = [];
  if (wdResult.status === "fulfilled") combined.push(...wdResult.value);
  if (wpResult.status === "fulfilled") combined.push(...wpResult.value);
  return combined.slice(0, 6);
}

async function searchWikipediaSnippets(
  query: string,
  wikiLang: string,
  maxResults: number,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<WebSearchResult[]> {
  const url = new URL(`https://${wikiLang}.wikipedia.org/w/api.php`);
  url.searchParams.set("action", "query");
  url.searchParams.set("list", "search");
  url.searchParams.set("srsearch", query);
  url.searchParams.set("srlimit", String(maxResults));
  url.searchParams.set("format", "json");

  const res = await fetchWithTimeout(
    url.toString(),
    { headers: { Accept: "application/json" } },
    SEARCH_TIMEOUT_MS,
    signal,
    fetchImpl
  );
  if (!res.ok) return [];

  const json = (await res.json()) as {
    query?: { search?: Array<{ title?: string; snippet?: string }> };
  };

  return (json.query?.search ?? [])
    .filter((item) => Boolean(item.title))
    .map((item) => ({
      title: item.title!,
      url: `https://${wikiLang}.wikipedia.org/wiki/${encodeURIComponent(item.title!.replace(/ /g, "_"))}`,
      snippet: stripTags(item.snippet ?? ""),
      source: "wikipedia" as const
    }));
}

export async function searchWeb(
  query: string,
  options: {
    targetLanguageCode?: string;
    maxResults?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<WebSearchResult[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const maxResults = options.maxResults ?? 6;
  const fetchImpl = options.fetchImpl ?? fetch;

  try {
    const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(trimmed)}`;
    const res = await fetchWithTimeout(
      ddgUrl,
      {
        method: "GET",
        headers: {
          Accept: "text/html,application/xhtml+xml"
        }
      },
      SEARCH_TIMEOUT_MS,
      options.signal,
      fetchImpl
    );

    if (res.ok) {
      const html = await res.text();
      if (!/anomaly\.js|challenge-form/i.test(html)) {
        const parsed = parseDuckDuckGoHtml(html, maxResults);
        if (parsed.length > 0) {
          return parsed;
        }
      }
    }
  } catch {
    // Fall back cleanly to Wikipedia search below
  }

  // Fallback to Wikipedia search (both target language and English)
  const targetLang = getTargetLanguage(options.targetLanguageCode);
  const langs = Array.from(new Set([targetLang.wikiCode, "en"]));
  const settled = await Promise.allSettled(
    langs.map((lang) =>
      searchWikipediaSnippets(trimmed, lang, Math.ceil(maxResults / langs.length), options.signal, fetchImpl)
    )
  );

  const fallback: WebSearchResult[] = [];
  for (const item of settled) {
    if (item.status === "fulfilled") {
      fallback.push(...item.value);
    }
  }
  return fallback.slice(0, maxResults);
}
