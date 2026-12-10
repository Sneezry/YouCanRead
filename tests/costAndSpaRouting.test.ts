import { describe, expect, it } from "bun:test";
import { analyzePageContext } from "../src/background/contextAnalyzer.js";
import {
  buildTranslationSystemPrompt,
  estimateRoughTokens,
  translateBatch
} from "../src/background/translator.js";
import type { ExtractedTextBlock } from "../src/content/domExtractor.js";
import {
  buildBatches,
  computePromptCacheKey,
  partitionBlocksForViewport
} from "../src/content/pageController.js";
import {
  clearSessionCachesForDomain,
  getCachedBriefFromSession,
  getDomainGlossaryFromSession,
  getOriginGlossaryFromSession,
  getOriginUiCacheFromSession,
  lookupDomainGlossaryTermFromSession,
  mergeDomainGlossaryInSession,
  mergeOriginGlossaryInSession,
  mergeOriginUiCacheInSession,
  setCachedBriefInSession
} from "../src/shared/storage.js";
import type { GitHubAuthState, ModelOption, TranslationBrief } from "../src/shared/types.js";
import { classifyUrlChange, extractRouteSignature } from "../src/shared/urlRoute.js";

function installMockChromeSessionStorage(): Map<string, unknown> {
  const store = new Map<string, unknown>();
  const sessionArea = {
    async get(key?: string | string[] | Record<string, unknown> | null) {
      if (typeof key === "string") {
        return store.has(key) ? { [key]: store.get(key) } : {};
      }
      return Object.fromEntries(store.entries());
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, v);
      }
    },
    async remove(key: string | string[]) {
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) store.delete(k);
    }
  };
  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: {
      session: sessionArea,
      local: sessionArea
    }
  };
  return store;
}

describe("SPA virtual-route URL classification", () => {
  it("treats hash changes and non-content query params as minor changes", () => {
    expect(
      classifyUrlChange(
        "https://docs.example.com/guide/intro",
        "https://docs.example.com/guide/intro#installation"
      )
    ).toBe("minor");

    expect(
      classifyUrlChange(
        "https://news.example.com/post/42?sort=top&utm_source=twitter",
        "https://news.example.com/post/42?sort=new&tab=comments&page=2"
      )
    ).toBe("minor");

    expect(
      classifyUrlChange(
        "https://docs.example.com/guide/intro/",
        "https://docs.example.com/guide/intro"
      )
    ).toBe("minor");

    expect(
      classifyUrlChange(
        "https://docs.example.com/guide/intro",
        "https://docs.example.com/guide/intro"
      )
    ).toBe("same");
  });

  it("detects pathname and content-identifying query parameter changes as route-changed", () => {
    expect(
      classifyUrlChange(
        "https://docs.example.com/guide/intro",
        "https://docs.example.com/guide/advanced"
      )
    ).toBe("route-changed");

    expect(
      classifyUrlChange(
        "https://www.youtube.com/watch?v=abc123&t=42",
        "https://www.youtube.com/watch?v=xyz989&t=10"
      )
    ).toBe("route-changed");

    expect(
      classifyUrlChange(
        "https://www.youtube.com/watch?v=abc123&t=42",
        "https://www.youtube.com/watch?v=abc123&t=180"
      )
    ).toBe("minor");

    expect(
      classifyUrlChange(
        "https://forum.example.com/view?topic=101&sort=asc",
        "https://forum.example.com/view?topic=202&sort=asc"
      )
    ).toBe("route-changed");

    const sigA = extractRouteSignature("https://www.youtube.com/watch?v=abc123&utm_medium=social");
    const sigB = extractRouteSignature("https://www.youtube.com/watch?v=abc123#comments");
    expect(sigA.normalizedKey).toBe(sigB.normalizedKey);
  });
});

describe("chrome.storage.session brief, glossary & UI caches", () => {
  it("persists translation briefs, origin glossaries, and UI label caches across SW restarts", async () => {
    installMockChromeSessionStorage();

    const brief: TranslationBrief = {
      domain: "Game Wiki",
      summary: "Boss guide for Elden Ring.",
      tone: "Informative",
      styleRules: ["Use official Chinese names"],
      glossary: [{ source: "Malenia", target: "玛莲妮亚" }]
    };

    await setCachedBriefInSession("https://wiki.example.com/malenia::zh-CN", brief);
    const loadedBrief = await getCachedBriefFromSession("https://wiki.example.com/malenia::zh-CN");
    expect(loadedBrief?.glossary[0]?.target).toBe("玛莲妮亚");

    await mergeOriginGlossaryInSession("https://wiki.example.com::zh-CN", [
      { source: "Malenia", target: "玛莲妮亚" },
      { source: "Scarlet Rot", target: "猩红腐败" }
    ]);
    await mergeOriginGlossaryInSession("https://wiki.example.com::zh-CN", [
      { source: "scarlet rot", target: "猩红腐败", note: "status effect" },
      { source: "Waterfowl Dance", target: "水鸟乱舞" }
    ]);
    const glossary = await getOriginGlossaryFromSession("https://wiki.example.com::zh-CN");
    expect(glossary.length).toBe(3);
    expect(glossary.find((g) => g.source.toLowerCase() === "scarlet rot")?.note).toBe(
      "status effect"
    );

    await mergeOriginUiCacheInSession("https://wiki.example.com::zh-CN::gpt-4.1", {
      "ui::Sign in": "登录",
      "placeholder::Search wiki": "搜索百科"
    });
    const uiCache = await getOriginUiCacheFromSession("https://wiki.example.com::zh-CN::gpt-4.1");
    expect(uiCache["ui::Sign in"]).toBe("登录");
    expect(uiCache["placeholder::Search wiki"]).toBe("搜索百科");

    await mergeDomainGlossaryInSession("world_of_warcraft", "zh-CN", [
      {
        source: "Midnight",
        canonicalName: "World of Warcraft: Midnight",
        target: "至暗之夜",
        confidence: "high",
        verified: true,
        sourceType: "official",
        learnedFromDomain: "www.wowhead.com"
      },
      {
        source: "Quel'Thalas",
        target: "奎尔萨拉斯",
        confidence: "high",
        verified: true,
        sourceType: "wiki",
        learnedFromDomain: "www.icy-veins.com"
      }
    ]);
    expect(
      (
        await lookupDomainGlossaryTermFromSession({
          domainSlugs: ["world_of_warcraft"],
          targetLanguage: "zh-CN",
          term: "Midnight"
        })
      )?.target
    ).toBe("至暗之夜");

    await clearSessionCachesForDomain("www.wowhead.com");
    const afterDomainClear = await getDomainGlossaryFromSession("world_of_warcraft", "zh-CN");
    expect(afterDomainClear.map((e) => e.source)).toEqual(["Quel'Thalas"]);
  });
});

describe("KV cache hints, deterministic glossary, SPA initiator & 400 fallback", () => {
  const auth: GitHubAuthState = {
    accessToken: "gho_test_token",
    user: { login: "tester", name: "Tester", avatarUrl: "" },
    provider: "copilot",
    apiBaseUrl: "https://api.individual.githubcopilot.com"
  };

  it("produces byte-identical translation system prompts regardless of glossary order", () => {
    const briefA: TranslationBrief = {
      domain: "Gaming",
      summary: "Guide",
      tone: "Natural",
      styleRules: ["Keep concise"],
      glossary: [
        { source: "Waterfowl Dance", target: "水鸟乱舞" },
        { source: "Malenia", target: "玛莲妮亚" },
        { source: "Caelid", target: "盖利德" }
      ]
    };
    const briefB: TranslationBrief = {
      ...briefA,
      glossary: [...briefA.glossary].reverse()
    };

    expect(buildTranslationSystemPrompt("zh-CN", briefA)).toBe(
      buildTranslationSystemPrompt("zh-CN", briefB)
    );
  });

  it("injects knownGlossary and sends X-Initiator: agent on SPA route context reloads", async () => {
    installMockChromeSessionStorage();
    let capturedInitiator = "";
    let capturedUserPrompt = "";

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/copilot_internal/v2/token")) {
        return new Response(
          JSON.stringify({
            token: "copilot_session_tok",
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            endpoints: { api: "https://api.individual.githubcopilot.com" }
          }),
          { status: 200 }
        );
      }
      const headers = new Headers(init?.headers);
      capturedInitiator = headers.get("X-Initiator") ?? "";
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      capturedUserPrompt = body.messages.find((m) => m.role === "user")?.content ?? "";

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  domain: "Gaming",
                  summary: "Second boss page",
                  tone: "Neutral",
                  styleRules: ["Keep names consistent"],
                  glossary: [{ source: "Malenia", target: "玛莲妮亚" }]
                })
              }
            }
          ]
        }),
        { status: 200 }
      );
    }) as typeof fetch;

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
      initialInitiator: "agent",
      knownGlossary: [{ source: "Malenia", target: "玛莲妮亚" }],
      digest: {
        url: "https://wiki.example.com/boss-2",
        title: "Radahn Guide",
        lang: "en",
        headings: ["Radahn"],
        candidateTerms: ["Malenia", "Radahn"],
        sampleText: "Radahn fought Malenia in Caelid."
      },
      fetchImpl: mockFetch
    });

    expect(capturedInitiator).toBe("agent");
    expect(capturedUserPrompt).toContain("Malenia => 玛莲妮亚");
    expect(brief.glossary[0]?.target).toBe("玛莲妮亚");
  });

  it("attaches prompt_cache_key for GPT, gates Claude cache_control on size+multiBatch, and retries cleanly on 400", async () => {
    installMockChromeSessionStorage();

    // 1. GPT model with 400 rejection of prompt_cache_key -> retries without cache hint
    const gptBodies: Array<Record<string, unknown>> = [];
    let gptCall = 0;
    const gptFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/copilot_internal/v2/token")) {
        return new Response(
          JSON.stringify({
            token: "copilot_session_tok",
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            endpoints: { api: "https://api.individual.githubcopilot.com" }
          }),
          { status: 200 }
        );
      }
      gptCall++;
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      gptBodies.push(parsed);
      if (gptCall === 1) {
        return new Response('{"error":"unknown parameter: prompt_cache_key"}', { status: 400 });
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({ translations: { b1: "你好" } })
              }
            }
          ]
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const gptModel: ModelOption = {
      id: "gpt-4.1",
      name: "GPT-4.1",
      provider: "copilot",
      endpoint: "chat-completions",
      supportsTools: true
    };
    const smallBrief: TranslationBrief = {
      domain: "General",
      summary: "Short page",
      tone: "Natural",
      styleRules: ["Be concise"],
      glossary: []
    };

    const gptOut = await translateBatch({
      auth,
      model: gptModel,
      payload: {
        sessionId: "s1",
        targetLanguage: "zh-CN",
        brief: smallBrief,
        cacheKey: "ycr_deadbeef01234567",
        multiBatch: true,
        items: [{ id: "b1", text: "Hello", role: "paragraph", hasSlots: false, slotCount: 1 }]
      },
      fetchImpl: gptFetch
    });

    expect(gptOut.b1).toBe("你好");
    expect(gptBodies.length).toBe(2);
    expect(gptBodies[0]?.prompt_cache_key).toBe("ycr_deadbeef01234567");
    expect(gptBodies[1]?.prompt_cache_key).toBeUndefined();

    // 2. Claude model: skips copilot_cache_control on short prompts, adds it on large multiBatch prompts
    const claudeBodies: Array<Record<string, unknown>> = [];
    const claudeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/copilot_internal/v2/token")) {
        return new Response(
          JSON.stringify({
            token: "copilot_session_tok",
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            endpoints: { api: "https://api.individual.githubcopilot.com" }
          }),
          { status: 200 }
        );
      }
      claudeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({ translations: { b1: "测试" } })
              }
            }
          ]
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const claudeModel: ModelOption = {
      id: "claude-sonnet-4",
      name: "Claude Sonnet 4",
      provider: "copilot",
      endpoint: "chat-completions",
      supportsTools: true
    };

    // Short prompt -> no cache_control
    await translateBatch({
      auth,
      model: claudeModel,
      payload: {
        sessionId: "s2",
        targetLanguage: "zh-CN",
        brief: smallBrief,
        multiBatch: true,
        items: [{ id: "b1", text: "Test", role: "paragraph", hasSlots: false, slotCount: 1 }]
      },
      fetchImpl: claudeFetch
    });

    // Large glossary prompt (>= 950 estimated tokens) + multiBatch -> attaches copilot_cache_control
    const largeBrief: TranslationBrief = {
      domain: "Technical Documentation",
      summary: "Comprehensive specification ".repeat(20),
      tone: "Formal",
      styleRules: ["Preserve symbols", "Follow official glossary"],
      glossary: Array.from({ length: 40 }, (_, i) => ({
        source: `SpecializedFrameworkComponentName_${i}`,
        target: `专用框架组件名称_${i}`,
        note: "Core architectural terminology verified against upstream documentation"
      }))
    };
    expect(estimateRoughTokens(buildTranslationSystemPrompt("zh-CN", largeBrief))).toBeGreaterThanOrEqual(
      950
    );

    await translateBatch({
      auth,
      model: claudeModel,
      payload: {
        sessionId: "s3",
        targetLanguage: "zh-CN",
        brief: largeBrief,
        multiBatch: true,
        items: [{ id: "b1", text: "Test", role: "paragraph", hasSlots: false, slotCount: 1 }]
      },
      fetchImpl: claudeFetch
    });

    const shortSysMsg = (claudeBodies[0]?.messages as Array<Record<string, unknown>>)[0];
    const largeSysMsg = (claudeBodies[1]?.messages as Array<Record<string, unknown>>)[0];
    expect(shortSysMsg?.copilot_cache_control).toBeUndefined();
    expect(largeSysMsg?.copilot_cache_control).toEqual({ type: "ephemeral" });
    expect(claudeBodies[1]?.prompt_cache_key).toBeUndefined();
  });
});

describe("Viewport lazy partitioning & enlarged batching", () => {
  function makePositionedBlock(id: string, top: number, text = `Paragraph ${id}`): ExtractedTextBlock {
    return {
      id,
      container: {
        getBoundingClientRect: () => ({
          top,
          bottom: top + 40,
          left: 0,
          right: 600,
          width: 600,
          height: 40
        })
      } as unknown as Element,
      nodes: [{ nodeValue: text } as unknown as Text],
      serializedText: text,
      plainText: text,
      role: "paragraph",
      hasSlots: false,
      slotCount: 1
    };
  }

  it("keeps short pages fully eager and lazily defers far-offscreen blocks on long pages", () => {
    const shortBlocks = Array.from({ length: 20 }, (_, i) => makePositionedBlock(`s${i}`, i * 200));
    const shortPart = partitionBlocksForViewport(shortBlocks, 800, 40);
    expect(shortPart.eager.length).toBe(20);
    expect(shortPart.deferred.length).toBe(0);

    // 60 blocks spaced 150px apart (0px .. 8850px), viewport height 800 -> margin 1200 -> eager up to ~2000px
    const longBlocks = Array.from({ length: 60 }, (_, i) => makePositionedBlock(`l${i}`, i * 150));
    const longPart = partitionBlocksForViewport(longBlocks, 800, 40);
    expect(longPart.eager.length).toBeGreaterThan(0);
    expect(longPart.eager.length).toBeLessThan(25);
    expect(longPart.deferred.length).toBe(60 - longPart.eager.length);
  });

  it("packs subsequent batches up to 36 items / 4800 chars and generates stable prompt cache keys", () => {
    const blocks = Array.from({ length: 50 }, (_, i) =>
      makePositionedBlock(`b${i}`, i * 20, `Short item ${i}`)
    );
    const batches = buildBatches(blocks);
    expect(batches.length).toBe(3); // 10 + 36 + 4
    expect(batches[0]?.blocks.length).toBe(10);
    expect(batches[1]?.blocks.length).toBe(36);
    expect(batches[2]?.blocks.length).toBe(4);

    const k1 = computePromptCacheKey("https://example.com/docs::zh-CN::Docs");
    const k2 = computePromptCacheKey("https://example.com/docs::zh-CN::Docs");
    const k3 = computePromptCacheKey("https://example.com/other::zh-CN::Docs");
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(k1.length).toBeLessThanOrEqual(64);
  });
});
