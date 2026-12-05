import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { analyzePageContext } from "../src/background/contextAnalyzer.js";
import { chatComplete, extractTokenUsage } from "../src/background/llmClient.js";
import { translateBatch } from "../src/background/translator.js";
import {
  applyTokenUsageEvent,
  clearTokenUsageStore,
  computeCacheHitRate,
  countPagesPerModel,
  createEmptyTokenUsageStore,
  formatCompactTokens,
  getTokenUsageStore,
  MAX_RECENT_SESSIONS_PER_PAGE,
  recordTokenUsageEvent
} from "../src/shared/tokenStats.js";
import type {
  GitHubAuthState,
  LlmTokenUsage,
  ModelOption,
  PageDigest,
  TranslationBrief
} from "../src/shared/types.js";

const mockAuth: GitHubAuthState = {
  accessToken: "gho_test_token",
  provider: "copilot",
  apiBaseUrl: "https://api.githubcopilot.com",
  user: {
    login: "tester",
    name: "Tester",
    avatarUrl: ""
  }
};

const gptModel: ModelOption = {
  id: "gpt-4.1",
  name: "GPT-4.1",
  vendor: "OpenAI",
  provider: "copilot",
  endpoint: "chat-completions",
  supportsTools: true
};

const claudeModel: ModelOption = {
  id: "claude-sonnet-4.5",
  name: "Claude Sonnet 4.5",
  vendor: "Anthropic",
  provider: "copilot",
  endpoint: "chat-completions",
  supportsTools: true
};

const responsesModel: ModelOption = {
  id: "gpt-5-mini",
  name: "GPT-5 mini",
  vendor: "OpenAI",
  provider: "copilot",
  endpoint: "responses",
  supportsTools: true
};

function installMockChromeStorage() {
  const localBacking = new Map<string, unknown>();
  const sessionBacking = new Map<string, unknown>();

  const makeArea = (backing: Map<string, unknown>) => ({
    async get(keys?: string | string[] | Record<string, unknown> | null) {
      await Promise.resolve();
      if (typeof keys === "string") {
        return backing.has(keys) ? { [keys]: structuredClone(backing.get(keys)) } : {};
      }
      const out: Record<string, unknown> = {};
      if (Array.isArray(keys)) {
        for (const k of keys) {
          if (backing.has(k)) out[k] = structuredClone(backing.get(k));
        }
      }
      return out;
    },
    async set(items: Record<string, unknown>) {
      await Promise.resolve();
      for (const [k, v] of Object.entries(items)) {
        backing.set(k, structuredClone(v));
      }
    },
    async remove(keys: string | string[]) {
      await Promise.resolve();
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) backing.delete(k);
    }
  });

  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: {
      local: makeArea(localBacking),
      session: makeArea(sessionBacking)
    }
  };

  return { localBacking, sessionBacking };
}

describe("extractTokenUsage across Copilot response formats", () => {
  test("parses /chat/completions usage with cached_tokens, reasoning_tokens, and cache creation", () => {
    const usage = extractTokenUsage({
      model: "gpt-4.1-2025-04-14",
      usage: {
        prompt_tokens: 2400,
        completion_tokens: 650,
        total_tokens: 3050,
        prompt_tokens_details: { cached_tokens: 1800 },
        completion_tokens_details: { reasoning_tokens: 120 },
        cache_creation_input_tokens: 250
      }
    });

    expect(usage).toEqual({
      inputTokens: 2400,
      outputTokens: 650,
      cachedInputTokens: 1800,
      cacheCreationTokens: 250,
      reasoningTokens: 120,
      totalTokens: 3050
    });
  });

  test("parses /responses usage with input_tokens_details and output_tokens_details", () => {
    const usage = extractTokenUsage({
      model: "gpt-5-mini",
      usage: {
        input_tokens: 1500,
        input_tokens_details: { cached_tokens: 1000 },
        output_tokens: 420,
        output_tokens_details: { reasoning_tokens: 180 },
        total_tokens: 1920
      }
    });

    expect(usage).toEqual({
      inputTokens: 1500,
      outputTokens: 420,
      cachedInputTokens: 1000,
      cacheCreationTokens: 0,
      reasoningTokens: 180,
      totalTokens: 1920
    });
  });

  test("handles native Anthropic-style separate cache input tokens and clamps anomalies", () => {
    const anthropic = extractTokenUsage({
      usage: {
        input_tokens: 300,
        cache_read_input_tokens: 900,
        cache_creation_input_tokens: 100,
        output_tokens: 250
      }
    });
    expect(anthropic).toEqual({
      inputTokens: 1300,
      outputTokens: 250,
      cachedInputTokens: 900,
      cacheCreationTokens: 100,
      reasoningTokens: 0,
      totalTokens: 1550
    });

    const clamped = extractTokenUsage({
      usage: {
        prompt_tokens: 500,
        completion_tokens: 100,
        prompt_tokens_details: { cached_tokens: 999 }
      }
    });
    expect(clamped?.cachedInputTokens).toBe(500);
    expect(clamped?.totalTokens).toBe(600);
    expect(extractTokenUsage({ choices: [] })).toBeUndefined();
  });
});

describe("token usage aggregation, route normalization & concurrency-safe persistence", () => {
  beforeEach(() => {
    installMockChromeStorage();
  });

  afterEach(() => {
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
  });

  test("aggregates global, per-model, per-page stage, multi-model & session stats accurately", () => {
    const store = createEmptyTokenUsageStore();

    applyTokenUsageEvent(store, {
      timestamp: 1000,
      sessionId: "s1",
      stage: "context",
      model: gptModel,
      targetLanguage: "zh-CN",
      url: "https://en.wikipedia.org/wiki/Hollow_Knight?utm_source=test#Gameplay",
      title: "Hollow Knight - Wikipedia",
      usage: {
        inputTokens: 1200,
        outputTokens: 300,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1500
      }
    });

    // Same webpage without utm/hash should merge into the exact same page record
    applyTokenUsageEvent(store, {
      timestamp: 2000,
      sessionId: "s1",
      stage: "translation",
      model: gptModel,
      targetLanguage: "zh-CN",
      url: "https://en.wikipedia.org/wiki/Hollow_Knight#Plot",
      title: "Hollow Knight - Wikipedia",
      usage: {
        inputTokens: 2000,
        outputTokens: 800,
        cachedInputTokens: 1400,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 2800
      }
    });

    // Translating the same page later with another model records both models on the page
    applyTokenUsageEvent(store, {
      timestamp: 3000,
      sessionId: "s2",
      stage: "translation",
      model: claudeModel,
      targetLanguage: "zh-CN",
      url: "https://en.wikipedia.org/wiki/Hollow_Knight",
      title: "Hollow Knight - Wikipedia",
      usage: {
        inputTokens: 1800,
        outputTokens: 700,
        cachedInputTokens: 1000,
        cacheCreationTokens: 200,
        reasoningTokens: 0,
        totalTokens: 2500
      }
    });

    // Distinct content query param (?v=...) creates a distinct webpage entry
    applyTokenUsageEvent(store, {
      timestamp: 4000,
      sessionId: "s3",
      stage: "translation",
      model: gptModel,
      targetLanguage: "zh-CN",
      url: "https://www.youtube.com/watch?v=abc123",
      title: "Video A",
      usage: {
        inputTokens: 500,
        outputTokens: 200,
        cachedInputTokens: 250,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 700
      }
    });

    expect(store.totals.requestCount).toBe(4);
    expect(store.totals.inputTokens).toBe(5500);
    expect(store.totals.cachedInputTokens).toBe(2650);
    expect(store.totals.outputTokens).toBe(2000);
    expect(store.totals.totalTokens).toBe(7500);

    expect(Object.keys(store.pages)).toHaveLength(2);
    const wikiPage = store.pages["https://en.wikipedia.org/wiki/Hollow_Knight"];
    expect(wikiPage).toBeDefined();
    expect(wikiPage.totals.totalTokens).toBe(6800);
    expect(wikiPage.stages.context.totalTokens).toBe(1500);
    expect(wikiPage.stages.context.requestCount).toBe(1);
    expect(wikiPage.stages.translation.totalTokens).toBe(5300);
    expect(wikiPage.stages.translation.requestCount).toBe(2);
    expect(Object.keys(wikiPage.byModel).sort()).toEqual(["claude-sonnet-4.5", "gpt-4.1"]);
    expect(wikiPage.byModel["gpt-4.1"].totalTokens).toBe(4300);
    expect(wikiPage.byModel["claude-sonnet-4.5"].totalTokens).toBe(2500);
    expect(wikiPage.recentSessions).toHaveLength(2);
    expect(wikiPage.recentSessions[0].sessionId).toBe("s2");
    expect(wikiPage.recentSessions[1].contextRequests).toBe(1);
    expect(wikiPage.recentSessions[1].translationRequests).toBe(1);

    const pageCounts = countPagesPerModel(store);
    expect(pageCounts.get("gpt-4.1")).toBe(2);
    expect(pageCounts.get("claude-sonnet-4.5")).toBe(1);

    expect(computeCacheHitRate(2000, 1400)).toBe(70);
    expect(formatCompactTokens(12_460)).toBe("12.5K");
    expect(formatCompactTokens(1_250_000)).toBe("1.25M");
  });

  test("caps recentSessions per page and handles concurrent recordTokenUsageEvent writes without lost increments", async () => {
    const writes = Array.from({ length: MAX_RECENT_SESSIONS_PER_PAGE + 4 }, (_, idx) =>
      recordTokenUsageEvent({
        timestamp: 10_000 + idx * 100,
        sessionId: `sess_${idx}`,
        stage: "translation",
        model: gptModel,
        targetLanguage: "zh-CN",
        url: "https://example.com/article",
        title: "Example Article",
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          cachedInputTokens: 40,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
          totalTokens: 150
        }
      })
    );

    await Promise.all(writes);
    const store = await getTokenUsageStore();
    const expectedCount = MAX_RECENT_SESSIONS_PER_PAGE + 4;

    expect(store.totals.requestCount).toBe(expectedCount);
    expect(store.totals.totalTokens).toBe(expectedCount * 150);
    expect(store.byModel["gpt-4.1"].requestCount).toBe(expectedCount);
    const page = store.pages["https://example.com/article"];
    expect(page.totals.requestCount).toBe(expectedCount);
    expect(page.recentSessions).toHaveLength(MAX_RECENT_SESSIONS_PER_PAGE);

    const cleared = await clearTokenUsageStore();
    expect(cleared.totals.requestCount).toBe(0);
    expect(Object.keys(cleared.pages)).toHaveLength(0);
    const reloaded = await getTokenUsageStore();
    expect(reloaded.totals.totalTokens).toBe(0);
  });
});

describe("LLM call usage callback propagation", () => {
  beforeEach(() => {
    installMockChromeStorage();
  });

  afterEach(() => {
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
  });

  test("chatComplete, analyzePageContext, and translateBatch report real Copilot token usage", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/copilot_internal/v2/token")) {
        return new Response(
          JSON.stringify({
            token: "copilot_session_tok",
            expires_at: Math.floor(Date.now() / 1000) + 1800,
            endpoints: { api: "https://api.githubcopilot.com" }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/responses")) {
        return new Response(
          JSON.stringify({
            model: "gpt-5-mini",
            output_text: JSON.stringify({ translations: { b0: "你好世界" } }),
            usage: {
              input_tokens: 800,
              input_tokens_details: { cached_tokens: 600 },
              output_tokens: 120,
              output_tokens_details: { reasoning_tokens: 50 },
              total_tokens: 920
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          model: "gpt-4.1-2025-04-14",
          choices: [
            {
              message: {
                content: JSON.stringify({
                  domain: "Tech docs",
                  summary: "Sample doc",
                  tone: "Neutral",
                  styleRules: [],
                  glossary: []
                })
              }
            }
          ],
          usage: {
            prompt_tokens: 640,
            completion_tokens: 110,
            total_tokens: 750,
            prompt_tokens_details: { cached_tokens: 200 }
          }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const directRes = await chatComplete({
      auth: mockAuth,
      model: gptModel,
      messages: [{ role: "user", content: "hi" }],
      fetchImpl: mockFetch
    });
    expect(directRes.usage?.totalTokens).toBe(750);
    expect(directRes.usage?.cachedInputTokens).toBe(200);
    expect(directRes.responseModel).toBe("gpt-4.1-2025-04-14");

    const contextUsages: Array<LlmTokenUsage | undefined> = [];
    const digest: PageDigest = {
      url: "https://docs.example.com/guide",
      title: "Guide",
      lang: "en",
      siteName: "Example Docs",
      description: "Guide page",
      headings: ["Intro"],
      sampleText: "Hello world guide",
      candidateTerms: []
    };
    const brief: TranslationBrief = await analyzePageContext({
      auth: mockAuth,
      model: gptModel,
      targetLanguage: "zh-CN",
      digest,
      fetchImpl: mockFetch,
      onUsage: (u) => contextUsages.push(u)
    });
    expect(contextUsages).toHaveLength(1);
    expect(contextUsages[0]?.totalTokens).toBe(750);

    const batchUsages: Array<LlmTokenUsage | undefined> = [];
    const translated = await translateBatch({
      auth: mockAuth,
      model: responsesModel,
      payload: {
        sessionId: "sess_test",
        targetLanguage: "zh-CN",
        brief,
        items: [
          { id: "b0", text: "Hello world", role: "paragraph", hasSlots: false, slotCount: 1 }
        ]
      },
      fetchImpl: mockFetch,
      onUsage: (u) => batchUsages.push(u)
    });
    expect(translated.b0).toBe("你好世界");
    expect(batchUsages).toEqual([
      {
        inputTokens: 800,
        outputTokens: 120,
        cachedInputTokens: 600,
        cacheCreationTokens: 0,
        reasoningTokens: 50,
        totalTokens: 920
      }
    ]);
  });
});
