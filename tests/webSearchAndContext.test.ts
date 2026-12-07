import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { analyzePageContext, extractSearchHighlightTerms } from "../src/background/contextAnalyzer.js";
import {
  buildTranslationSystemPrompt,
  translateBatch
} from "../src/background/translator.js";
import { lookupOfficialTerm, parseDuckDuckGoHtml } from "../src/background/webSearch.js";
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
});
