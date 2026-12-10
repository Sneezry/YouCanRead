import { getTargetLanguage } from "../shared/languages.js";

export type SearchSourceTier = "official" | "wiki" | "reference" | "community" | "web";

export type WebSearchSource = "firecrawl" | "parallel" | "exa" | "duckduckgo" | "wikipedia";

export type SearchProviderId = "firecrawl" | "parallel" | "exa" | "duckduckgo";

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  source?: WebSearchSource;
  domain?: string;
  sourceTier?: SearchSourceTier;
}

export interface OfficialTermMatch {
  source: "wikidata" | "wikipedia";
  sourceLabel: string;
  targetLabel?: string;
  aliases?: string[];
  description?: string;
  qid?: string;
  url?: string;
}

const SEARCH_TIMEOUT_MS = 6000;
const MCP_SEARCH_TIMEOUT_MS = 7500;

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
        description,
        qid: id,
        url: `https://www.wikidata.org/wiki/${encodeURIComponent(id)}`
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
          langlinks?: Array<{ lang: string; "*"?: string; title?: string }>;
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
    const firstLangLink = page.langlinks?.[0];
    let targetLabel = firstLangLink?.["*"] || firstLangLink?.title;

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

    const wikiUrl = targetLabel
      ? `https://${targetLang.wikiCode}.wikipedia.org/wiki/${encodeURIComponent(targetLabel.replace(/ /g, "_"))}`
      : `https://${sourceLang}.wikipedia.org/wiki/${encodeURIComponent(page.title.replace(/ /g, "_"))}`;

    results.push({
      source: "wikipedia",
      sourceLabel: page.title,
      targetLabel,
      description: page.extract?.replace(/\s+/g, " ").trim(),
      url: wikiUrl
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

function scoreContextMatch(text: string, contextHint?: string): number {
  if (!contextHint?.trim()) return 0;
  const lowerText = text.toLowerCase();
  const tokens = contextHint
    .toLowerCase()
    .split(/[^a-z0-9\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/)
    .filter((t) => t.length >= 2);
  let score = 0;
  for (const token of tokens) {
    if (lowerText.includes(token)) score += 1;
  }
  return score;
}

export async function lookupOfficialTerm(
  query: string,
  targetLanguageCode: string,
  sourceLangHint?: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  contextHint?: string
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

  if (combined.length > 1) {
    const scored = combined.map((match, idx) => {
      const blob = `${match.sourceLabel} ${match.targetLabel ?? ""} ${match.description ?? ""} ${(match.aliases ?? []).join(" ")}`;
      const ctxScore = scoreContextMatch(blob, contextHint);
      const hasTargetBonus = match.targetLabel ? 2 : 0;
      return { match, idx, score: ctxScore * 3 + hasTargetBonus };
    });
    scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    return scored.slice(0, 6).map((s) => s.match);
  }

  return combined.slice(0, 6);
}

const KNOWN_OFFICIAL_DOMAIN_RE =
  /(?:^|\.)(?:blizzard\.(?:com|cn)|worldofwarcraft\.blizzard\.com|nintendo\.(?:com|co\.jp|com\.hk)|playstation\.com|xbox\.com|steampowered\.com|hoyoverse\.com|leagueoflegends\.com|dota2\.com|finalfantasyxiv\.com|square-enix\.com|capcom\.com|fromsoftware\.jp|developer\.mozilla\.org|react\.dev|vuejs\.org|typescriptlang\.org|nextjs\.org|rust-lang\.org|python\.org|kubernetes\.io|learn\.microsoft\.com|developer\.apple\.com|developer\.android\.com|go\.dev|github\.com|w3\.org|rfc-editor\.org)$/i;

const KNOWN_WIKI_DOMAIN_RE =
  /(?:^|\.)(?:wikipedia\.org|wikidata\.org|fandom\.com|wiki\.gg|fextralife\.com|huijiwiki\.com|moegirl\.org\.cn|wiki\.biligame\.com|liquipedia\.net|poewiki\.net|prts\.wiki|wowhead\.com|icy-veins\.com|maxroll\.gg|poedb\.tw)$/i;

const KNOWN_COMMUNITY_DOMAIN_RE =
  /(?:^|\.)(?:reddit\.com|nga\.cn|bbs\.nga\.cn|ngabbs\.com|tieba\.baidu\.com|zhihu\.com|gamer\.com\.tw|ptt\.cc|news\.ycombinator\.com|stackoverflow\.com|x\.com|twitter\.com|youtube\.com|bilibili\.com)$/i;

const KNOWN_REFERENCE_DOMAIN_RE =
  /(?:^|\.)(?:ign\.com|pcgamer\.com|eurogamer\.net|gematsu\.com|famitsu\.com|4gamer\.net|gcores\.com|gamersky\.com|3dmgame\.com|chuapp\.com|baike\.baidu\.com|mmo-champion\.com)$/i;

function hostnameMatchesDomain(hostname: string, candidate: string): boolean {
  const host = hostname.toLowerCase().replace(/^www\./, "");
  const cand = candidate.toLowerCase().replace(/^www\./, "").trim();
  if (!cand) return false;
  return host === cand || host.endsWith(`.${cand}`);
}

export function classifySearchResultSource(
  rawUrl: string,
  preferredDomains: string[] = []
): { domain: string; sourceTier: SearchSourceTier } {
  let host = "";
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return { domain: "", sourceTier: "web" };
  }

  if (preferredDomains.some((d) => hostnameMatchesDomain(host, d))) {
    // Preferred domains can include both official sites and specialized wikis
    const isWikiPreferred = KNOWN_WIKI_DOMAIN_RE.test(host) && !KNOWN_OFFICIAL_DOMAIN_RE.test(host);
    return { domain: host, sourceTier: isWikiPreferred ? "wiki" : "official" };
  }
  if (KNOWN_OFFICIAL_DOMAIN_RE.test(host)) {
    return { domain: host, sourceTier: "official" };
  }
  if (KNOWN_WIKI_DOMAIN_RE.test(host)) {
    return { domain: host, sourceTier: "wiki" };
  }
  if (KNOWN_REFERENCE_DOMAIN_RE.test(host)) {
    return { domain: host, sourceTier: "reference" };
  }
  if (KNOWN_COMMUNITY_DOMAIN_RE.test(host)) {
    return { domain: host, sourceTier: "community" };
  }
  return { domain: host, sourceTier: "web" };
}

const ZH_CN_LOCALE_URL_RE =
  /(?:(?:^|[/.?&_=-])(?:zh[-_]?cn|zh[-_]?hans|cn)(?:[/.?&_=-]|$)|\.cn(?:\/|$)|(?:^|\.)(?:baike\.baidu\.com|huijiwiki\.com|nga\.cn|ngabbs\.com|biligame\.com|moegirl\.org\.cn|blizzard\.cn))/i;

const ZH_TW_LOCALE_URL_RE =
  /(?:(?:^|[/.?&_=-])(?:zh[-_]?tw|zh[-_]?hant|zh[-_]?hk|tw)(?:[/.?&_=-]|$)|\.tw(?:\/|$)|(?:^|\.)(?:gamer\.com\.tw|ptt\.cc|poedb\.tw|bahamut\.com\.tw))/i;

const MACHINE_TRANSLATED_URL_RE =
  /(?:(?:^|\.)reddit\.com\/.*[?&]tl=|translate\.goog(?:\/|$)|translate\.googleusercontent\.com)/i;

const TRAD_ONLY_CJK_RE =
  /[體經進與為這發開關時間動盪恆維書語線遊戲專頁載點覽據實稱譯號統設換術際聯區網資訊灣獸萬寶亂無現個們來對說會學機業戰裝備務獎勵獲]/;

const SIMP_ONLY_CJK_RE =
  /[体经进与为这发开关时间动荡维书语线戏专页载点览据实称译号统设换术际联区网资讯兽万宝乱无现个们来说会学机业战装备务奖励获简国]/;

const CJK_CHAR_RE_G = /[\u4e00-\u9fff]/g;
const JA_KANA_RE = /[\u3040-\u30ff]/;
const JA_CHAR_RE_G = /[\u3040-\u30ff\u4e00-\u9fff]/g;
const LATIN_CHAR_RE_G = /[A-Za-z]/g;

const TARGET_SCRIPT_RE: Record<string, RegExp> = {
  ja: /[\u3040-\u30ff]/,
  ko: /[\uac00-\ud7af]/,
  ru: /[\u0400-\u04ff]/,
  uk: /[\u0400-\u04ff]/,
  ar: /[\u0600-\u06ff]/,
  th: /[\u0e00-\u0e7f]/,
  he: /[\u0590-\u05ff]/,
  el: /[\u0370-\u03ff]/,
  hi: /[\u0900-\u097f]/
};

function countRegexMatches(text: string, re: RegExp): number {
  const matches = text.match(re);
  return matches ? matches.length : 0;
}

/**
 * Checks whether a search result contains substantive target-script text rather than
 * an English page with a handful of localized UI chrome or file-metadata labels.
 */
function hasSubstantiveTargetScript(
  result: WebSearchResult,
  scriptReGlobal: RegExp
): boolean {
  const titleScript = countRegexMatches(result.title, scriptReGlobal);
  const titleLatin = countRegexMatches(result.title, LATIN_CHAR_RE_G);
  const snippetScript = countRegexMatches(result.snippet, scriptReGlobal);
  const snippetLatin = countRegexMatches(result.snippet, LATIN_CHAR_RE_G);

  const titleRatio = titleScript / Math.max(1, titleScript + titleLatin);
  const snippetRatio = snippetScript / Math.max(1, snippetScript + snippetLatin);

  const titleSubstantive = titleScript >= 4 && titleRatio >= 0.25;
  const snippetSubstantive =
    snippetScript >= 6 && snippetRatio >= 0.25 && (snippetScript >= 12 || snippetLatin <= 8);

  return titleSubstantive || snippetSubstantive;
}

function isMachineTranslatedUrl(url: string): boolean {
  return MACHINE_TRANSLATED_URL_RE.test(url);
}

function hasDistinctTargetScript(targetLanguageCode?: string): boolean {
  if (!targetLanguageCode) return false;
  if (targetLanguageCode === "zh-CN" || targetLanguageCode === "zh-TW") return true;
  const base = targetLanguageCode.toLowerCase().split("-")[0] ?? "";
  return base in TARGET_SCRIPT_RE;
}

export function isStrongTargetLanguageResult(
  result: WebSearchResult,
  targetLanguageCode?: string
): boolean {
  if (!targetLanguageCode) return true;
  const urlLower = result.url.toLowerCase();
  if (isMachineTranslatedUrl(urlLower)) return false;
  const tier = result.sourceTier ?? classifySearchResultSource(result.url).sourceTier;
  if (tier === "community") return false;
  const text = `${result.title} ${result.snippet}`;

  if (targetLanguageCode === "zh-CN") {
    if (ZH_TW_LOCALE_URL_RE.test(urlLower)) return false;
    if (!hasSubstantiveTargetScript(result, CJK_CHAR_RE_G)) return false;
    if (ZH_CN_LOCALE_URL_RE.test(urlLower)) return true;
    const hasTrad = TRAD_ONLY_CJK_RE.test(text);
    const hasSimp = SIMP_ONLY_CJK_RE.test(text);
    if (hasTrad && !hasSimp) return false;
    return true;
  }

  if (targetLanguageCode === "zh-TW") {
    if (ZH_CN_LOCALE_URL_RE.test(urlLower)) return false;
    if (!hasSubstantiveTargetScript(result, CJK_CHAR_RE_G)) return false;
    if (ZH_TW_LOCALE_URL_RE.test(urlLower)) return true;
    const hasTrad = TRAD_ONLY_CJK_RE.test(text);
    const hasSimp = SIMP_ONLY_CJK_RE.test(text);
    if (hasSimp && !hasTrad) return false;
    return true;
  }

  const base = targetLanguageCode.toLowerCase().split("-")[0] ?? "";
  if (base === "ja") {
    return JA_KANA_RE.test(text) && hasSubstantiveTargetScript(result, JA_CHAR_RE_G);
  }
  const scriptRe = TARGET_SCRIPT_RE[base];
  if (scriptRe) {
    return hasSubstantiveTargetScript(result, new RegExp(scriptRe.source, "g"));
  }
  return true;
}

function hasTargetLanguageEvidence(
  results: WebSearchResult[],
  targetLanguageCode?: string
): boolean {
  if (results.length === 0) return false;
  if (!hasDistinctTargetScript(targetLanguageCode)) return true;
  return results.some((r) => isStrongTargetLanguageResult(r, targetLanguageCode));
}

function scoreTargetLanguageMatch(
  result: WebSearchResult,
  targetLanguageCode?: string
): number {
  if (!targetLanguageCode) return 0;
  const text = `${result.title} ${result.snippet}`;
  const urlLower = result.url.toLowerCase();

  if (isMachineTranslatedUrl(urlLower)) {
    return -25;
  }

  if (targetLanguageCode === "zh-CN") {
    if (ZH_TW_LOCALE_URL_RE.test(urlLower)) return -15;
    const substantive = hasSubstantiveTargetScript(result, CJK_CHAR_RE_G);
    if (ZH_CN_LOCALE_URL_RE.test(urlLower)) return substantive ? 35 : 0;
    if (!substantive) return 0;
    const hasTrad = TRAD_ONLY_CJK_RE.test(text);
    const hasSimp = SIMP_ONLY_CJK_RE.test(text);
    if (hasTrad && !hasSimp) return -15;
    return 22;
  }
  if (targetLanguageCode === "zh-TW") {
    if (ZH_CN_LOCALE_URL_RE.test(urlLower)) return -15;
    const substantive = hasSubstantiveTargetScript(result, CJK_CHAR_RE_G);
    if (ZH_TW_LOCALE_URL_RE.test(urlLower)) return substantive ? 35 : 0;
    if (!substantive) return 0;
    const hasTrad = TRAD_ONLY_CJK_RE.test(text);
    const hasSimp = SIMP_ONLY_CJK_RE.test(text);
    if (hasSimp && !hasTrad) return -15;
    return 22;
  }
  if (targetLanguageCode === "ja") {
    const substantive = JA_KANA_RE.test(text) && hasSubstantiveTargetScript(result, JA_CHAR_RE_G);
    if (/(?:ja-jp|\/ja\/|\.jp\/)/.test(urlLower)) return substantive ? 35 : 0;
    return substantive ? 25 : 0;
  }
  if (targetLanguageCode === "ko") {
    const substantive = hasSubstantiveTargetScript(result, /[\uac00-\ud7af]/g);
    if (/(?:ko-kr|\/ko\/|\.kr\/)/.test(urlLower)) return substantive ? 35 : 0;
    return substantive ? 25 : 0;
  }
  const base = targetLanguageCode.toLowerCase().split("-")[0] ?? "";
  const scriptRe = TARGET_SCRIPT_RE[base];
  if (scriptRe && hasSubstantiveTargetScript(result, new RegExp(scriptRe.source, "g"))) return 22;
  return base.length === 2 && new RegExp(`(?:^|[/.])${base}(?:[/.\\-_]|$)`).test(urlLower) ? 15 : 0;
}

const SOURCE_TIER_WEIGHT: Record<SearchSourceTier, number> = {
  official: 50,
  wiki: 35,
  reference: 20,
  community: 10,
  web: 0
};

export function rankSearchResults(
  results: WebSearchResult[],
  options: {
    preferredDomains?: string[];
    targetLanguageCode?: string;
    targetLanguage?: string;
  } = {}
): WebSearchResult[] {
  const preferredDomains = options.preferredDomains ?? [];
  const targetLangCode = options.targetLanguageCode ?? options.targetLanguage;
  const deduped: WebSearchResult[] = [];
  const seenUrls = new Set<string>();

  for (const item of results) {
    const key = item.url.replace(/#.*$/, "").replace(/\/$/, "").toLowerCase();
    if (seenUrls.has(key)) continue;
    seenUrls.add(key);

    const { domain, sourceTier } = classifySearchResultSource(item.url, preferredDomains);
    deduped.push({
      ...item,
      domain: item.domain || domain || undefined,
      sourceTier: item.sourceTier || sourceTier
    });
  }

  return deduped
    .map((item, idx) => {
      const tier = item.sourceTier ?? "web";
      let score = SOURCE_TIER_WEIGHT[tier];
      if (item.domain && preferredDomains.some((d) => hostnameMatchesDomain(item.domain!, d))) {
        score += 20;
      }
      score += scoreTargetLanguageMatch(item, targetLangCode);
      return { item, idx, score };
    })
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map((s) => s.item);
}

export function sanitizeWikipediaFallbackQuery(rawQuery: string): string {
  const cleaned = rawQuery
    .replace(/\bsite:[^\s]+/gi, " ")
    .replace(/["'“”‘’]/g, " ")
    .replace(
      /(?:官方中文名(?:称|稱)?|官方译名|官方譯名|中文译名|中文譯名|中文名称|中文名稱|简体中文|簡體中文|繁体中文|繁體中文|中文|译名|譯名|官方名称|官方名稱|日语译名|日文|韩文|official\s+chinese(?:\s+(?:title|name))?|chinese\s+(?:title|name|translation)|japanese\s+(?:title|name)|korean\s+(?:title|name))/gi,
      " "
    )
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || rawQuery.replace(/\bsite:[^\s]+/gi, " ").replace(/\s+/g, " ").trim();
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
      source: "wikipedia" as const,
      domain: `${wikiLang}.wikipedia.org`,
      sourceTier: "wiki" as const
    }));
}

const MCP_PROTOCOL_VERSION = "2025-06-18";
const FIRECRAWL_MCP_URL = "https://mcp.firecrawl.dev/v2/mcp";
const PARALLEL_MCP_URL = "https://mcp.parallel.ai/mcp";
const EXA_MCP_URL = "https://mcp.exa.ai/mcp";

const RATE_LIMIT_COOLDOWN_MS = 5 * 60_000;
const CHALLENGE_COOLDOWN_MS = 3 * 60_000;
const SERVER_ERROR_COOLDOWN_MS = 45_000;
const MAX_SNIPPET_CHARS = 320;
const RATE_LIMIT_TEXT_RE =
  /rate[\s_-]*limit|daily[\s_-]*limit|limit\s+(?:has\s+been\s+)?reached|too many requests|quota|limit exceeded|credits?\s*(?:exhausted|exceeded)|429/i;

const providerCooldownUntil = new Map<SearchProviderId, number>();

export function resetSearchProviderHealth(): void {
  providerCooldownUntil.clear();
}

export function isSearchProviderCoolingDown(provider: SearchProviderId, now = Date.now()): boolean {
  const until = providerCooldownUntil.get(provider);
  if (!until) return false;
  if (now >= until) {
    providerCooldownUntil.delete(provider);
    return false;
  }
  return true;
}

function setProviderCooldown(provider: SearchProviderId, durationMs: number): void {
  const clamped = Math.max(15_000, Math.min(durationMs, 15 * 60_000));
  providerCooldownUntil.set(provider, Date.now() + clamped);
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const seconds = Number(headerValue.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return seconds * 1000;
  }
  const parsedDate = Date.parse(headerValue);
  if (Number.isFinite(parsedDate) && parsedDate > Date.now()) {
    return parsedDate - Date.now();
  }
  return null;
}

function compactSnippet(raw: string, maxLen = MAX_SNIPPET_CHARS): string {
  const cleaned = raw
    .replace(/^#+\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function normalizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

interface McpRpcEnvelope {
  result?: {
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
  };
  error?: {
    code?: number;
    message?: string;
  };
}

export function parseMcpRpcEnvelope(rawText: string, contentType?: string | null): McpRpcEnvelope | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  if (
    contentType?.includes("text/event-stream") ||
    trimmed.startsWith("event:") ||
    trimmed.startsWith("data:")
  ) {
    let fallback: McpRpcEnvelope | null = null;
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const parsed = JSON.parse(payload) as McpRpcEnvelope;
        if (parsed && typeof parsed === "object") {
          if (parsed.result !== undefined || parsed.error !== undefined) {
            return parsed;
          }
          fallback = parsed;
        }
      } catch {
        // Ignore malformed SSE frames
      }
    }
    return fallback;
  }

  try {
    const parsed = JSON.parse(trimmed) as McpRpcEnvelope;
    if (parsed && typeof parsed === "object" && (parsed.result !== undefined || parsed.error !== undefined)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseFirecrawlMcpResults(rawText: string, maxResults = 6): WebSearchResult[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return [];
  }
  const obj = parsed as {
    data?:
      | { web?: Array<Record<string, unknown>> }
      | Array<Record<string, unknown>>;
    results?: Array<Record<string, unknown>>;
  };
  const items = Array.isArray(obj?.data)
    ? obj.data
    : Array.isArray(obj?.data?.web)
      ? obj.data.web
      : Array.isArray(obj?.results)
        ? obj.results
        : [];

  const results: WebSearchResult[] = [];
  for (const item of items) {
    if (results.length >= maxResults) break;
    const url = normalizeHttpUrl(item?.url);
    if (!url) continue;
    const title =
      typeof item?.title === "string" && item.title.trim()
        ? item.title.replace(/\s+/g, " ").trim()
        : url;
    const rawSnippet =
      typeof item?.description === "string"
        ? item.description
        : typeof item?.snippet === "string"
          ? item.snippet
          : typeof item?.markdown === "string"
            ? item.markdown
            : "";
    results.push({
      title,
      url,
      snippet: compactSnippet(rawSnippet),
      source: "firecrawl"
    });
  }
  return results;
}

export function parseParallelMcpResults(rawText: string, maxResults = 6): WebSearchResult[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return [];
  }
  const obj = parsed as {
    results?: Array<{
      url?: unknown;
      title?: unknown;
      excerpts?: unknown;
      snippet?: unknown;
      description?: unknown;
    }>;
  };
  const items = Array.isArray(obj?.results) ? obj.results : [];
  const results: WebSearchResult[] = [];

  for (const item of items) {
    if (results.length >= maxResults) break;
    const url = normalizeHttpUrl(item?.url);
    if (!url) continue;
    const title =
      typeof item?.title === "string" && item.title.trim()
        ? item.title.replace(/\s+/g, " ").trim()
        : url;
    let rawSnippet = "";
    if (Array.isArray(item?.excerpts)) {
      rawSnippet = item.excerpts
        .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
        .slice(0, 2)
        .join(" ");
    } else if (typeof item?.snippet === "string") {
      rawSnippet = item.snippet;
    } else if (typeof item?.description === "string") {
      rawSnippet = item.description;
    }
    results.push({
      title,
      url,
      snippet: compactSnippet(rawSnippet),
      source: "parallel"
    });
  }
  return results;
}

export function parseExaMcpResults(rawText: string, maxResults = 6): WebSearchResult[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  // Handle JSON response if Exa MCP returns structured JSON
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as
        | { results?: Array<Record<string, unknown>> }
        | Array<Record<string, unknown>>;
      const items = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.results)
          ? parsed.results
          : [];
      const jsonResults: WebSearchResult[] = [];
      for (const item of items) {
        if (jsonResults.length >= maxResults) break;
        const url = normalizeHttpUrl(item?.url);
        if (!url) continue;
        const title =
          typeof item?.title === "string" && item.title.trim()
            ? item.title.replace(/\s+/g, " ").trim()
            : url;
        const highlights = Array.isArray(item?.highlights)
          ? item.highlights.filter((h): h is string => typeof h === "string").join(" ")
          : "";
        const rawSnippet =
          highlights ||
          (typeof item?.text === "string" ? item.text : "") ||
          (typeof item?.snippet === "string" ? item.snippet : "");
        jsonResults.push({
          title,
          url,
          snippet: compactSnippet(rawSnippet),
          source: "exa"
        });
      }
      if (jsonResults.length > 0) return jsonResults;
    } catch {
      // Fall through to plain-text block parser
    }
  }

  // Parse Exa's default plain-text result format ("Title: ...\nURL: ...\nHighlights:\n...\n---")
  const blocks = trimmed.split(/\r?\n---+\r?\n|(?=(?:^|\r?\n)Title:\s)/);
  const results: WebSearchResult[] = [];

  for (const block of blocks) {
    if (results.length >= maxResults) break;
    const urlMatch = block.match(/(?:^|\r?\n)URL:\s*(\S+)/i);
    const url = normalizeHttpUrl(urlMatch?.[1]);
    if (!url) continue;

    const titleMatch = block.match(/(?:^|\r?\n)Title:\s*(.+)/i);
    const title = titleMatch?.[1]?.trim() || url;

    const bodyMatch = block.match(/(?:^|\r?\n)(?:Highlights|Text|Summary):\s*\r?\n?([\s\S]*)$/i);
    const rawSnippet = bodyMatch?.[1] ?? "";
    results.push({
      title,
      url,
      snippet: compactSnippet(rawSnippet),
      source: "exa"
    });
  }

  return results;
}

interface ProviderAttemptResult {
  status: "ok" | "rate_limited" | "error";
  results: WebSearchResult[];
  retryAfterMs?: number;
  cooldownOnError?: boolean;
}

async function callKeylessMcpSearch(
  endpoint: string,
  toolName: string,
  args: Record<string, unknown>,
  parseResults: (rawText: string, maxResults: number) => WebSearchResult[],
  maxResults: number,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<ProviderAttemptResult> {
  try {
    const res = await fetchWithTimeout(
      endpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": MCP_PROTOCOL_VERSION
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: toolName,
            arguments: args
          }
        })
      },
      MCP_SEARCH_TIMEOUT_MS,
      signal,
      fetchImpl
    );

    if (res.status === 429 || res.status === 402) {
      return {
        status: "rate_limited",
        results: [],
        retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after")) ?? RATE_LIMIT_COOLDOWN_MS
      };
    }

    if (res.status >= 500) {
      return { status: "error", results: [], cooldownOnError: true };
    }

    if (!res.ok) {
      return { status: "error", results: [] };
    }

    const bodyText = await res.text();
    const envelope = parseMcpRpcEnvelope(bodyText, res.headers.get("content-type"));
    if (!envelope) {
      return { status: "error", results: [] };
    }

    if (envelope.error) {
      const msg = envelope.error.message ?? "";
      if (RATE_LIMIT_TEXT_RE.test(msg)) {
        return { status: "rate_limited", results: [], retryAfterMs: RATE_LIMIT_COOLDOWN_MS };
      }
      return { status: "error", results: [] };
    }

    const textContent = (envelope.result?.content ?? [])
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");

    if (envelope.result?.isError) {
      if (RATE_LIMIT_TEXT_RE.test(textContent)) {
        return { status: "rate_limited", results: [], retryAfterMs: RATE_LIMIT_COOLDOWN_MS };
      }
      return { status: "error", results: [] };
    }

    if (!textContent.trim()) {
      return { status: "ok", results: [] };
    }

    const parsedResults = parseResults(textContent, maxResults);
    if (parsedResults.length === 0 && RATE_LIMIT_TEXT_RE.test(textContent)) {
      return { status: "rate_limited", results: [], retryAfterMs: RATE_LIMIT_COOLDOWN_MS };
    }

    return {
      status: "ok",
      results: parsedResults
    };
  } catch (err) {
    if (signal?.aborted) {
      return { status: "error", results: [] };
    }
    const isTimeoutOrNetwork =
      err instanceof Error && (err.name === "AbortError" || err.name === "TypeError");
    return {
      status: "error",
      results: [],
      cooldownOnError: isTimeoutOrNetwork
    };
  }
}

async function fetchFirecrawlResults(
  query: string,
  maxResults: number,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<ProviderAttemptResult> {
  return callKeylessMcpSearch(
    FIRECRAWL_MCP_URL,
    "firecrawl_search",
    { query, limit: maxResults },
    parseFirecrawlMcpResults,
    maxResults,
    signal,
    fetchImpl
  );
}

async function fetchParallelResults(
  query: string,
  maxResults: number,
  targetLanguageCode?: string,
  preferredDomains?: string[],
  contextHint?: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<ProviderAttemptResult> {
  const target = targetLanguageCode ? getTargetLanguage(targetLanguageCode) : null;
  const domainClause =
    preferredDomains && preferredDomains.length > 0
      ? ` Prefer authoritative sources such as ${preferredDomains.slice(0, 3).join(", ")}.`
      : "";
  const contextClause =
    contextHint && !query.toLowerCase().includes(contextHint.toLowerCase())
      ? ` Context: ${contextHint}.`
      : "";
  const objective = target
    ? `Find the authoritative ${target.englishName} (${target.nativeName}) official translation and localized sources for: ${query}.${contextClause}${domainClause}`
    : `Find authoritative sources and definitions for: ${query}.${contextClause}${domainClause}`;
  return callKeylessMcpSearch(
    PARALLEL_MCP_URL,
    "web_search",
    {
      objective,
      search_queries: [query]
    },
    parseParallelMcpResults,
    maxResults,
    signal,
    fetchImpl
  );
}

async function fetchExaResults(
  query: string,
  maxResults: number,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<ProviderAttemptResult> {
  return callKeylessMcpSearch(
    EXA_MCP_URL,
    "web_search_exa",
    { query, numResults: maxResults },
    parseExaMcpResults,
    maxResults,
    signal,
    fetchImpl
  );
}

async function fetchDuckDuckGoResults(
  query: string,
  maxResults: number,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<ProviderAttemptResult> {
  try {
    const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await fetchWithTimeout(
      ddgUrl,
      {
        method: "GET",
        headers: {
          Accept: "text/html,application/xhtml+xml"
        }
      },
      SEARCH_TIMEOUT_MS,
      signal,
      fetchImpl
    );

    if (res.status === 429) {
      return {
        status: "rate_limited",
        results: [],
        retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after")) ?? CHALLENGE_COOLDOWN_MS
      };
    }
    if (res.status >= 500) {
      return { status: "error", results: [], cooldownOnError: true };
    }
    if (!res.ok) return { status: "error", results: [] };

    const html = await res.text();
    if (/anomaly\.js|challenge-form/i.test(html)) {
      return {
        status: "rate_limited",
        results: [],
        retryAfterMs: CHALLENGE_COOLDOWN_MS
      };
    }
    const parsed = parseDuckDuckGoHtml(html, maxResults);
    if (res.status === 202 && parsed.length === 0) {
      return {
        status: "rate_limited",
        results: [],
        retryAfterMs: CHALLENGE_COOLDOWN_MS
      };
    }
    return {
      status: "ok",
      results: parsed
    };
  } catch (err) {
    if (signal?.aborted) {
      return { status: "error", results: [] };
    }
    const isTimeoutOrNetwork =
      err instanceof Error && (err.name === "AbortError" || err.name === "TypeError");
    return { status: "error", results: [], cooldownOnError: isTimeoutOrNetwork };
  }
}

/**
 * Strips non-operator colons (e.g. "World of Warcraft: Midnight" -> "World of Warcraft Midnight")
 * so search backends do not misinterpret title colons as field operators, while preserving `site:`
 * and full URLs.
 */
export function sanitizeSearchQueryOperators(query: string): string {
  return query
    .split(/\s+/)
    .map((token) => (/^(?:site:|https?:\/\/)/i.test(token) ? token : token.replace(/:/g, " ")))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function relaxStrictSearchQuery(query: string): string {
  return sanitizeSearchQueryOperators(
    query.replace(/\bsite:[^\s]+/gi, " ").replace(/["'“”‘’]/g, " ")
  );
}

function queryHasContextHint(query: string, contextHint: string): boolean {
  const cleanHint = sanitizeSearchQueryOperators(contextHint).toLowerCase();
  if (!cleanHint) return true;
  const lowerQuery = query.toLowerCase();
  if (lowerQuery.includes(cleanHint)) return true;
  const hintWords = cleanHint.split(/\s+/).filter((w) => w.length >= 3);
  if (hintWords.length === 0) return true;
  return hintWords.every((w) => lowerQuery.includes(w));
}

const DEFAULT_PROVIDER_ORDER: SearchProviderId[] = [
  "parallel",
  "exa",
  "firecrawl",
  "duckduckgo"
];

export async function searchWeb(
  query: string,
  options: {
    targetLanguageCode?: string;
    targetLanguage?: string;
    preferredDomains?: string[];
    contextHint?: string;
    maxResults?: number;
    providers?: SearchProviderId[];
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<WebSearchResult[]> {
  const trimmed = sanitizeSearchQueryOperators(query.trim());
  if (!trimmed) return [];

  const maxResults = options.maxResults ?? 6;
  const fetchImpl = options.fetchImpl ?? fetch;
  const targetLangCode = options.targetLanguageCode ?? options.targetLanguage;
  const fetchCap = Math.max(maxResults, 8);
  const providers = options.providers ?? DEFAULT_PROVIDER_ORDER;
  const hasStrictSyntax = /\bsite:[^\s]+/i.test(trimmed) || /["“”]/.test(trimmed);
  const relaxedQuery = hasStrictSyntax ? relaxStrictSearchQuery(trimmed) : "";
  const cleanContextHint = options.contextHint
    ? sanitizeSearchQueryOperators(options.contextHint)
    : "";
  const contextualizedQuery =
    cleanContextHint && !queryHasContextHint(trimmed, cleanContextHint)
      ? `${cleanContextHint} ${relaxedQuery || trimmed}`.trim()
      : "";

  const runProvider = (provider: SearchProviderId, q: string): Promise<ProviderAttemptResult> => {
    switch (provider) {
      case "firecrawl":
        return fetchFirecrawlResults(q, fetchCap, options.signal, fetchImpl);
      case "parallel":
        return fetchParallelResults(
          q,
          fetchCap,
          targetLangCode,
          options.preferredDomains,
          cleanContextHint || undefined,
          options.signal,
          fetchImpl
        );
      case "exa":
        return fetchExaResults(q, fetchCap, options.signal, fetchImpl);
      case "duckduckgo":
        return fetchDuckDuckGoResults(q, fetchCap, options.signal, fetchImpl);
    }
  };

  const collected: WebSearchResult[] = [];

  const attemptProviderQuery = async (
    provider: SearchProviderId,
    q: string
  ): Promise<{ matched: boolean; healthy: boolean }> => {
    const attempt = await runProvider(provider, q);
    if (attempt.results.length > 0) {
      collected.push(...attempt.results);
      if (hasTargetLanguageEvidence(attempt.results, targetLangCode)) {
        return { matched: true, healthy: true };
      }
      return { matched: false, healthy: true };
    }
    if (attempt.status === "rate_limited") {
      setProviderCooldown(provider, attempt.retryAfterMs ?? RATE_LIMIT_COOLDOWN_MS);
      return { matched: false, healthy: false };
    }
    if (attempt.status === "error") {
      if (attempt.cooldownOnError) {
        setProviderCooldown(provider, SERVER_ERROR_COOLDOWN_MS);
      }
      return { matched: false, healthy: false };
    }
    return { matched: false, healthy: true };
  };

  for (const provider of providers) {
    if (options.signal?.aborted) return [];
    // If MCP providers already gathered partial results (e.g. English-only pages for an
    // untranslated term), avoid hitting DuckDuckGo HTML unnecessarily.
    if (provider === "duckduckgo" && collected.length > 0) break;
    if (isSearchProviderCoolingDown(provider)) continue;

    const first = await attemptProviderQuery(provider, trimmed);
    if (first.matched) {
      return rankSearchResults(collected, {
        preferredDomains: options.preferredDomains,
        targetLanguageCode: targetLangCode
      }).slice(0, maxResults);
    }
    if (!first.healthy || options.signal?.aborted) continue;

    // Healthy provider returned 0 results OR only non-target-language hits for a strict
    // `site:` / quoted query: retry once with relaxed syntax before escalating providers.
    if (hasStrictSyntax && relaxedQuery && relaxedQuery !== trimmed) {
      const relaxed = await attemptProviderQuery(provider, relaxedQuery);
      if (relaxed.matched) {
        return rankSearchResults(collected, {
          preferredDomains: options.preferredDomains,
          targetLanguageCode: targetLangCode
        }).slice(0, maxResults);
      }
      if (!relaxed.healthy || options.signal?.aborted) continue;
    }

    // If the query omitted the page's product/franchise context and returned no strong
    // target-language evidence, retry once with the domain context prepended.
    if (
      contextualizedQuery &&
      contextualizedQuery !== trimmed &&
      contextualizedQuery !== relaxedQuery
    ) {
      const contextual = await attemptProviderQuery(provider, contextualizedQuery);
      if (contextual.matched) {
        return rankSearchResults(collected, {
          preferredDomains: options.preferredDomains,
          targetLanguageCode: targetLangCode
        }).slice(0, maxResults);
      }
    }
  }

  if (collected.length > 0) {
    return rankSearchResults(collected, {
      preferredDomains: options.preferredDomains,
      targetLanguageCode: targetLangCode
    }).slice(0, maxResults);
  }

  // Fallback to Wikipedia search with sanitized entity query (strips `site:` and locale query hints)
  const wikiQuery = sanitizeWikipediaFallbackQuery(trimmed);
  if (!wikiQuery || options.signal?.aborted) return [];

  const targetLang = getTargetLanguage(targetLangCode);
  const langs = Array.from(new Set([targetLang.wikiCode, "en"]));
  const settled = await Promise.allSettled(
    langs.map((lang) =>
      searchWikipediaSnippets(wikiQuery, lang, Math.ceil(maxResults / langs.length), options.signal, fetchImpl)
    )
  );

  const fallback: WebSearchResult[] = [];
  for (const item of settled) {
    if (item.status === "fulfilled") {
      fallback.push(...item.value);
    }
  }
  return rankSearchResults(fallback, {
    preferredDomains: options.preferredDomains,
    targetLanguageCode: targetLangCode
  }).slice(0, maxResults);
}
