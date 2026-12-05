import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  fetchAvailableModels,
  pollDeviceAccessToken,
  requestDeviceCode,
  resolveInferenceSession
} from "../src/background/githubAuth.js";
import { chatComplete } from "../src/background/llmClient.js";
import type { GitHubAuthState, ModelOption } from "../src/shared/types.js";

function installMockChromeStorage() {
  const localStore = new Map<string, any>();
  const sessionStore = new Map<string, any>();
  const makeArea = (map: Map<string, any>) => ({
    async get(keys?: string | string[] | Record<string, any> | null) {
      if (typeof keys === "string") {
        return map.has(keys) ? { [keys]: map.get(keys) } : {};
      }
      return Object.fromEntries(map.entries());
    },
    async set(items: Record<string, any>) {
      for (const [k, v] of Object.entries(items)) map.set(k, v);
    },
    async remove(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) map.delete(k);
    }
  });
  (globalThis as any).chrome = {
    storage: {
      local: makeArea(localStore),
      session: makeArea(sessionStore)
    }
  };
}

const originalFetch = globalThis.fetch;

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

describe("githubAuth & llmClient", () => {
  it("runs GitHub OAuth Device Flow request and polling", async () => {
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((cb: (...args: any[]) => void, _ms?: number, ...args: any[]) =>
      origSetTimeout(cb, 1, ...args)) as typeof setTimeout;

    let pollCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/login/device/code")) {
        return jsonResponse({
          device_code: "dev_123",
          user_code: "ABCD-EFGH",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5
        });
      }
      if (url.includes("/login/oauth/access_token")) {
        pollCalls++;
        if (pollCalls === 1) {
          return jsonResponse({ error: "authorization_pending" });
        }
        return jsonResponse({ access_token: "gho_test_token" });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    try {
      const device = await requestDeviceCode();
      expect(device.userCode).toBe("ABCD-EFGH");

      const token = await pollDeviceAccessToken(device.deviceCode, 5, Date.now() + 30_000);
      expect(token).toBe("gho_test_token");
      expect(pollCalls).toBe(2);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  it("exchanges Copilot token and normalizes proxy.* endpoint to api.*", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/copilot_internal/v2/token")) {
        return jsonResponse({
          token: "tid=copilot_jwt",
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          endpoints: { api: "https://proxy.individual.githubcopilot.com" }
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const session = await resolveInferenceSession("gho_user_token", { forceRefresh: true });
    expect(session.provider).toBe("copilot");
    expect(session.token).toBe("tid=copilot_jwt");
    expect(session.apiBaseUrl).toBe("https://api.individual.githubcopilot.com");
  });

  it("falls back to direct Bearer on api.githubcopilot.com when token exchange returns 404", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/copilot_internal/v2/token")) {
        return new Response("Not Found", { status: 404 });
      }
      if (url === "https://api.githubcopilot.com/models") {
        return jsonResponse({ data: [{ id: "gpt-4.1" }] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const session = await resolveInferenceSession("gho_enterprise_token", { forceRefresh: true });
    expect(session.provider).toBe("copilot");
    expect(session.token).toBe("gho_enterprise_token");
    expect(session.apiBaseUrl).toBe("https://api.githubcopilot.com");
  });

  it("parses chat-completions and responses models from Copilot /models", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/copilot_internal/v2/token")) {
        return jsonResponse({
          token: "tid=jwt",
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          endpoints: { api: "https://api.githubcopilot.com" }
        });
      }
      if (url === "https://api.githubcopilot.com/models") {
        return jsonResponse({
          data: [
            {
              id: "gpt-4.1",
              name: "GPT-4.1",
              vendor: "Azure OpenAI",
              model_picker_enabled: true,
              supported_endpoints: ["/chat/completions"],
              capabilities: { type: "chat", supports: { tool_calls: true } }
            },
            {
              id: "gpt-5.3-codex",
              name: "GPT-5.3 Codex",
              vendor: "OpenAI",
              model_picker_enabled: true,
              supported_endpoints: ["/responses"],
              capabilities: { type: "chat", supports: { tool_calls: true } }
            },
            {
              id: "text-embedding-3-small",
              name: "Embedding",
              capabilities: { type: "embeddings" }
            }
          ]
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const auth: GitHubAuthState = {
      accessToken: "gho_abc",
      provider: "copilot",
      apiBaseUrl: "https://api.githubcopilot.com",
      user: { login: "octocat", name: "Octocat", avatarUrl: "" }
    };

    const { models } = await fetchAvailableModels(auth);
    expect(models.map((m) => m.id)).toEqual(["gpt-4.1", "gpt-5.3-codex"]);
    expect(models[0]?.endpoint).toBe("chat-completions");
    expect(models[1]?.endpoint).toBe("responses");
  });

  it("routes responses-only models to /responses and extracts function calls", async () => {
    const calledUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes("/copilot_internal/v2/token")) {
        return jsonResponse({
          token: "tid=jwt",
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          endpoints: { api: "https://api.githubcopilot.com" }
        });
      }
      if (url === "https://api.githubcopilot.com/responses") {
        return jsonResponse({
          output: [
            {
              type: "function_call",
              call_id: "call_1",
              name: "lookup_official_term",
              arguments: '{"term":"Hornet","contextHint":"Hollow Knight: Silksong"}'
            }
          ]
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const auth: GitHubAuthState = {
      accessToken: "gho_abc",
      provider: "copilot",
      apiBaseUrl: "https://api.githubcopilot.com",
      user: { login: "octocat", name: "Octocat", avatarUrl: "" }
    };
    const model: ModelOption = {
      id: "gpt-5.3-codex",
      name: "GPT-5.3 Codex",
      provider: "copilot",
      endpoint: "responses",
      supportsTools: true
    };

    const res = await chatComplete({
      auth,
      model,
      messages: [{ role: "user", content: "Analyze Silksong" }]
    });

    expect(calledUrls).toContain("https://api.githubcopilot.com/responses");
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]?.name).toBe("lookup_official_term");
  });
});
