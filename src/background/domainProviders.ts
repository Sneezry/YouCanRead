import { getTargetLanguage } from "../shared/languages.js";
import type {
  AlternateLocaleLink,
  PageContextInfo,
  PageDigest,
  TranslationBrief
} from "../shared/types.js";

export interface DomainHintResult {
  providerId: string;
  inferredContext: Partial<PageContextInfo>;
  preferredSources: string[];
  preferredDomains: string[];
  searchGuidance: string[];
  localeAlternateUrls: string[];
}

export interface DomainProvider {
  id: string;
  match(digest: PageDigest, targetLanguageCode: string): number;
  analyze(digest: PageDigest, targetLanguageCode: string): DomainHintResult;
}

const GENERIC_DOMAIN_SLUGS = new Set([
  "",
  "general",
  "general_webpage",
  "webpage",
  "website",
  "web",
  "forum",
  "news",
  "blog",
  "article",
  "documentation",
  "docs",
  "wiki",
  "video_games",
  "gaming",
  "software",
  "software_development",
  "technology",
  "tech",
  "community",
  "social",
  "entertainment",
  "unknown"
]);

export function normalizeDomainSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned.slice(0, 64);
}

export function isMeaningfulDomainSlug(slug: string): boolean {
  return slug.length >= 2 && !GENERIC_DOMAIN_SLUGS.has(slug);
}

export function normalizeEntityKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, "")
    .trim();
}

export function buildDomainEntityCacheKey(
  domain: string,
  canonicalOrSurface: string,
  targetLanguageCode: string
): string {
  const domainSlug = normalizeDomainSlug(domain) || "general";
  const entitySlug = normalizeDomainSlug(canonicalOrSurface) || "term";
  return `${domainSlug}:${entitySlug}:${targetLanguageCode}`;
}

function parseUrlSafe(rawUrl: string): URL | null {
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

function dedupeStrings(values: string[], max = 12): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= max) break;
  }
  return out;
}

function normalizeHreflang(tag: string): string {
  return tag.trim().toLowerCase().replace(/_/g, "-");
}

function hreflangMatchesTarget(hreflang: string, targetLanguageCode: string): number {
  const tag = normalizeHreflang(hreflang);
  if (!tag || tag === "x-default") return 0;

  if (targetLanguageCode === "zh-CN") {
    if (tag === "zh-cn" || tag === "zh-hans" || tag === "zh-hans-cn") return 3;
    if (tag === "zh-sg" || tag === "zh-hans-sg") return 2;
    if (tag === "zh") return 1;
    return 0;
  }
  if (targetLanguageCode === "zh-TW") {
    if (tag === "zh-tw" || tag === "zh-hant" || tag === "zh-hant-tw") return 3;
    if (tag === "zh-hk" || tag === "zh-mo" || tag === "zh-hant-hk") return 2;
    if (tag === "zh") return 1;
    return 0;
  }

  const targetLower = targetLanguageCode.toLowerCase();
  if (tag === targetLower) return 3;
  const base = targetLower.split("-")[0] ?? targetLower;
  if (tag === base || tag.startsWith(`${base}-`)) return 2;
  return 0;
}

export function extractMatchingAlternateLocales(
  alternates: AlternateLocaleLink[] | undefined,
  targetLanguageCode: string
): AlternateLocaleLink[] {
  if (!alternates || alternates.length === 0) return [];
  const scored: Array<{ link: AlternateLocaleLink; score: number }> = [];
  for (const link of alternates) {
    if (!link?.hreflang || !link.href) continue;
    const score = hreflangMatchesTarget(link.hreflang, targetLanguageCode);
    if (score > 0) {
      scored.push({ link, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 4).map((s) => s.link);
}

function humanizeSlug(raw: string): string {
  return raw
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

function isZhCN(code: string): boolean {
  return code === "zh-CN";
}

function isZhTW(code: string): boolean {
  return code === "zh-TW";
}

function isChinese(code: string): boolean {
  return code === "zh-CN" || code === "zh-TW";
}

function buildChineseWikiDomains(targetLanguageCode: string): string[] {
  if (isZhCN(targetLanguageCode)) {
    return ["huijiwiki.com", "wiki.biligame.com", "moegirl.org.cn"];
  }
  if (isZhTW(targetLanguageCode)) {
    return ["zh.wikipedia.org", "forum.gamer.com.tw", "huijiwiki.com"];
  }
  return [];
}

function getDigestSignalText(digest: PageDigest): string {
  return [
    digest.url,
    digest.title,
    digest.siteName,
    digest.description,
    ...(digest.breadcrumbs ?? []),
    ...(digest.tags ?? []),
    ...(digest.structuredEntities ?? []),
    ...digest.headings.slice(0, 8)
  ]
    .filter(Boolean)
    .join(" ");
}

// ---------- Built-in Providers ----------

const GAMING_HOST_PATTERNS: Array<{
  pattern: RegExp;
  website: string;
  defaultProduct?: string;
  defaultFranchise?: string;
  publisher?: string;
}> = [
  {
    pattern: /(?:^|\.)wowhead\.com$/i,
    website: "Wowhead",
    defaultProduct: "World of Warcraft",
    defaultFranchise: "Warcraft",
    publisher: "Blizzard Entertainment"
  },
  {
    pattern: /(?:^|\.)(?:icy-veins\.com|mmo-champion\.com|raider\.io|warcraftlogs\.com|wowpedia\.fandom\.com|warcraft\.wiki\.gg)$/i,
    website: "Warcraft Community",
    defaultProduct: "World of Warcraft",
    defaultFranchise: "Warcraft",
    publisher: "Blizzard Entertainment"
  },
  {
    pattern: /(?:^|\.)worldofwarcraft\.blizzard\.com$|^(?:www\.)?wow\.blizzard\.cn$/i,
    website: "World of Warcraft Official",
    defaultProduct: "World of Warcraft",
    defaultFranchise: "Warcraft",
    publisher: "Blizzard Entertainment"
  },
  {
    pattern: /(?:^|\.)blizzard\.com$|(?:^|\.)blizzard\.cn$/i,
    website: "Blizzard Entertainment",
    publisher: "Blizzard Entertainment"
  },
  { pattern: /(?:^|\.)fextralife\.com$/i, website: "Fextralife Wiki" },
  { pattern: /(?:^|\.)wiki\.gg$/i, website: "wiki.gg" },
  { pattern: /(?:^|\.)fandom\.com$/i, website: "Fandom Wiki" },
  { pattern: /(?:^|\.)liquipedia\.net$/i, website: "Liquipedia" },
  { pattern: /(?:^|\.)(?:store\.)?steampowered\.com$|(?:^|\.)steamcommunity\.com$/i, website: "Steam" },
  { pattern: /(?:^|\.)(?:ign\.com|pcgamer\.com|eurogamer\.net|gematsu\.com|polygon\.com|kotaku\.com|famitsu\.com|4gamer\.net|gamespot\.com|rockpapershotgun\.com|vg247\.com|dexerto\.com)$/i, website: "Gaming News" },
  { pattern: /(?:^|\.)(?:hoyoverse\.com|hoyolab\.com|prts\.wiki|game8\.co|gamewith\.net|maxroll\.gg|poewiki\.net|poedb\.tw|u\.gg|op\.gg|leagueoflegends\.com|dota2\.com|finalfantasyxiv\.com|nintendo\.com|playstation\.com|xbox\.com)$/i, website: "Gaming Portal" }
];

const GAMING_KEYWORDS_RE =
  /\b(?:world of warcraft|warcraft|diablo|overwatch|hearthstone|starcraft|elden ring|hollow knight|silksong|baldur'?s gate|final fantasy|genshin impact|honkai|zenless|monster hunter|zelda|pokemon|pokémon|path of exile|league of legends|dota\s*2|valorant|counter-strike|minecraft|terraria|cyberpunk 2077|expansion|patch\s+\d|boss guide|talent tree|raid|dungeon|mmorpg|rpg|video game|videogame)\b/i;

function resolveWowheadGameContext(
  pathname: string,
  signalText: string,
  targetLanguageCode: string
): {
  product: string;
  franchise: string;
  publisher: string;
  preferredDomains: string[];
  preferredSources: string[];
} {
  const pathLower = pathname.toLowerCase();
  if (pathLower.startsWith("/diablo-4") || pathLower.startsWith("/diablo-2") || /\bdiablo\b/i.test(signalText)) {
    const isD2 = pathLower.startsWith("/diablo-2");
    return {
      product: isD2 ? "Diablo II" : "Diablo IV",
      franchise: "Diablo",
      publisher: "Blizzard Entertainment",
      preferredDomains: dedupeStrings([
        isZhCN(targetLanguageCode) ? "diablo4.blizzard.com" : "diablo4.blizzard.com",
        ...(isZhCN(targetLanguageCode) ? ["d4.blizzard.cn", "diablo.blizzard.cn"] : []),
        ...buildChineseWikiDomains(targetLanguageCode)
      ]),
      preferredSources: ["Official Blizzard Diablo site", "Localized Diablo database / wiki"]
    };
  }
  if (pathLower.startsWith("/hearthstone")) {
    return {
      product: "Hearthstone",
      franchise: "Warcraft",
      publisher: "Blizzard Entertainment",
      preferredDomains: dedupeStrings([
        ...(isZhCN(targetLanguageCode) ? ["hs.blizzard.cn"] : []),
        "hearthstone.blizzard.com",
        ...buildChineseWikiDomains(targetLanguageCode)
      ]),
      preferredSources: ["Official Blizzard Hearthstone site", "Localized Hearthstone wiki"]
    };
  }

  return {
    product: "World of Warcraft",
    franchise: "Warcraft",
    publisher: "Blizzard Entertainment",
    preferredDomains: dedupeStrings([
      ...(isZhCN(targetLanguageCode)
        ? ["wow.blizzard.cn", "worldofwarcraft.blizzard.com", "cn.wowhead.com", "wowhead.com"]
        : isZhTW(targetLanguageCode)
          ? ["worldofwarcraft.blizzard.com", "tw.wowhead.com", "wowhead.com"]
          : ["worldofwarcraft.blizzard.com", "wowhead.com"]),
      ...buildChineseWikiDomains(targetLanguageCode)
    ]),
    preferredSources: [
      isZhCN(targetLanguageCode)
        ? "Official Blizzard China World of Warcraft site (wow.blizzard.cn)"
        : "Official Blizzard World of Warcraft site",
      "Localized Wowhead / Warcraft Wiki"
    ]
  };
}

function inferWikiSubdomainSubject(hostname: string, pathname: string): string | undefined {
  const lower = hostname.toLowerCase();
  const wikiMatch = lower.match(/^([a-z0-9-]+)\.(?:wiki\.fextralife\.com|fandom\.com|wiki\.gg)$/);
  if (wikiMatch?.[1]) {
    const sub = wikiMatch[1];
    if (!["www", "en", "zh", "ja", "ko", "de", "fr", "es", "community"].includes(sub)) {
      return humanizeSlug(sub);
    }
  }
  if (lower.endsWith("liquipedia.net")) {
    const firstSeg = pathname.split("/").filter(Boolean)[0];
    if (firstSeg) return humanizeSlug(firstSeg);
  }
  return undefined;
}

export const gamingProvider: DomainProvider = {
  id: "gaming",
  match(digest) {
    const parsed = parseUrlSafe(digest.url);
    const host = parsed?.hostname.toLowerCase() ?? "";
    if (GAMING_HOST_PATTERNS.some((entry) => entry.pattern.test(host))) {
      return 0.95;
    }
    const signal = getDigestSignalText(digest);
    if (/\bVideoGame\b/i.test((digest.structuredEntities ?? []).join(" "))) {
      return 0.85;
    }
    if (GAMING_KEYWORDS_RE.test(signal)) {
      return 0.65;
    }
    return 0;
  },
  analyze(digest, targetLanguageCode) {
    const parsed = parseUrlSafe(digest.url);
    const host = parsed?.hostname.toLowerCase() ?? "";
    const pathname = parsed?.pathname ?? "";
    const signal = getDigestSignalText(digest);
    const matchedHost = GAMING_HOST_PATTERNS.find((entry) => entry.pattern.test(host));
    const target = getTargetLanguage(targetLanguageCode);

    const inferredContext: Partial<PageContextInfo> = {
      website: digest.siteName || matchedHost?.website || host || undefined,
      contentType: /\/news\b|\/article\b/i.test(pathname)
        ? "game_news"
        : /\/guide\b|\/wiki\b/i.test(pathname)
          ? "game_guide"
          : "game_content",
      domain: "video_games"
    };

    const preferredDomains: string[] = [];
    const preferredSources: string[] = [];

    if (/(?:^|\.)wowhead\.com$/i.test(host)) {
      const wow = resolveWowheadGameContext(pathname, signal, targetLanguageCode);
      inferredContext.product = wow.product;
      inferredContext.franchise = wow.franchise;
      inferredContext.publisher = wow.publisher;
      preferredDomains.push(...wow.preferredDomains);
      preferredSources.push(...wow.preferredSources);
    } else if (
      /(?:^|\.)(?:icy-veins\.com|mmo-champion\.com|raider\.io|warcraftlogs\.com|wowpedia\.fandom\.com|warcraft\.wiki\.gg|worldofwarcraft\.blizzard\.com)$/i.test(
        host
      ) ||
      /\bworld of warcraft\b/i.test(signal)
    ) {
      const wow = resolveWowheadGameContext("/wow", signal, targetLanguageCode);
      inferredContext.product = wow.product;
      inferredContext.franchise = wow.franchise;
      inferredContext.publisher = wow.publisher;
      preferredDomains.push(...wow.preferredDomains);
      preferredSources.push(...wow.preferredSources);
    } else {
      if (matchedHost?.defaultProduct) inferredContext.product = matchedHost.defaultProduct;
      if (matchedHost?.defaultFranchise) inferredContext.franchise = matchedHost.defaultFranchise;
      if (matchedHost?.publisher) inferredContext.publisher = matchedHost.publisher;
      const subSubject = inferWikiSubdomainSubject(host, pathname);
      if (subSubject && !inferredContext.product) {
        inferredContext.product = subSubject;
      }
      if (isChinese(targetLanguageCode)) {
        preferredDomains.push(...buildChineseWikiDomains(targetLanguageCode));
      }
      preferredSources.push(
        `Official publisher localization (${target.nativeName})`,
        "Authoritative game database or specialized community wiki"
      );
    }

    const searchGuidance = [
      `Prioritize official ${target.nativeName} game localization announcements, official publisher sites, and specialized game wikis/databases over generic dictionary or Wikipedia entries.`,
      "Watch closely for ordinary English words used as expansion titles, zones, classes, specs, factions, quests, items, or mechanics (e.g., expansion/update names) and disambiguate them with the full game title before searching."
    ];

    if (preferredDomains.length > 0) {
      inferredContext.officialSites = dedupeStrings(preferredDomains, 6);
    }

    return {
      providerId: "gaming",
      inferredContext,
      preferredSources: dedupeStrings(preferredSources, 6),
      preferredDomains: dedupeStrings(preferredDomains, 8),
      searchGuidance,
      localeAlternateUrls: []
    };
  }
};

const DEVELOPER_HOST_MAP: Array<{
  pattern: RegExp;
  website: string;
  product?: string;
  domain?: string;
  localizedDomains?: Record<string, string[]>;
}> = [
  {
    pattern: /(?:^|\.)github\.com$/i,
    website: "GitHub",
    domain: "software_development"
  },
  {
    pattern: /(?:^|\.)developer\.mozilla\.org$/i,
    website: "MDN Web Docs",
    product: "Web Platform APIs",
    domain: "web_development",
    localizedDomains: {
      "zh-CN": ["developer.mozilla.org"],
      "zh-TW": ["developer.mozilla.org"],
      ja: ["developer.mozilla.org"],
      ko: ["developer.mozilla.org"]
    }
  },
  {
    pattern: /(?:^|\.)react\.dev$/i,
    website: "React Docs",
    product: "React",
    domain: "frontend_development",
    localizedDomains: {
      "zh-CN": ["zh-hans.react.dev"],
      "zh-TW": ["zh-hant.react.dev"],
      ja: ["ja.react.dev"],
      ko: ["ko.react.dev"]
    }
  },
  {
    pattern: /(?:^|\.)typescriptlang\.org$/i,
    website: "TypeScript Docs",
    product: "TypeScript",
    domain: "software_development"
  },
  {
    pattern: /(?:^|\.)nextjs\.org$/i,
    website: "Next.js Docs",
    product: "Next.js",
    domain: "frontend_development"
  },
  {
    pattern: /(?:^|\.)vuejs\.org$/i,
    website: "Vue.js Docs",
    product: "Vue.js",
    domain: "frontend_development",
    localizedDomains: {
      "zh-CN": ["cn.vuejs.org"],
      ja: ["ja.vuejs.org"]
    }
  },
  {
    pattern: /(?:^|\.)rust-lang\.org$|(?:^|\.)docs\.rs$|(?:^|\.)crates\.io$/i,
    website: "Rust Docs",
    product: "Rust",
    domain: "systems_programming"
  },
  {
    pattern: /(?:^|\.)docs\.python\.org$|(?:^|\.)pypi\.org$/i,
    website: "Python Docs",
    product: "Python",
    domain: "software_development",
    localizedDomains: {
      "zh-CN": ["docs.python.org"],
      "zh-TW": ["docs.python.org"]
    }
  },
  {
    pattern: /(?:^|\.)kubernetes\.io$/i,
    website: "Kubernetes Docs",
    product: "Kubernetes",
    domain: "cloud_infrastructure",
    localizedDomains: {
      "zh-CN": ["kubernetes.io"],
      ja: ["kubernetes.io"],
      ko: ["kubernetes.io"]
    }
  },
  {
    pattern: /(?:^|\.)learn\.microsoft\.com$/i,
    website: "Microsoft Learn",
    domain: "software_development",
    localizedDomains: {
      "zh-CN": ["learn.microsoft.com"],
      "zh-TW": ["learn.microsoft.com"]
    }
  },
  {
    pattern: /(?:^|\.)(?:developer\.apple\.com|developer\.android\.com|go\.dev|svelte\.dev|angular\.dev|stackoverflow\.com|npmjs\.com|huggingface\.co)$/i,
    website: "Developer Documentation",
    domain: "software_development"
  },
  {
    pattern: /(?:^|\.)arxiv\.org$/i,
    website: "arXiv",
    domain: "academic_research"
  }
];

export const developerProvider: DomainProvider = {
  id: "developer",
  match(digest) {
    const parsed = parseUrlSafe(digest.url);
    const host = parsed?.hostname.toLowerCase() ?? "";
    if (DEVELOPER_HOST_MAP.some((entry) => entry.pattern.test(host))) {
      return 0.9;
    }
    if (/(?:^|\.)docs\./i.test(host) || /^\/docs(?:\/|$)/i.test(parsed?.pathname ?? "")) {
      return 0.55;
    }
    return 0;
  },
  analyze(digest, targetLanguageCode) {
    const parsed = parseUrlSafe(digest.url);
    const host = parsed?.hostname.toLowerCase() ?? "";
    const pathname = parsed?.pathname ?? "";
    const matched = DEVELOPER_HOST_MAP.find((entry) => entry.pattern.test(host));

    const inferredContext: Partial<PageContextInfo> = {
      website: digest.siteName || matched?.website || host || undefined,
      contentType: host.includes("arxiv.org")
        ? "academic_paper"
        : host.includes("github.com")
          ? "code_repository"
          : host.includes("stackoverflow.com")
            ? "developer_qa"
            : "technical_documentation",
      domain: matched?.domain ?? "software_development"
    };

    if (matched?.product) {
      inferredContext.product = matched.product;
    }

    // Extract GitHub owner/repo context directly from path
    if (/(?:^|\.)github\.com$/i.test(host)) {
      const segs = pathname.split("/").filter(Boolean);
      const reserved = new Set([
        "features",
        "explore",
        "topics",
        "trending",
        "settings",
        "notifications",
        "marketplace",
        "search",
        "login",
        "signup",
        "orgs",
        "organizations"
      ]);
      if (segs.length >= 2 && !reserved.has(segs[0]!.toLowerCase())) {
        inferredContext.publisher = segs[0];
        inferredContext.product = `${segs[0]}/${segs[1]}`;
      }
    }

    const preferredDomains = matched?.localizedDomains?.[targetLanguageCode] ?? [];
    if (preferredDomains.length > 0) {
      inferredContext.officialSites = dedupeStrings(preferredDomains, 6);
    }

    return {
      providerId: "developer",
      inferredContext,
      preferredSources: [
        "Official localized documentation",
        "Upstream repository / specification"
      ],
      preferredDomains: dedupeStrings(preferredDomains, 6),
      searchGuidance: [
        "Preserve API names, CLI flags, code identifiers, and standard library/framework names; verify official localized technical terminology only when an established translation exists."
      ],
      localeAlternateUrls: []
    };
  }
};

export const communityProvider: DomainProvider = {
  id: "community",
  match(digest) {
    const parsed = parseUrlSafe(digest.url);
    const host = parsed?.hostname.toLowerCase() ?? "";
    if (/(?:^|\.)(?:reddit\.com|news\.ycombinator\.com|lobste\.rs|substack\.com|medium\.com)$/i.test(host)) {
      return 0.7;
    }
    return 0;
  },
  analyze(digest) {
    const parsed = parseUrlSafe(digest.url);
    const host = parsed?.hostname.toLowerCase() ?? "";
    const pathname = parsed?.pathname ?? "";
    const inferredContext: Partial<PageContextInfo> = {
      website: digest.siteName || host || undefined,
      contentType: "community_discussion"
    };

    if (/(?:^|\.)reddit\.com$/i.test(host)) {
      inferredContext.website = "Reddit";
      const subMatch = pathname.match(/^\/r\/([^/]+)/i);
      if (subMatch?.[1]) {
        inferredContext.topic = `r/${subMatch[1]}`;
      }
    } else if (/(?:^|\.)news\.ycombinator\.com$/i.test(host)) {
      inferredContext.website = "Hacker News";
      inferredContext.domain = "technology";
    }

    return {
      providerId: "community",
      inferredContext,
      preferredSources: ["Official subject/product sources matching the discussion topic"],
      preferredDomains: [],
      searchGuidance: [
        "Infer the concrete subject matter (game, software project, product, or field) from the subreddit, thread title, links, and body—do NOT leave the domain as generic 'forum'."
      ],
      localeAlternateUrls: []
    };
  }
};

export const genericProvider: DomainProvider = {
  id: "generic",
  match() {
    return 0.1;
  },
  analyze(digest) {
    const parsed = parseUrlSafe(digest.url);
    return {
      providerId: "generic",
      inferredContext: {
        website: digest.siteName || parsed?.hostname || undefined
      },
      preferredSources: [],
      preferredDomains: [],
      searchGuidance: [],
      localeAlternateUrls: []
    };
  }
};

export const DEFAULT_DOMAIN_PROVIDERS: readonly DomainProvider[] = [
  gamingProvider,
  developerProvider,
  communityProvider,
  genericProvider
];

export function resolveDomainHints(
  digest: PageDigest,
  targetLanguageCode: string,
  providers: readonly DomainProvider[] = DEFAULT_DOMAIN_PROVIDERS
): DomainHintResult {
  let bestProvider: DomainProvider = genericProvider;
  let bestScore = -1;

  for (const provider of providers) {
    const score = provider.match(digest, targetLanguageCode);
    if (score > bestScore) {
      bestScore = score;
      bestProvider = provider;
    }
  }

  const base = bestProvider.analyze(digest, targetLanguageCode);

  // Merge hreflang alternate-locale intelligence for any site (parallel official page discovery)
  const matchingAlts = extractMatchingAlternateLocales(digest.alternateLocales, targetLanguageCode);
  const altUrls = dedupeStrings(matchingAlts.map((a) => a.href), 4);
  const altDomains = dedupeStrings(
    altUrls
      .map((u) => parseUrlSafe(u)?.hostname.toLowerCase() ?? "")
      .filter(Boolean),
    4
  );

  const preferredDomains = dedupeStrings([...altDomains, ...base.preferredDomains], 8);
  const preferredSources = dedupeStrings(
    [
      ...altUrls.map((u) => `Localized alternate page (${u})`),
      ...base.preferredSources
    ],
    6
  );

  const inferredContext: Partial<PageContextInfo> = {
    ...base.inferredContext,
    ...(preferredDomains.length > 0
      ? {
          officialSites: dedupeStrings(
            [...(base.inferredContext.officialSites ?? []), ...preferredDomains],
            6
          )
        }
      : {})
  };

  return {
    providerId: base.providerId,
    inferredContext,
    preferredSources,
    preferredDomains,
    searchGuidance: base.searchGuidance,
    localeAlternateUrls: altUrls
  };
}

/**
 * Extracts normalized cross-site semantic domain slugs (e.g. `world_of_warcraft`, `warcraft`)
 * from a PageContextInfo or TranslationBrief for cross-site terminology reuse.
 */
export function deriveSemanticDomainSlugs(
  source: Pick<TranslationBrief, "domain" | "pageContext"> | Partial<PageContextInfo> | undefined
): string[] {
  if (!source) return [];
  const rawCandidates: string[] = [];

  if ("pageContext" in source && source.pageContext) {
    if (source.pageContext.product) rawCandidates.push(source.pageContext.product);
    if (source.pageContext.franchise) rawCandidates.push(source.pageContext.franchise);
    if (source.pageContext.domain) rawCandidates.push(source.pageContext.domain);
  }
  if ("product" in source && typeof source.product === "string") {
    rawCandidates.push(source.product);
  }
  if ("franchise" in source && typeof source.franchise === "string") {
    rawCandidates.push(source.franchise);
  }
  if ("domain" in source && typeof source.domain === "string") {
    rawCandidates.push(source.domain);
    // Split composite domains like "Video Games / World of Warcraft" or "World of Warcraft — Blizzard"
    for (const part of source.domain.split(/[/—–|·•()]+/)) {
      if (part.trim()) rawCandidates.push(part.trim());
    }
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawCandidates) {
    const slug = normalizeDomainSlug(raw);
    if (!isMeaningfulDomainSlug(slug) || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
    if (out.length >= 4) break;
  }
  return out;
}

/**
 * Matches already-cached cross-site semantic domain slugs against a new page's digest
 * and domain hints so verified terminology can be reused across sites (e.g. Wowhead ->
 * Blizzard News -> Reddit r/wow -> Icy Veins) before calling any external search.
 */
export function matchCachedDomainSlugs(
  digest: PageDigest,
  domainHints: DomainHintResult | undefined,
  availableSlugs: string[]
): string[] {
  if (availableSlugs.length === 0) return [];

  const availableSet = new Set(availableSlugs);
  const matched: string[] = [];
  const seen = new Set<string>();
  const add = (slug: string) => {
    if (!availableSet.has(slug) || seen.has(slug)) return;
    seen.add(slug);
    matched.push(slug);
  };

  // 1. Direct match from DomainProvider inferred context (highest precision)
  for (const slug of deriveSemanticDomainSlugs(domainHints?.inferredContext)) {
    add(slug);
  }

  // 2. Substring / token match against page digest signals
  const signalText = [
    digest.url,
    digest.title,
    digest.siteName,
    digest.description,
    ...(digest.breadcrumbs ?? []),
    ...(digest.tags ?? []),
    ...(digest.structuredEntities ?? []),
    ...digest.headings.slice(0, 10),
    ...digest.candidateTerms.slice(0, 20),
    ...(digest.keyLinks ?? []).slice(0, 10).map((l) => `${l.text} ${l.href}`)
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  const normalizedSignal = `_${normalizeDomainSlug(signalText)}_`;
  const compactSignal = signalText.replace(/[^a-z0-9\u3400-\u9fff]+/g, "");

  for (const slug of availableSlugs) {
    if (seen.has(slug) || !isMeaningfulDomainSlug(slug)) continue;
    if (normalizedSignal.includes(`_${slug}_`)) {
      add(slug);
      continue;
    }
    const compactSlug = slug.replace(/_/g, "");
    if (compactSlug.length >= 5 && compactSignal.includes(compactSlug)) {
      add(slug);
    }
  }

  return matched.slice(0, 4);
}
