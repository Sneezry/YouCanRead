import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { analyzePageContext, extractSearchHighlightTerms } from "../src/background/contextAnalyzer.js";
import { resolveDomainHints } from "../src/background/domainProviders.js";
import {
  buildTranslationSystemPrompt,
  translateBatch
} from "../src/background/translator.js";
import {
  classifySearchResultSource,
  isSearchProviderCoolingDown,
  isStrongTargetLanguageResult,
  lookupOfficialTerm,
  parseDuckDuckGoHtml,
  parseExaMcpResults,
  parseFirecrawlMcpResults,
  parseMcpRpcEnvelope,
  parseParallelMcpResults,
  rankSearchResults,
  resetSearchProviderHealth,
  sanitizeSearchQueryOperators,
  sanitizeWikipediaFallbackQuery,
  searchWeb
} from "../src/background/webSearch.js";
import {
  isStrictFormalBriefTone,
  resolveTranslationTemperature
} from "../src/shared/translationStyle.js";
import type {
  GitHubAuthState,
  ModelOption,
  PageDigest,
  TranslationBrief
} from "../src/shared/types.js";

const originalFetch = globalThis.fetch;

function installMockChromeStorage() {
  const map = new Map<string, any>();
  const area = {
    async get(k?: string) {
      return k && map.has(k) ? { [k]: map.get(k) } : Object.fromEntries(map.entries());
    },
    async set(items: Record<string, any>) {
      for (const [k, v] of Object.entries(items)) map.set(k, v);
    },
    async remove(k: string | string[]) {
      for (const key of Array.isArray(k) ? k : [k]) map.delete(key);
    }
  };
  (globalThis as any).chrome = { storage: { local: area, session: area } };
}

beforeEach(() => {
  installMockChromeStorage();
  resetSearchProviderHealth();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

describe("webSearch, contextAnalyzer & translator", () => {
  it("parses DuckDuckGo HTML without DOMParser and unwraps redirect URLs", () => {
    const sampleHtml = `
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fsilksong.huijiwiki.com%2Fwiki%2FHornet&amp;rut=abc">大黄蜂 (丝之歌) &amp; 灰机wiki</a>
        <a class="result__snippet">《空洞骑士：丝之歌》主角 <b>大黄蜂</b> (Hornet) 的技能与背景介绍。</a>
      </div>
      <div class="result">
        <a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=spam">Ad Result</a>
      </div>
    `;

    const hits = parseDuckDuckGoHtml(sampleHtml, 5);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.title).toBe("大黄蜂 (丝之歌) & 灰机wiki");
    expect(hits[0]?.url).toBe("https://silksong.huijiwiki.com/wiki/Hornet");
    expect(hits[0]?.snippet).toContain("大黄蜂");
  });

  it("resolves official terminology via Wikidata and Wikipedia langlinks", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("wbsearchentities")) {
        return jsonResponse({
          search: [{ id: "Q62022985", label: "Hollow Knight: Silksong", description: "video game" }]
        });
      }
      if (url.includes("wbgetentities")) {
        return jsonResponse({
          entities: {
            Q62022985: {
              labels: {
                "zh-hans": { value: "空洞骑士：丝之歌" },
                en: { value: "Hollow Knight: Silksong" }
              },
              aliases: {
                "zh-cn": [{ value: "丝之歌" }]
              },
              descriptions: {
                "zh-hans": { value: "Team Cherry 开发的类银河战士恶魔城游戏" }
              }
            }
          }
        });
      }
      if (url.includes("en.wikipedia.org")) {
        return jsonResponse({
          query: {
            pages: [
              {
                title: "Hollow Knight: Silksong",
                langlinks: [{ lang: "zh", title: "空洞骑士：丝之歌" }]
              }
            ]
          }
        });
      }
      if (url.includes("zh.wikipedia.org")) {
        return jsonResponse({
          query: {
            converted: [{ from: "空洞骑士：丝之歌", to: "空洞骑士：丝之歌" }],
            pages: [{ title: "空洞骑士：丝之歌", extract: "《空洞骑士：丝之歌》是一款动作冒险游戏。" }]
          }
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const matches = await lookupOfficialTerm("Hollow Knight: Silksong", "zh-CN", "en");
    expect(matches.length).toBeGreaterThanOrEqual(1);
    expect(matches.some((m) => m.targetLabel === "空洞骑士：丝之歌")).toBe(true);
    expect(matches.some((m) => m.source === "wikidata")).toBe(true);
  });

  it("runs context analysis tool loop and applies glossary during batch translation", async () => {
    let llmCall = 0;
    let translateRequestBody = "";

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/copilot_internal/v2/token")) {
        return jsonResponse({
          token: "tid=jwt",
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          endpoints: { api: "https://api.githubcopilot.com" }
        });
      }
      if (url.includes("wbsearchentities")) {
        return jsonResponse({ search: [{ id: "Q1", label: "Malenia", description: "Elden Ring boss" }] });
      }
      if (url.includes("wbgetentities")) {
        return jsonResponse({
          entities: {
            Q1: {
              labels: { "zh-hans": { value: "玛莲妮亚" } },
              descriptions: { "zh-hans": { value: "艾尔登法环中的半神头目" } }
            }
          }
        });
      }
      if (url.includes("wikipedia.org")) {
        return jsonResponse({ query: { pages: [] } });
      }
      if (url === "https://api.githubcopilot.com/chat/completions") {
        llmCall++;
        const rawBody = String(init?.body ?? "");
        if (llmCall === 1) {
          return jsonResponse({
            choices: [
              {
                message: {
                  content: "",
                  tool_calls: [
                    {
                      id: "tc_1",
                      type: "function",
                      function: {
                        name: "lookup_official_term",
                        arguments: '{"query":"Malenia","source_lang":"en"}'
                      }
                    }
                  ]
                }
              }
            ]
          });
        }
        if (llmCall === 2) {
          return jsonResponse({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    domain: "Video Game / Elden Ring",
                    summary: "Elden Ring boss guide for Malenia",
                    tone: "Informative game guide",
                    styleRules: ["Use official Simplified Chinese Elden Ring terminology."],
                    glossary: [
                      { source: "Malenia", target: "玛莲妮亚", note: "Boss name" },
                      { source: "Scarlet Rot", target: "猩红腐败", note: "Status effect" }
                    ]
                  })
                }
              }
            ]
          });
        }
        translateRequestBody = rawBody;
        return jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  translations: {
                    "b-0": "<t0>挑战</t0><t1>玛莲妮亚</t1><t2>前请准备好解除猩红腐败。</t2>"
                  }
                })
              }
            }
          ]
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const auth: GitHubAuthState = {
      accessToken: "gho_token",
      provider: "copilot",
      apiBaseUrl: "https://api.githubcopilot.com",
      user: { login: "tester", name: "Tester", avatarUrl: "" }
    };
    const model: ModelOption = {
      id: "gpt-4.1",
      name: "GPT-4.1",
      provider: "copilot",
      endpoint: "chat-completions",
      supportsTools: true
    };
    const digest: PageDigest = {
      url: "https://eldenring.wiki.fextralife.com/Malenia",
      lang: "en",
      title: "Malenia Blade of Miquella | Elden Ring Wiki",
      siteName: "Elden Ring Wiki",
      description: "Boss guide",
      headings: ["Malenia, Blade of Miquella"],
      sampleText: "Prepare to cure Scarlet Rot before fighting Malenia.",
      candidateTerms: ["Malenia", "Scarlet Rot", "Elden Ring"]
    };

    const progressEvents: Array<{ stage: string; message: string; terms?: string[] }> = [];
    const brief = await analyzePageContext({
      auth,
      model,
      targetLanguage: "zh-CN",
      digest,
      onProgress: (ev) => progressEvents.push(ev)
    });
    expect(brief.glossary.find((g) => g.source === "Malenia")?.target).toBe("玛莲妮亚");
    expect(brief.searchedTerms).toContain("Malenia");
    expect(progressEvents.map((e) => e.stage)).toEqual(["analyzing", "searching", "refining"]);
    expect(progressEvents[1]?.terms).toContain("Malenia");
    expect(progressEvents[0]?.message).toBe("Understanding page content");
    expect(progressEvents[1]?.message).toBe("Verifying terminology");
    expect(progressEvents[1]?.message).not.toContain("Malenia");
    expect(progressEvents[2]?.message).toBe("Aligning translation style");

    const translated = await translateBatch({
      auth,
      model,
      payload: {
        sessionId: "s1",
        targetLanguage: "zh-CN",
        brief,
        items: [
          {
            id: "b-0",
            text: "<t0>Before fighting </t0><t1>Malenia</t1><t2>, prepare to cure Scarlet Rot.</t2>",
            role: "paragraph",
            hasSlots: true,
            slotCount: 3
          }
        ]
      }
    });

    expect(translateRequestBody).toContain("玛莲妮亚");
    expect(translateRequestBody).toContain("猩红腐败");
    expect(translated["b-0"]).toBe("<t0>挑战</t0><t1>玛莲妮亚</t1><t2>前请准备好解除猩红腐败。</t2>");
  });

  it("extracts exact on-page terms for Stage 2 highlight boxes from search tool calls", () => {
    const terms = extractSearchHighlightTerms(
      [
        { name: "lookup_official_term", query: "Malenia" },
        { name: "web_search", query: "Scarlet Rot Elden Ring 中文译名", term: "Scarlet Rot" },
        { name: "web_search", query: "Haligtree official Chinese wiki" },
        { name: "web_search", query: "Protocol setup 中文" },
        { name: "web_search", query: "Miquella 翻译" }
      ],
      ["Malenia", "Scarlet Rot", "Haligtree", "Rot"]
    );

    expect(terms).toEqual([
      "Malenia",
      "Scarlet Rot",
      "Haligtree",
      "Protocol setup",
      "Miquella"
    ]);
    // "Rot" must not falsely match inside "Protocol"
    expect(terms).not.toContain("Rot");
  });

  it("injects genre-adaptive style guidance in Stage 1 (both tool-calling and fallback) and calibrates Stage 3 prompt & temperature", async () => {
    const capturedBodies: Array<Record<string, any>> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/copilot_internal/v2/token")) {
        return jsonResponse({
          token: "tid=jwt",
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          endpoints: { api: "https://api.githubcopilot.com" }
        });
      }
      if (url === "https://api.githubcopilot.com/chat/completions") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, any>;
        capturedBodies.push(parsed);
        const sysPrompt = String(parsed.messages?.[0]?.content ?? "");
        if (sysPrompt.includes("expert webpage translator")) {
          return jsonResponse({
            choices: [{ message: { content: JSON.stringify({ translations: { "b-0": "译文" } }) } }]
          });
        }
        return jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  domain: "Official API Docs",
                  summary: "Reference documentation",
                  tone: "Rigorous, formal technical documentation; no jokes",
                  styleRules: ["Keep API names exact and avoid playful phrasing."],
                  glossary: [],
                  searchQueries: []
                })
              }
            }
          ]
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const auth: GitHubAuthState = {
      accessToken: "gho_token",
      provider: "copilot",
      apiBaseUrl: "https://api.githubcopilot.com",
      user: { login: "tester", name: "Tester", avatarUrl: "" }
    };
    const toolModel: ModelOption = {
      id: "gpt-4.1",
      name: "GPT-4.1",
      provider: "copilot",
      endpoint: "chat-completions",
      supportsTools: true
    };
    const fallbackModel: ModelOption = {
      ...toolModel,
      id: "no-tools-model",
      supportsTools: false
    };
    const digest: PageDigest = {
      url: "https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API",
      lang: "en",
      title: "Fetch API - MDN",
      siteName: "MDN Web Docs",
      description: "Fetch API reference",
      headings: ["Fetch API"],
      sampleText: "The Fetch API provides an interface for fetching resources.",
      candidateTerms: ["Fetch API"]
    };

    const brief = await analyzePageContext({
      auth,
      model: toolModel,
      targetLanguage: "zh-CN",
      translationStyle: "humorous",
      digest
    });
    const toolSystemPrompt = String(capturedBodies[0]?.messages?.[0]?.content ?? "");
    expect(toolSystemPrompt).toContain("Witty & Humorous (strictly calibrated to page genre");
    expect(toolSystemPrompt).toContain("Strict/formal genres");
    expect(toolSystemPrompt).toContain("Semi-formal genres");
    expect(toolSystemPrompt).toContain("Casual/community genres");

    // Non-tool fallback model also receives the same genre-adaptive style guidance
    await analyzePageContext({
      auth,
      model: fallbackModel,
      targetLanguage: "zh-CN",
      translationStyle: "humorous",
      digest
    });
    const fallbackSystemPrompt = String(capturedBodies[1]?.messages?.[0]?.content ?? "");
    expect(fallbackSystemPrompt).toContain("Witty & Humorous (strictly calibrated to page genre");

    // Balanced style preserves byte-identical Stage 3 prompt; non-default adds directive + UI guardrail
    const promptDefault = buildTranslationSystemPrompt("zh-CN", brief);
    const promptBalanced = buildTranslationSystemPrompt("zh-CN", brief, "balanced");
    const promptHumorous = buildTranslationSystemPrompt("zh-CN", brief, "humorous");
    expect(promptBalanced).toBe(promptDefault);
    expect(promptHumorous).toContain("Witty & Humorous (context-adaptive)");
    expect(promptHumorous).toContain("never add jokes to role='ui' or role='table-cell'");

    // Strict formal doc keeps conservative 0.15 temperature even when user chose humorous
    await translateBatch({
      auth,
      model: toolModel,
      payload: {
        sessionId: "s-doc",
        targetLanguage: "zh-CN",
        translationStyle: "humorous",
        brief,
        items: [{ id: "b-0", text: "Fetch resources.", role: "paragraph", hasSlots: false, slotCount: 1 }]
      }
    });
    expect(capturedBodies[2]?.temperature).toBe(0.15);

    // Semi-formal tech blog with light wit unlocks 0.28 temperature
    const wittyBlogBrief: TranslationBrief = {
      ...brief,
      domain: "Engineering Blog",
      tone: "Rigorous technical prose with light wit"
    };
    await translateBatch({
      auth,
      model: toolModel,
      payload: {
        sessionId: "s-blog",
        targetLanguage: "zh-CN",
        translationStyle: "humorous",
        brief: wittyBlogBrief,
        items: [{ id: "b-0", text: "Deploying on Friday.", role: "paragraph", hasSlots: false, slotCount: 1 }]
      }
    });
    expect(capturedBodies[3]?.temperature).toBe(0.28);

    // Direct temperature & tone classification checks
    expect(isStrictFormalBriefTone("严谨正式的技术文档风格，不玩梗、不加幽默")).toBe(true);
    expect(isStrictFormalBriefTone("Formal API reference, no jokes or humor")).toBe(true);
    expect(isStrictFormalBriefTone("技术严谨但带点轻松幽默的博客风格")).toBe(false);
    expect(resolveTranslationTemperature("balanced", wittyBlogBrief.tone)).toBe(0.15);
    expect(resolveTranslationTemperature("professional", wittyBlogBrief.tone)).toBe(0.12);
    expect(resolveTranslationTemperature("casual", brief.tone)).toBe(0.15);
    expect(resolveTranslationTemperature("casual", "Conversational forum discussion")).toBe(0.22);
    expect(resolveTranslationTemperature("humorous", brief.tone)).toBe(0.15);
    expect(resolveTranslationTemperature("humorous", "Playful Reddit thread")).toBe(0.28);
  });

  it("ranks official and wiki sources above community/web and retries site:-restricted zero-hit searches", async () => {
    expect(classifySearchResultSource("https://wow.blizzard.cn/zh-cn/news/midnight").sourceTier).toBe("official");
    expect(classifySearchResultSource("https://warcraft.wiki.gg/wiki/World_of_Warcraft:_Midnight").sourceTier).toBe("wiki");
    expect(classifySearchResultSource("https://www.reddit.com/r/wow/comments/abc").sourceTier).toBe("community");
    expect(sanitizeWikipediaFallbackQuery('site:wow.blizzard.cn "World of Warcraft: Midnight" 中文')).toBe(
      "World of Warcraft: Midnight"
    );

    const ranked = rankSearchResults(
      [
        {
          title: "Midnight discussion",
          url: "https://www.reddit.com/r/wow/comments/123",
          snippet: "People talking about Midnight"
        },
        {
          title: "魔兽世界：至暗之夜 - 维基百科",
          url: "https://zh.wikipedia.org/wiki/魔兽世界：至暗之夜",
          snippet: "《魔兽世界：至暗之夜》是暴雪娱乐推出的资料片"
        },
        {
          title: "《魔兽世界：至暗之夜》官方前瞻",
          url: "https://wow.blizzard.cn/zh-cn/news/midnight",
          snippet: "探索《至暗之夜》奎尔萨拉斯全新区域"
        }
      ],
      { targetLanguage: "zh-CN", preferredDomains: ["wow.blizzard.cn", "warcraft.wiki.gg"] }
    );
    expect(ranked[0]?.url).toContain("wow.blizzard.cn");
    expect(ranked[0]?.sourceTier).toBe("official");
    expect(ranked[1]?.sourceTier).toBe("wiki");
    expect(ranked[2]?.sourceTier).toBe("community");

    const requestedQueries: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("html.duckduckgo.com")) {
        const q = new URL(url).searchParams.get("q") ?? "";
        requestedQueries.push(q);
        if (q.includes("site:")) {
          return new Response("<html><body>No results</body></html>", { status: 200 });
        }
        return new Response(
          `<div class="result">
             <a class="result__a" href="https://wow.blizzard.cn/zh-cn/news/midnight">魔兽世界：至暗之夜</a>
             <a class="result__snippet">《魔兽世界：至暗之夜》官方中文公告</a>
           </div>`,
          { status: 200 }
        );
      }
      return jsonResponse({});
    }) as typeof fetch;

    const results = await searchWeb('site:wow.blizzard.cn "World of Warcraft: Midnight" 官方中文', {
      targetLanguage: "zh-CN",
      preferredDomains: ["wow.blizzard.cn"]
    });
    expect(requestedQueries).toHaveLength(2);
    expect(requestedQueries[0]).toContain("site:wow.blizzard.cn");
    expect(requestedQueries[1]).not.toContain("site:");
    expect(results[0]?.title).toContain("至暗之夜");
    expect(results[0]?.sourceTier).toBe("official");
  });

  it("re-ranks Wikidata lookup candidates using contextHint so game expansion beats time-of-day", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("wikidata.org/w/api.php") && url.includes("wbsearchentities")) {
        return jsonResponse({
          search: [
            { id: "Q36402", label: "midnight", description: "transition time from one day to the next" },
            {
              id: "Q123354000",
              label: "World of Warcraft: Midnight",
              description: "eleventh expansion pack for the video game World of Warcraft"
            }
          ]
        });
      }
      if (url.includes("wikidata.org/w/api.php") && url.includes("wbgetentities")) {
        return jsonResponse({
          entities: {
            Q36402: {
              labels: { en: { value: "midnight" }, "zh-cn": { value: "午夜" } },
              descriptions: { en: { value: "transition time from one day to the next" } }
            },
            Q123354000: {
              labels: {
                en: { value: "World of Warcraft: Midnight" },
                "zh-cn": { value: "魔兽世界：至暗之夜" }
              },
              descriptions: {
                en: { value: "eleventh expansion pack for the video game World of Warcraft" }
              }
            }
          }
        });
      }
      return jsonResponse({ query: { search: [] } });
    }) as typeof fetch;

    const matches = await lookupOfficialTerm(
      "Midnight",
      "zh-CN",
      "en",
      undefined,
      undefined,
      "World of Warcraft expansion"
    );
    expect(matches[0]?.qid).toBe("Q123354000");
    expect(matches[0]?.targetLabel).toBe("魔兽世界：至暗之夜");
  });

  it("disambiguates Wowhead Midnight as 至暗之夜 with verified evidence, strips hallucinated citations, and constrains Stage 3 by entity sense", async () => {
    const capturedPrompts: string[] = [];
    let llmCall = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("html.duckduckgo.com")) {
        return new Response(
          `<div class="result">
             <a class="result__a" href="https://wow.blizzard.cn/zh-cn/news/midnight">《魔兽世界：至暗之夜》官方前瞻</a>
             <a class="result__snippet">暴雪公布《魔兽世界：至暗之夜》(World of Warcraft: Midnight) 资料片详情。</a>
           </div>`,
          { status: 200 }
        );
      }
      if (url.includes("/chat/completions")) {
        llmCall++;
        const parsed = JSON.parse(String(init?.body ?? "{}"));
        capturedPrompts.push(String(parsed.messages?.[1]?.content ?? ""));
        if (llmCall === 1) {
          return jsonResponse({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_wow_1",
                      type: "function",
                      function: {
                        name: "web_search",
                        arguments: JSON.stringify({
                          query: 'site:wow.blizzard.cn "World of Warcraft: Midnight" 官方中文',
                          term: "Midnight",
                          canonical_name: "World of Warcraft: Midnight",
                          domain: "World of Warcraft"
                        })
                      }
                    }
                  ]
                }
              }
            ]
          });
        }
        return jsonResponse({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  domain: "news",
                  pageContext: {
                    siteType: "gaming_news",
                    domain: "World of Warcraft",
                    product: "World of Warcraft",
                    franchise: "Warcraft"
                  },
                  summary: "Wowhead news article covering the World of Warcraft: Midnight expansion.",
                  tone: "Gaming news reporting",
                  styleRules: ["Use official Blizzard China World of Warcraft terminology"],
                  glossary: [
                    {
                      source: "Midnight",
                      canonicalName: "World of Warcraft: Midnight",
                      entityType: "game_expansion",
                      domain: "World of Warcraft",
                      target: "至暗之夜",
                      confidence: "high",
                      verified: true,
                      sourceType: "official",
                      sourceUrl: "https://wow.blizzard.cn/zh-cn/news/midnight",
                      note: "Only when referring to the WoW expansion, not the time of day"
                    },
                    {
                      source: "FakeTerm",
                      target: "编造译名",
                      confidence: "high",
                      verified: true,
                      sourceType: "official",
                      sourceUrl: "https://unseen-hallucinated.example/fake"
                    },
                    {
                      source: "UnsearchedTerm",
                      target: "未检索词",
                      confidence: "high",
                      verified: true,
                      sourceType: "wiki"
                    },
                    {
                      source: "LowGuess",
                      target: "乱猜词",
                      confidence: "low",
                      verified: false,
                      sourceType: "model"
                    }
                  ]
                })
              }
            }
          ]
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const digest: PageDigest = {
      url: "https://www.wowhead.com/news/midnight-expansion-overview-345678",
      lang: "en",
      title: "World of Warcraft: Midnight Expansion Overview - Wowhead",
      siteName: "Wowhead",
      description: "Details on the upcoming WoW expansion Midnight.",
      headings: ["Midnight Launch Details"],
      breadcrumbs: ["WoW", "News", "Midnight"],
      tags: ["World of Warcraft", "Worldsoul Saga"],
      structuredEntities: ["World of Warcraft"],
      sampleText: "Midnight launches next year; servers open at midnight PST.",
      candidateTerms: ["World of Warcraft", "Midnight"]
    };
    const domainHints = resolveDomainHints(digest, "zh-CN");
    const auth: GitHubAuthState = {
      accessToken: "gho_test",
      tokenType: "bearer",
      scope: "read:user",
      copilotToken: "cop_tok",
      copilotExpiresAt: Date.now() + 600_000,
      copilotApiBase: "https://api.githubcopilot.com",
      user: { login: "tester", name: "Tester", avatarUrl: "" }
    };
    const model: ModelOption = {
      id: "gpt-4.1",
      name: "GPT-4.1",
      provider: "copilot",
      endpoint: "chat-completions",
      supportsTools: true
    };

    const brief = await analyzePageContext({
      auth,
      model,
      targetLanguage: "zh-CN",
      digest,
      domainHints
    });

    // Digest prompt includes breadcrumbs, tags, JSON-LD, and DomainProvider hints
    expect(capturedPrompts[0]).toContain("Breadcrumbs: WoW > News > Midnight");
    expect(capturedPrompts[0]).toContain("Structural domain hints (gaming)");
    expect(capturedPrompts[0]).toContain("wow.blizzard.cn");

    // Generic "news" domain was enriched from pageContext/domainHints
    expect(brief.domain).toContain("World of Warcraft");

    // Verified official entry preserved cleanly
    const midnight = brief.glossary.find((g) => g.source === "Midnight");
    expect(midnight?.target).toBe("至暗之夜");
    expect(midnight?.canonicalName).toBe("World of Warcraft: Midnight");
    expect(midnight?.verified).toBe(true);
    expect(midnight?.sourceType).toBe("official");
    expect(midnight?.sourceUrl).toBe("https://wow.blizzard.cn/zh-cn/news/midnight");

    // Fabricated sourceUrl was stripped and fake official claim downgraded
    const fakeTerm = brief.glossary.find((g) => g.source === "FakeTerm");
    expect(fakeTerm?.sourceUrl).toBeUndefined();
    expect(fakeTerm?.verified).toBe(false);
    expect(fakeTerm?.sourceType).toBe("model");

    // Unsearched term cannot piggyback on Midnight's search to claim verified/wiki
    const unsearched = brief.glossary.find((g) => g.source === "UnsearchedTerm");
    expect(unsearched?.verified).toBe(false);
    expect(unsearched?.sourceType).toBe("model");

    // Low-confidence unverified guess was dropped
    expect(brief.glossary.find((g) => g.source === "LowGuess")).toBeUndefined();

    // Search highlight extraction strips site: and maps composite query to on-page "Midnight"
    expect(
      extractSearchHighlightTerms(
        [
          {
            toolName: "web_search",
            query: 'site:wow.blizzard.cn "World of Warcraft: Midnight" 官方中文'
          }
        ],
        digest.candidateTerms
      )
    ).toContain("Midnight");

    // Stage 3 prompt encodes entity metadata & sense-constrained rule
    const stage3Prompt = buildTranslationSystemPrompt("zh-CN", brief);
    expect(stage3Prompt).toContain("World of Warcraft: Midnight");
    expect(stage3Prompt).toContain("至暗之夜");
    expect(stage3Prompt).toContain(
      "apply each mapping ONLY when the term in context refers to that specific entity/sense"
    );
  });

  it("short-circuits Stage 2 search tool calls using pre-network lookupCachedTerm without external HTTP", async () => {
    let externalSearchCalls = 0;
    let llmCall = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (
        url.includes("mcp.firecrawl.dev") ||
        url.includes("mcp.parallel.ai") ||
        url.includes("mcp.exa.ai") ||
        url.includes("duckduckgo") ||
        url.includes("wikidata") ||
        url.includes("wikipedia")
      ) {
        externalSearchCalls++;
        return new Response("should not be called", { status: 500 });
      }
      if (url.includes("/chat/completions")) {
        llmCall++;
        if (llmCall === 1) {
          return jsonResponse({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_cached_1",
                      type: "function",
                      function: {
                        name: "web_search",
                        arguments: JSON.stringify({
                          query: "World of Warcraft Midnight 官方中文",
                          term: "Midnight",
                          domain: "World of Warcraft"
                        })
                      }
                    }
                  ]
                }
              }
            ]
          });
        }
        return jsonResponse({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  domain: "World of Warcraft",
                  summary: "WoW Reddit discussion about Midnight.",
                  tone: "Community forum discussion",
                  styleRules: [],
                  glossary: [
                    {
                      source: "Midnight",
                      canonicalName: "World of Warcraft: Midnight",
                      entityType: "game_expansion",
                      domain: "World of Warcraft",
                      target: "至暗之夜",
                      confidence: "high",
                      verified: true,
                      sourceType: "official",
                      sourceUrl: "https://wow.blizzard.cn/zh-cn/news/midnight"
                    }
                  ]
                })
              }
            }
          ]
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const brief = await analyzePageContext({
      auth: {
        accessToken: "gho_test",
        tokenType: "bearer",
        scope: "read:user",
        copilotToken: "cop_tok",
        copilotExpiresAt: Date.now() + 600_000,
        copilotApiBase: "https://api.githubcopilot.com",
        user: { login: "tester", name: "Tester", avatarUrl: "" }
      },
      model: {
        id: "gpt-4.1",
        name: "GPT-4.1",
        provider: "copilot",
        endpoint: "chat-completions",
        supportsTools: true
      },
      targetLanguage: "zh-CN",
      digest: {
        url: "https://www.reddit.com/r/wow/comments/xyz/midnight_beta/",
        lang: "en",
        title: "Midnight Beta Impressions : wow",
        siteName: "Reddit",
        description: "",
        headings: ["Midnight Beta Impressions"],
        sampleText: "Midnight looks great so far!",
        candidateTerms: ["Midnight"]
      },
      lookupCachedTerm: async ({ term, domain }) => {
        if (term === "Midnight" && domain === "World of Warcraft") {
          return {
            source: "Midnight",
            canonicalName: "World of Warcraft: Midnight",
            entityType: "game_expansion",
            domain: "World of Warcraft",
            target: "至暗之夜",
            confidence: "high",
            verified: true,
            sourceType: "official",
            sourceUrl: "https://wow.blizzard.cn/zh-cn/news/midnight"
          };
        }
        return null;
      }
    });

    expect(externalSearchCalls).toBe(0);
    const midnight = brief.glossary.find((g) => g.source === "Midnight");
    expect(midnight?.target).toBe("至暗之夜");
    expect(midnight?.verified).toBe(true);
    expect(midnight?.sourceType).toBe("official");
  });

  it("parses Firecrawl, Parallel, and Exa keyless MCP payloads (JSON & SSE) and separates zh-CN vs zh-TW official sources", () => {
    const sse = [
      "event: message",
      'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}',
      "",
      "event: message",
      'data: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\\"ok\\":true}"}]}}',
      ""
    ].join("\n");
    const env = parseMcpRpcEnvelope(sse, "text/event-stream");
    expect(env?.result?.content?.[0]?.text).toBe('{"ok":true}');

    const fc = parseFirecrawlMcpResults(
      JSON.stringify({
        success: true,
        data: {
          web: [
            {
              url: "https://wow.blizzard.cn/news/24264422/",
              title: "紊乱时间流现已开放",
              description: "青铜龙军团又一次发现时间流变得越发紊乱。"
            }
          ]
        }
      })
    );
    expect(fc).toHaveLength(1);
    expect(fc[0]?.source).toBe("firecrawl");
    expect(fc[0]?.title).toBe("紊乱时间流现已开放");

    const par = parseParallelMcpResults(
      JSON.stringify({
        search_id: "s1",
        results: [
          {
            url: "https://wow.blizzard.cn/news/24315283/index.html",
            title: "12月3日至1月28日期间 共赴紊乱时间流",
            excerpts: ["# 12月3日至1月28日期间 共赴紊乱时间流\n\n活动期间玩家可参与时空漫游。"]
          }
        ]
      })
    );
    expect(par).toHaveLength(1);
    expect(par[0]?.source).toBe("parallel");
    expect(par[0]?.snippet).toContain("时空漫游");

    const exa = parseExaMcpResults(
      [
        "Title: 《魔兽世界》：“无限”现已全球同步上线",
        "URL: https://wow.blizzard.cn/forever/",
        "Published: N/A",
        "Highlights:",
        "探索焕然一新的艾泽拉斯。",
        "---",
        "Title: World of Warcraft: Forever",
        "URL: https://worldofwarcraft.blizzard.com/zh-tw/forever",
        "Highlights:",
        "《魔獸世界：永恆》正式推出。"
      ].join("\n")
    );
    expect(exa).toHaveLength(2);
    expect(exa[0]?.source).toBe("exa");
    expect(exa[0]?.url).toBe("https://wow.blizzard.cn/forever/");
    expect(exa[1]?.url).toBe("https://worldofwarcraft.blizzard.com/zh-tw/forever");

    const zhCnRanked = rankSearchResults(
      [
        {
          title: "《魔獸世界：永恆》",
          url: "https://worldofwarcraft.blizzard.com/zh-tw/forever",
          snippet: "台服官方頁面",
          source: "firecrawl"
        },
        {
          title: "《魔兽世界》：“无限”现已全球同步上线",
          url: "https://wow.blizzard.cn/forever/",
          snippet: "国服官方公告",
          source: "firecrawl"
        }
      ],
      { targetLanguageCode: "zh-CN" }
    );
    expect(zhCnRanked[0]?.url).toBe("https://wow.blizzard.cn/forever/");

    const zhTwRanked = rankSearchResults(zhCnRanked, { targetLanguageCode: "zh-TW" });
    expect(zhTwRanked[0]?.url).toBe("https://worldofwarcraft.blizzard.com/zh-tw/forever");
  });

  it("fails over across Parallel -> Exa -> Firecrawl -> DDG -> Wikipedia with cooldown circuit breaking and relaxes site: on healthy MCP", async () => {
    const calledUrls: string[] = [];
    const parallelQueries: string[] = [];

    // 1. Healthy Parallel (primary provider) relaxes strict `site:` query when initial hit is empty
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes("mcp.parallel.ai")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          params?: { arguments?: { search_queries?: string[]; objective?: string } };
        };
        const q = body.params?.arguments?.search_queries?.[0] ?? "";
        parallelQueries.push(q);
        const results = q.includes("site:")
          ? []
          : [
              {
                url: "https://wow.blizzard.cn/news/24264422/",
                title: "紊乱时间流现已开放",
                excerpts: ["Turbulent Timeways 国服官译：紊乱时间流"]
              }
            ];
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: JSON.stringify({ results }) }] }
        });
      }
      throw new Error(`Unexpected call: ${url}`);
    }) as typeof fetch;

    const relaxedHits = await searchWeb('site:wow.blizzard.cn "Turbulent Timeways" 中文', {
      targetLanguageCode: "zh-CN"
    });
    expect(parallelQueries).toHaveLength(2);
    expect(parallelQueries[0]).toContain("site:wow.blizzard.cn");
    expect(parallelQueries[1]).not.toContain("site:");
    expect(parallelQueries[1]).not.toContain('"');
    expect(relaxedHits[0]?.title).toContain("紊乱时间流");
    expect(relaxedHits[0]?.source).toBe("parallel");

    // 2. Parallel 429 -> cools down & fails over to Exa; second call skips Parallel
    resetSearchProviderHealth();
    let parallelCalls = 0;
    let exaCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("mcp.parallel.ai")) {
        parallelCalls++;
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": "120" }
        });
      }
      if (url.includes("mcp.exa.ai")) {
        exaCalls++;
        const ssePayload = `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [
              {
                type: "text",
                text: [
                  "Title: 共赴紊乱时间流",
                  "URL: https://wow.blizzard.cn/news/24315283/index.html",
                  "Text: 紊乱时间流活动现已回归。"
                ].join("\n")
              }
            ]
          }
        })}\n\n`;
        return new Response(ssePayload, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        });
      }
      throw new Error(`Unexpected call: ${url}`);
    }) as typeof fetch;

    const first = await searchWeb("Turbulent Timeways 魔兽世界 中文", { targetLanguageCode: "zh-CN" });
    expect(first[0]?.source).toBe("exa");
    expect(isSearchProviderCoolingDown("parallel")).toBe(true);
    expect(parallelCalls).toBe(1);
    expect(exaCalls).toBe(1);

    const second = await searchWeb("World of Warcraft Forever 魔兽世界 中文", {
      targetLanguageCode: "zh-CN"
    });
    expect(second[0]?.source).toBe("exa");
    expect(parallelCalls).toBe(1); // Skipped while cooling down
    expect(exaCalls).toBe(2);

    // 3. All MCP providers rate-limited (including Firecrawl daily-limit message) + DDG HTTP 202 CAPTCHA -> falls back to Wikipedia
    resetSearchProviderHealth();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("mcp.parallel.ai")) {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: { isError: true, content: [{ type: "text", text: "Rate limit exceeded" }] }
        });
      }
      if (url.includes("mcp.exa.ai")) {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32000, message: "Quota limit exceeded" }
        });
      }
      if (url.includes("mcp.firecrawl.dev")) {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: "Firecrawl's daily limit without an account was reached. Create an account."
              }
            ]
          }
        });
      }
      if (url.includes("html.duckduckgo.com")) {
        return new Response("<html><script src='/anomaly.js'></script></html>", { status: 202 });
      }
      if (url.includes("zh.wikipedia.org")) {
        return jsonResponse({
          query: {
            search: [{ title: "魔兽世界：无限", snippet: "暴雪娱乐推出的游戏" }]
          }
        });
      }
      if (url.includes("en.wikipedia.org")) {
        return jsonResponse({ query: { search: [] } });
      }
      throw new Error(`Unexpected call: ${url}`);
    }) as typeof fetch;

    const wikiFallback = await searchWeb("World of Warcraft Forever 中文", {
      targetLanguageCode: "zh-CN"
    });
    expect(isSearchProviderCoolingDown("parallel")).toBe(true);
    expect(isSearchProviderCoolingDown("exa")).toBe(true);
    expect(isSearchProviderCoolingDown("firecrawl")).toBe(true);
    expect(isSearchProviderCoolingDown("duckduckgo")).toBe(true);
    expect(wikiFallback[0]?.source).toBe("wikipedia");
    expect(wikiFallback[0]?.title).toBe("魔兽世界：无限");
  });

  it("escalates across MCP providers when earlier providers lack authoritative target-language evidence, penalizes machine-translated URLs, and relaxes quoted queries", async () => {
    // Direct unit checks on strong target-language evidence & Reddit ?tl= filtering
    expect(
      isStrongTargetLanguageResult(
        {
          title: "Omnium Folio - Spell - World of Warcraft",
          url: "https://www.wowhead.com/spell=1302265/omnium-folio",
          snippet: "An arcane folio containing powerful runes."
        },
        "zh-CN"
      )
    ).toBe(false);
    expect(
      isStrongTargetLanguageResult(
        {
          title: "《魔兽世界：永恒》宣布",
          url: "https://www.reddit.com/r/wow/comments/abc/?tl=zh-hans",
          snippet: "自动翻译的帖子"
        },
        "zh-CN"
      )
    ).toBe(false);
    expect(
      isStrongTargetLanguageResult(
        {
          title: "《魔兽世界Forever》新预告",
          url: "https://www.youtube.com/watch?v=abc",
          snippet: "暴雪公布新版本预告"
        },
        "zh-CN"
      )
    ).toBe(false);
    expect(
      isStrongTargetLanguageResult(
        {
          title: "《魔獸世界：永恆》",
          url: "https://worldofwarcraft.blizzard.com/zh-tw/forever",
          snippet: "盡情體驗艾澤拉斯"
        },
        "zh-CN"
      )
    ).toBe(false);
    expect(
      isStrongTargetLanguageResult(
        {
          title: "《魔兽世界》：“无限”",
          url: "https://wow.blizzard.cn/forever",
          snippet: "踏入《魔兽世界》：“无限”"
        },
        "zh-CN"
      )
    ).toBe(true);

    // 1. Cross-lingual escalation: Firecrawl & Parallel return English-only -> escalates to Exa zh-CN
    let ddgCalled = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("mcp.firecrawl.dev")) {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  success: true,
                  data: {
                    web: [
                      {
                        url: "https://www.wowhead.com/spell=1302265/omnium-folio",
                        title: "Omnium Folio - Spell - World of Warcraft",
                        description: "An arcane folio containing powerful runes."
                      }
                    ]
                  }
                })
              }
            ]
          }
        });
      }
      if (url.includes("mcp.parallel.ai")) {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  results: [
                    {
                      url: "https://www.wowhead.com/news/omnium-folio-unlock",
                      title: "Omnium Folio Now Available",
                      excerpts: ["Unlock the Omnium Folio in Patch 12.1.7."]
                    }
                  ]
                })
              }
            ]
          }
        });
      }
      if (url.includes("mcp.exa.ai")) {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [
              {
                type: "text",
                text: [
                  "Title: 求知若渴：万奥宝典—任务—魔兽世界",
                  "URL: https://www.wowhead.com/cn/quest=96410/omnium-folio",
                  "Highlights:",
                  "强化万奥宝典，完成每周目标。"
                ].join("\n")
              }
            ]
          }
        });
      }
      if (url.includes("duckduckgo.com")) {
        ddgCalled = true;
      }
      throw new Error(`Unexpected call: ${url}`);
    }) as typeof fetch;

    const exaEscalated = await searchWeb("World of Warcraft Omnium Folio 中文 译名", {
      targetLanguageCode: "zh-CN",
      preferredDomains: ["wowhead.com"]
    });
    expect(exaEscalated[0]?.source).toBe("exa");
    expect(exaEscalated[0]?.title).toContain("万奥宝典");
    expect(ddgCalled).toBe(false);

    // 2. zh-TW + Reddit ?tl= + YouTube community results do NOT stop escalation from Parallel to Exa zh-CN official
    resetSearchProviderHealth();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("mcp.parallel.ai")) {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  results: [
                    {
                      url: "https://worldofwarcraft.blizzard.com/zh-tw/forever",
                      title: "《魔獸世界：永恆》",
                      excerpts: ["盡情體驗《魔獸世界》"]
                    },
                    {
                      url: "https://www.reddit.com/r/wow/comments/123/?tl=zh-hans",
                      title: "魔兽世界：永恒 讨论",
                      excerpts: ["自动翻译的讨论"]
                    },
                    {
                      url: "https://www.youtube.com/watch?v=123",
                      title: "《魔兽世界Forever》预告",
                      excerpts: ["新版本预告片"]
                    }
                  ]
                })
              }
            ]
          }
        });
      }
      if (url.includes("mcp.exa.ai")) {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [
              {
                type: "text",
                text: [
                  "Title: 《魔兽世界》：“无限”全球同步上线",
                  "URL: https://wow.blizzard.cn/forever",
                  "Highlights:",
                  "踏入《魔兽世界》：“无限”。"
                ].join("\n")
              }
            ]
          }
        });
      }
      throw new Error(`Unexpected call: ${url}`);
    }) as typeof fetch;

    const zhCnEscalated = await searchWeb("World of Warcraft Forever 中文", {
      targetLanguageCode: "zh-CN"
    });
    expect(zhCnEscalated[0]?.url).toBe("https://wow.blizzard.cn/forever");
    expect(zhCnEscalated[0]?.source).toBe("exa");
    // Machine-translated Reddit ?tl= URL must rank behind real target-language official results
    const redditIdx = zhCnEscalated.findIndex((r) => r.url.includes("?tl=zh-hans"));
    expect(redditIdx === -1 || redditIdx > 0).toBe(true);

    // 3. Quoted query without `site:` relaxes quotes when quoted search yields only English hits
    resetSearchProviderHealth();
    const seenQueries: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("mcp.parallel.ai")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          params?: { arguments?: { search_queries?: string[] } };
        };
        const q = body.params?.arguments?.search_queries?.[0] ?? "";
        seenQueries.push(q);
        const results = q.includes('"')
          ? [
              {
                url: "https://www.wowhead.com/guide/turbulent-timeways",
                title: "Turbulent Timeways Guide",
                excerpts: ["English guide only."]
              }
            ]
          : [
              {
                url: "https://www.wowhead.com/cn/event=1425/turbulent-timeways",
                title: "紊乱时间流—世界事件",
                excerpts: ["青铜龙军团发现时间流变得紊乱。"]
              }
            ];
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: JSON.stringify({ results }) }] }
        });
      }
      throw new Error(`Unexpected call: ${url}`);
    }) as typeof fetch;

    const quoteRelaxed = await searchWeb('World of Warcraft "Turbulent Timeways" 中文', {
      targetLanguageCode: "zh-CN"
    });
    expect(seenQueries).toHaveLength(2);
    expect(seenQueries[0]).toContain('"Turbulent Timeways"');
    expect(seenQueries[1]).not.toContain('"');
    expect(quoteRelaxed[0]?.title).toContain("紊乱时间流");
  });

  it("rejects sparse-CJK untranslated pages, strips non-operator colons, and retries uncontextualized queries with contextHint", async () => {
    // 1. Untranslated localized URLs / English press kits / US Blue Tracker must NOT pass strong target-language gate
    expect(
      isStrongTargetLanguageResult(
        {
          title: "World of Warcraft: Midnight Launches March 2 - Blizzard Press Center",
          url: "https://blizzard.gamespress.com/zh-CN/World-of-Warcraft-Midnight-Launches-March-2",
          snippet:
            "语言：简体中文; 平台：PC. World of Warcraft: Midnight Launches March 2. All eyes are turned toward Azeroth as the next chapter unfolds across Quel'Thalas."
        },
        "zh-CN"
      )
    ).toBe(false);
    expect(
      isStrongTargetLanguageResult(
        {
          title: "World of Warcraft Forever",
          url: "https://worldofwarcraft.blizzard.com/zh-cn/forever",
          snippet:
            "Skip to Main Content. Experience Azeroth like never before in World of Warcraft Forever. Available across all regions. 简体中文."
        },
        "zh-CN"
      )
    ).toBe(false);
    expect(
      isStrongTargetLanguageResult(
        {
          title: "Dive Into the Turbulent Timeways Once Again! - 蓝贴追踪 - 魔兽世界",
          url: "https://www.wowhead.com/cn/blue-tracker/news/us/24264422/dive-into-the-turbulent-timeways",
          snippet:
            "Once again, the Bronze Dragonflight has discovered increasing disturbances within the timeways across Azeroth."
        },
        "zh-CN"
      )
    ).toBe(false);

    // Real localized zh-CN official page ranks above untranslated localized-URL pages
    const ranked = rankSearchResults(
      [
        {
          title: "World of Warcraft Forever",
          url: "https://worldofwarcraft.blizzard.com/zh-cn/forever",
          snippet: "Experience Azeroth like never before. 简体中文."
        },
        {
          title: "《魔兽世界》：“无限”全球同步上线",
          url: "https://wow.blizzard.cn/forever",
          snippet: "踏入《魔兽世界》：“无限”，开启全新冒险。"
        }
      ],
      {
        targetLanguageCode: "zh-CN",
        preferredDomains: ["worldofwarcraft.blizzard.com", "wow.blizzard.cn"]
      }
    );
    expect(ranked[0]?.url).toBe("https://wow.blizzard.cn/forever");

    // 2. Colon sanitizer removes non-operator colons while keeping site: and URLs intact
    expect(
      sanitizeSearchQueryOperators("World of Warcraft: Midnight Turbulent Timeways 中文 译名")
    ).toBe("World of Warcraft Midnight Turbulent Timeways 中文 译名");
    expect(
      sanitizeSearchQueryOperators("site:wow.blizzard.cn World of Warcraft: Forever 中文")
    ).toBe("site:wow.blizzard.cn World of Warcraft Forever 中文");

    // 3. Uncontextualized query retries once with contextHint when initial search has no strong zh-CN evidence
    resetSearchProviderHealth();
    const sentQueries: string[] = [];
    const sentObjectives: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("mcp.parallel.ai")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          params?: { arguments?: { search_queries?: string[]; objective?: string } };
        };
        const q = body.params?.arguments?.search_queries?.[0] ?? "";
        sentQueries.push(q);
        sentObjectives.push(body.params?.arguments?.objective ?? "");
        const results = q.includes("World of Warcraft")
          ? [
              {
                url: "https://wow.blizzard.cn/news/24315283/index.html",
                title: "共赴紊乱时间流——活动指南",
                excerpts: ["紊乱时间流现已回归，完成时空漫游地下城即可获得奖励。"]
              }
            ]
          : [
              {
                url: "https://worldofwarcraft.blizzard.com/zh-tw/news/24264422",
                title: "動盪的時間之道再次展開",
                excerpts: ["青銅龍軍團發現時間之道出現劇烈擾動。"]
              }
            ];
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: JSON.stringify({ results }) }] }
        });
      }
      throw new Error(`Unexpected call: ${url}`);
    }) as typeof fetch;

    const contextRetried = await searchWeb("Turbulent Timeways 中文 译名", {
      targetLanguageCode: "zh-CN",
      contextHint: "World of Warcraft",
      preferredDomains: ["wow.blizzard.cn"]
    });
    expect(sentQueries).toEqual([
      "Turbulent Timeways 中文 译名",
      "World of Warcraft Turbulent Timeways 中文 译名"
    ]);
    expect(sentObjectives[0]).toContain("World of Warcraft");
    expect(sentObjectives[0]).toContain("wow.blizzard.cn");
    expect(contextRetried[0]?.url).toBe("https://wow.blizzard.cn/news/24315283/index.html");
  });

  it("includes navLinks in Stage 2 prompt, excludes unverified model guesses from verified glossary prompt, and does not consume external search budget on cache hits", async () => {
    const capturedUserPrompts: string[] = [];
    let llmCall = 0;
    let externalSearchCalls = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("mcp.parallel.ai")) {
        externalSearchCalls++;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          params?: { arguments?: { search_queries?: string[] } };
        };
        const q = body.params?.arguments?.search_queries?.[0] ?? "";
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  results: [
                    {
                      url: `https://wow.blizzard.cn/news/${externalSearchCalls}`,
                      title: `官方译名：${q}`,
                      excerpts: ["国服官方译名说明，包含权威正式名称。"]
                    }
                  ]
                })
              }
            ]
          }
        });
      }
      if (url.includes("/chat/completions")) {
        llmCall++;
        const parsed = JSON.parse(String(init?.body ?? "{}"));
        if (llmCall === 1) {
          capturedUserPrompts.push(String(parsed.messages?.[1]?.content ?? ""));
          // 10 cached calls + 2 uncached calls in round 1
          const toolCalls = [
            ...Array.from({ length: 10 }, (_, idx) => ({
              id: `call_cache_${idx}`,
              type: "function",
              function: {
                name: "web_search",
                arguments: JSON.stringify({
                  query: `CachedTerm${idx} 中文`,
                  term: `CachedTerm${idx}`,
                  domain: "World of Warcraft"
                })
              }
            })),
            {
              id: "call_live_1",
              type: "function",
              function: {
                name: "web_search",
                arguments: JSON.stringify({
                  query: "World of Warcraft Forever 中文",
                  term: "Forever",
                  domain: "World of Warcraft"
                })
              }
            },
            {
              id: "call_live_2",
              type: "function",
              function: {
                name: "web_search",
                arguments: JSON.stringify({
                  query: "World of Warcraft Omnium Folio 中文",
                  term: "Omnium Folio",
                  domain: "World of Warcraft"
                })
              }
            },
            {
              id: "call_live_3",
              type: "function",
              function: {
                name: "web_search",
                arguments: JSON.stringify({
                  query: "World of Warcraft Turbulent Timeways 中文",
                  term: "Turbulent Timeways",
                  domain: "World of Warcraft"
                })
              }
            }
          ];
          return jsonResponse({
            choices: [{ message: { role: "assistant", content: null, tool_calls: toolCalls } }]
          });
        }
        return jsonResponse({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  domain: "World of Warcraft",
                  summary: "Patch 12.1.7 overview.",
                  tone: "Gaming guide",
                  styleRules: [],
                  glossary: []
                })
              }
            }
          ]
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    await analyzePageContext({
      auth: {
        accessToken: "gho_test",
        tokenType: "bearer",
        scope: "read:user",
        copilotToken: "cop_tok",
        copilotExpiresAt: Date.now() + 600_000,
        copilotApiBase: "https://api.githubcopilot.com",
        user: { login: "tester", name: "Tester", avatarUrl: "" }
      },
      model: {
        id: "gpt-4.1",
        name: "GPT-4.1",
        provider: "copilot",
        endpoint: "chat-completions",
        supportsTools: true
      },
      targetLanguage: "zh-CN",
      digest: {
        url: "https://www.wowhead.com/guide/midnight/patch-12-1-7-overview",
        lang: "en",
        title: "Midnight Patch 12.1.7 Overview - Wowhead",
        siteName: "Wowhead",
        description: "Patch 12.1.7 features and rewards.",
        headings: ["Patch 12.1.7 Overview"],
        navLinks: [
          { text: "Forever", href: "https://www.wowhead.com/forever" },
          { text: "Classic", href: "https://www.wowhead.com/classic" }
        ],
        sampleText: "Omnium Folio and Turbulent Timeways return.",
        candidateTerms: ["Forever", "Omnium Folio", "Turbulent Timeways"]
      },
      knownGlossary: [
        {
          source: "Midnight",
          target: "至暗之夜",
          confidence: "high",
          verified: true,
          sourceType: "official",
          sourceUrl: "https://wow.blizzard.cn/midnight"
        },
        {
          source: "Turbulent Timeways",
          target: "动荡时光之路",
          confidence: "high",
          verified: false,
          sourceType: "model"
        },
        {
          source: "Forever",
          target: "永恒",
          sourceType: "model"
        }
      ],
      lookupCachedTerm: async ({ term }) =>
        term?.startsWith("CachedTerm")
          ? {
              source: term,
              target: `缓存${term}`,
              confidence: "high",
              verified: true,
              sourceType: "official",
              sourceUrl: "https://wow.blizzard.cn/cached"
            }
          : null
    });

    expect(capturedUserPrompts[0]).toContain(
      "Site navigation / edition links: Forever -> https://www.wowhead.com/forever, Classic -> https://www.wowhead.com/classic"
    );
    expect(capturedUserPrompts[0]).toContain("Midnight => 至暗之夜");
    expect(capturedUserPrompts[0]).not.toContain("动荡时光之路");
    expect(capturedUserPrompts[0]).not.toContain("Forever => 永恒");
    expect(externalSearchCalls).toBe(3);
  });

  it("auto-carries verified knownGlossary hits when Stage 2 omits them and keeps Stage 3 system prompt KV-stable when batchGlossary varies", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/chat/completions")) {
        return jsonResponse({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  domain: "World of Warcraft",
                  summary: "Guide to Lorewalking questlines.",
                  tone: "guide",
                  styleRules: [],
                  // Stage 2 deliberately omits Turbulent Timeways from its JSON output
                  glossary: [{ source: "Lorewalking", target: "游学探奇", verified: false, sourceType: "model" }]
                })
              }
            }
          ]
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const auth: GitHubAuthState = {
      accessToken: "gho_test",
      tokenType: "bearer",
      scope: "read:user",
      copilotToken: "cop_tok",
      copilotExpiresAt: Date.now() + 600_000,
      copilotApiBase: "https://api.githubcopilot.com",
      user: { login: "tester", name: "Tester", avatarUrl: "" }
    };
    const model: ModelOption = {
      id: "gpt-4.1",
      name: "GPT-4.1",
      provider: "copilot",
      endpoint: "chat-completions",
      supportsTools: true
    };

    const brief = await analyzePageContext({
      auth,
      model,
      targetLanguage: "zh-CN",
      digest: {
        url: "https://www.wowhead.com/guide/world-events/lorewalking-questlines-guides-rewards",
        lang: "en",
        title: "Lorewalking Questlines Guide",
        siteName: "Wowhead",
        description: "Lorewalking overview",
        headings: ["Lorewalking"],
        keyLinks: [
          { text: "Turbulent Timeways Rewards", href: "https://www.wowhead.com/guide/world-events/turbulent-timeways" }
        ],
        sampleText: "Explore Lorewalking storylines.",
        candidateTerms: ["Lorewalking"]
      },
      knownGlossary: [
        {
          source: "Turbulent Timeways",
          target: "紊乱时间流",
          canonicalName: "Turbulent Timeways",
          entityType: "event",
          verified: true,
          sourceType: "official",
          confidence: "high"
        },
        {
          source: "Unrelated Term",
          target: "无关术语",
          verified: true,
          sourceType: "official",
          confidence: "high"
        }
      ]
    });

    // Verified known term appearing in keyLinks was preserved automatically; unrelated term was not
    expect(brief.glossary.find((g) => g.source === "Turbulent Timeways")?.target).toBe(
      "紊乱时间流"
    );
    expect(brief.glossary.find((g) => g.source === "Unrelated Term")).toBeUndefined();

    // Stage 3: system prompt remains byte-identical across batches with/without batchGlossary
    const capturedRequests: Array<{ system: string; user: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/chat/completions")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        capturedRequests.push({
          system: String(body.messages?.[0]?.content ?? ""),
          user: JSON.parse(String(body.messages?.[1]?.content ?? "{}"))
        });
        return jsonResponse({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({ translations: { b1: "译文" } })
              }
            }
          ]
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    await translateBatch({
      auth,
      model,
      payload: {
        sessionId: "s1",
        targetLanguage: "zh-CN",
        brief,
        items: [{ id: "b1", text: "First batch paragraph", role: "paragraph", hasSlots: false, slotCount: 1 }]
      }
    });
    await translateBatch({
      auth,
      model,
      payload: {
        sessionId: "s1",
        targetLanguage: "zh-CN",
        brief,
        batchGlossary: [
          {
            source: "Mastery of Timeways",
            target: "精通时间流",
            entityType: "achievement",
            verified: true,
            sourceType: "official"
          }
        ],
        items: [{ id: "b1", text: "Earn Mastery of Timeways", role: "paragraph", hasSlots: false, slotCount: 1 }]
      }
    });

    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[0]!.system).toBe(capturedRequests[1]!.system);
    expect(capturedRequests[0]!.user.batchGlossary).toBeUndefined();
    expect(capturedRequests[1]!.user.batchGlossary).toEqual([
      { source: "Mastery of Timeways", target: "精通时间流", entityType: "achievement" }
    ]);
  });
});
