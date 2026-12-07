import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  fetchAvailableModels,
  pollDeviceAccessToken,
  requestDeviceCode,
  resolveInferenceSession
} from "../src/background/githubAuth.js";
import { chatComplete } from "../src/background/llmClient.js";
import {
  applyAuthUiToElements,
  formatRemainingDeviceTime,
  getExpiredDeviceCodeMessage,
  resolveAuthUiViewModel,
  type AuthUiElements
} from "../src/options/authUi.js";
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

function createFakeAuthElements(): AuthUiElements & {
  attrs: Record<string, string>;
  avatarSrc: () => string | null;
} {
  const stageAttrs: Record<string, string> = {};
  const avatarAttrs = new Map<string, string>();
  const makeBox = (hidden = false) => ({ hidden });
  const makeText = (hidden = false) => ({ hidden, textContent: "" as string | null });

  return {
    attrs: stageAttrs,
    avatarSrc: () => avatarAttrs.get("src") ?? null,
    authStageEl: {
      setAttribute(name, value) {
        stageAttrs[name] = value;
      }
    },
    authLoadingEl: makeBox(false),
    authSignedOutEl: makeBox(true),
    authDeviceFlowEl: makeBox(true),
    authSignedInEl: makeBox(true),
    authErrorEl: makeText(true),
    deviceCodeEl: makeText(false),
    deviceExpiryEl: makeText(true),
    deviceStatusEl: makeText(false),
    userAvatarEl: {
      hidden: true,
      alt: "",
      getAttribute(name) {
        return avatarAttrs.get(name) ?? null;
      },
      setAttribute(name, value) {
        avatarAttrs.set(name, value);
      },
      removeAttribute(name) {
        avatarAttrs.delete(name);
      }
    },
    userAvatarFallbackEl: makeText(true),
    userNameEl: makeText(false),
    userProviderEl: makeText(false)
  };
}

describe("options GitHub login UI state machine & CSS/HTML invariants", () => {
  it("enforces shared ui.css [hidden], unified app shell, alertdialog, and safe auth markup", () => {
    const rootDir = path.resolve(import.meta.dir, "..");
    const uiCss = fs.readFileSync(path.join(rootDir, "public", "ui.css"), "utf8");
    const optionsCss = fs.readFileSync(path.join(rootDir, "public", "options.css"), "utf8");
    const cacheCss = fs.readFileSync(path.join(rootDir, "public", "cache.css"), "utf8");
    const usageCss = fs.readFileSync(path.join(rootDir, "public", "usage.css"), "utf8");
    const optionsHtml = fs.readFileSync(path.join(rootDir, "public", "options.html"), "utf8");
    const cacheHtml = fs.readFileSync(path.join(rootDir, "public", "cache.html"), "utf8");
    const usageHtml = fs.readFileSync(path.join(rootDir, "public", "usage.html"), "utf8");

    expect(uiCss).toMatch(/\[hidden\]\s*\{\s*display\s*:\s*none\s*!important\s*;\s*\}/);
    expect(uiCss).toMatch(/prefers-reduced-motion/);
    expect(uiCss + optionsCss + cacheCss + usageCss).not.toMatch(/infinite/);

    for (const html of [optionsHtml, cacheHtml, usageHtml]) {
      expect(html).toMatch(/<link[^>]*href="ui\.css"/);
      expect(html).toMatch(/class="app-header"/);
      expect(html).toMatch(/class="app-nav"/);
      expect(html).toMatch(/href="options\.html"/);
      expect(html).toMatch(/href="cache\.html"/);
      expect(html).toMatch(/href="usage\.html"/);
    }

    for (const html of [cacheHtml, usageHtml]) {
      expect(html).toMatch(/<dialog[^>]*id="confirm-dialog"[^>]*role="alertdialog"/);
    }

    expect(optionsHtml).not.toMatch(/id="btn-clear-cache"/);

    expect(optionsHtml).not.toMatch(/id="user-avatar"[^>]*\bsrc=""/);
    expect(optionsHtml).toMatch(/<div[^>]*id="auth-device-flow"[^>]*\bhidden\b/);
    expect(optionsHtml).toMatch(/<div[^>]*id="auth-signed-in"[^>]*\bhidden\b/);
    expect(optionsHtml).toMatch(/data-i18n-aria-label="optionsRefreshModelsAria"/);
    expect(optionsHtml).toMatch(/aria-label="Refresh models"/);
  });

  it("renders strictly mutually exclusive panels across signed-out, device-flow, signed-in, and logout", () => {
    const els = createFakeAuthElements();
    const avatarState = { failedUrl: "" };
    const now = 1_700_000_000_000;

    // 1. Before login: only signed-out button visible; no broken avatar or device code
    const signedOutView = resolveAuthUiViewModel(null, { status: "idle" }, now);
    applyAuthUiToElements(els, signedOutView, avatarState, { nowMs: now });
    expect(els.attrs["data-auth-state"]).toBe("signed-out");
    expect(els.authSignedOutEl.hidden).toBe(false);
    expect(els.authDeviceFlowEl.hidden).toBe(true);
    expect(els.authSignedInEl.hidden).toBe(true);
    expect(els.authLoadingEl.hidden).toBe(true);
    expect(els.avatarSrc()).toBeNull();
    expect(els.userAvatarEl.hidden).toBe(true);
    expect(els.deviceCodeEl.textContent).toBe("");

    // 2. During device flow: only one-time code box visible; signed-in account hidden
    const pendingView = resolveAuthUiViewModel(
      null,
      {
        status: "pending",
        userCode: "WXYZ-1234",
        verificationUri: "https://github.com/login/device",
        expiresAt: now + 90_000
      },
      now
    );
    applyAuthUiToElements(els, pendingView, avatarState, { nowMs: now });
    expect(els.attrs["data-auth-state"]).toBe("device-flow");
    expect(els.authSignedOutEl.hidden).toBe(true);
    expect(els.authDeviceFlowEl.hidden).toBe(false);
    expect(els.authSignedInEl.hidden).toBe(true);
    expect(els.deviceCodeEl.textContent).toBe("WXYZ-1234");
    expect(els.deviceExpiryEl.textContent).toBe("1:30 left");
    expect(els.avatarSrc()).toBeNull();

    // 3. After login (even with stale pending deviceState): only signed-in account visible, device code cleared & hidden
    const auth: GitHubAuthState = {
      accessToken: "gho_live",
      provider: "copilot",
      user: {
        login: "octocat",
        name: "The Octocat",
        avatarUrl: "https://avatars.githubusercontent.com/u/583231?v=4"
      }
    };
    const signedInView = resolveAuthUiViewModel(
      auth,
      { status: "pending", userCode: "WXYZ-1234", expiresAt: now + 90_000 },
      now
    );
    applyAuthUiToElements(els, signedInView, avatarState, { nowMs: now });
    expect(els.attrs["data-auth-state"]).toBe("signed-in");
    expect(els.authSignedOutEl.hidden).toBe(true);
    expect(els.authDeviceFlowEl.hidden).toBe(true);
    expect(els.authSignedInEl.hidden).toBe(false);
    expect(els.deviceCodeEl.textContent).toBe("");
    expect(els.avatarSrc()).toBe("https://avatars.githubusercontent.com/u/583231?v=4");
    expect(els.userAvatarEl.hidden).toBe(false);
    expect(els.userAvatarFallbackEl.hidden).toBe(true);
    expect(els.userNameEl.textContent).toBe("The Octocat (@octocat)");
    expect(els.userProviderEl.textContent).toBe("GitHub Copilot");

    // 4. Logout clears avatar src & account text and restores signed-out state
    const loggedOutView = resolveAuthUiViewModel(null, { status: "idle" }, now);
    applyAuthUiToElements(els, loggedOutView, avatarState, { nowMs: now });
    expect(els.authSignedOutEl.hidden).toBe(false);
    expect(els.authDeviceFlowEl.hidden).toBe(true);
    expect(els.authSignedInEl.hidden).toBe(true);
    expect(els.avatarSrc()).toBeNull();
    expect(els.userNameEl.textContent).toBe("");
  });

  it("falls back cleanly to monogram avatar when avatarUrl is missing or failed to load", () => {
    const els = createFakeAuthElements();
    const avatarState = { failedUrl: "https://avatars.githubusercontent.com/u/999?v=4" };

    const auth: GitHubAuthState = {
      accessToken: "gho_live",
      provider: "github-models",
      user: {
        login: "sneezry",
        name: null,
        avatarUrl: "https://avatars.githubusercontent.com/u/999?v=4"
      }
    };
    const view = resolveAuthUiViewModel(auth);
    applyAuthUiToElements(els, view, avatarState);

    expect(els.avatarSrc()).toBeNull();
    expect(els.userAvatarEl.hidden).toBe(true);
    expect(els.userAvatarFallbackEl.hidden).toBe(false);
    expect(els.userAvatarFallbackEl.textContent).toBe("S");
    expect(els.userProviderEl.textContent).toBe("GitHub Models");
  });

  it("expires stale pending device flows back to signed-out with an error message", () => {
    const now = 1_700_000_000_000;
    const view = resolveAuthUiViewModel(
      null,
      {
        status: "pending",
        userCode: "OLD-CODE",
        expiresAt: now - 1000
      },
      now
    );

    expect(view.phase).toBe("signed-out");
    expect(view.showDeviceFlow).toBe(false);
    expect(view.showSignedOut).toBe(true);
    expect(view.errorMessage).toBe(getExpiredDeviceCodeMessage());
    expect(formatRemainingDeviceTime(now - 1000, now)).toBe("Expired");
  });
});
