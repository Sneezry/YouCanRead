import { t } from "../shared/i18n.js";
import {
  getCachedCopilotSession,
  setCachedCopilotSession,
  type CachedCopilotSession
} from "../shared/storage.js";
import type { GitHubAuthState, GitHubUser, InferenceProvider, ModelOption } from "../shared/types.js";

export const GITHUB_COPILOT_CLIENT_ID = "Iv1.b507a08c87ecfe98";
export const DEFAULT_COPILOT_API_BASE = "https://api.githubcopilot.com";
export const GITHUB_MODELS_API_BASE = "https://models.github.ai";

const EDITOR_VERSION = "vscode/1.99.0";
const EDITOR_PLUGIN_VERSION = "copilot-chat/0.38.2";
const COPILOT_API_VERSION = "2025-10-01";
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

export interface DeviceCodeResponse {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export interface ActiveInferenceSession {
  provider: InferenceProvider;
  token: string;
  apiBaseUrl: string;
  directBearer?: boolean;
}

export function normalizeCopilotBaseUrl(rawUrl?: string): string {
  if (!rawUrl) return DEFAULT_COPILOT_API_BASE;
  let cleaned = rawUrl.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(cleaned)) {
    cleaned = `https://${cleaned}`;
  }
  cleaned = cleaned.replace(/^https:\/\/proxy\./i, "https://api.");
  return cleaned;
}

export function buildCopilotHeaders(
  bearerToken: string,
  initiator: "user" | "agent" = "user"
): Record<string, string> {
  return {
    Authorization: `Bearer ${bearerToken}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "Copilot-Integration-Id": "vscode-chat",
    "Editor-Version": EDITOR_VERSION,
    "Editor-Plugin-Version": EDITOR_PLUGIN_VERSION,
    "Openai-Intent": "conversation-edits",
    "X-Initiator": initiator,
    "X-GitHub-Api-Version": COPILOT_API_VERSION
  };
}

export async function requestDeviceCode(
  fetchImpl: typeof fetch = fetch
): Promise<DeviceCodeResponse> {
  const response = await fetchImpl("https://github.com/login/device/code", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      client_id: GITHUB_COPILOT_CLIENT_ID,
      scope: "read:user"
    })
  });

  if (!response.ok) {
    throw new Error(t("errorGitHubLoginRequestFailed", response.status));
  }

  const data = (await response.json()) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    expires_in?: number;
    interval?: number;
    error_description?: string;
  };

  if (!data.device_code || !data.user_code || !data.verification_uri) {
    throw new Error(data.error_description || t("errorGitHubInvalidDeviceResponse"));
  }

  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    expiresIn: data.expires_in ?? 900,
    interval: Math.max(5, data.interval ?? 5)
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function pollDeviceAccessToken(
  deviceCode: string,
  initialIntervalSec: number,
  expiresAtMs: number,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  let intervalMs = Math.max(5, initialIntervalSec) * 1000;

  while (Date.now() < expiresAtMs) {
    await sleep(intervalMs, signal);

    const response = await fetchImpl("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        client_id: GITHUB_COPILOT_CLIENT_ID,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code"
      }),
      signal
    });

    if (!response.ok) {
      throw new Error(t("errorGitHubPollFailed", response.status));
    }

    const data = (await response.json()) as {
      access_token?: string;
      error?: string;
      error_description?: string;
      interval?: number;
    };

    if (data.access_token) {
      return data.access_token;
    }

    switch (data.error) {
      case "authorization_pending":
        continue;
      case "slow_down":
        intervalMs = Math.max(intervalMs + 5000, (data.interval ?? 10) * 1000);
        continue;
      case "expired_token":
        throw new Error(t("errorDeviceCodeExpired"));
      case "access_denied":
        throw new Error(t("errorGitHubAuthCancelled"));
      default:
        throw new Error(
          data.error_description || t("errorGitHubAuthFailed", data.error ?? t("errorUnknown"))
        );
    }
  }

  throw new Error(t("errorGitHubAuthTimeout"));
}

export async function fetchGitHubUser(
  accessToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<GitHubUser> {
  const response = await fetchImpl("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.github+json"
    }
  });

  if (!response.ok) {
    throw new Error(t("errorGitHubUserFetchFailed", response.status));
  }

  const data = (await response.json()) as {
    login?: string;
    name?: string | null;
    avatar_url?: string;
  };

  if (!data.login) {
    throw new Error(t("errorGitHubUsernameMissing"));
  }

  return {
    login: data.login,
    name: data.name ?? null,
    avatarUrl: data.avatar_url ?? ""
  };
}

export async function resolveInferenceSession(
  accessToken: string,
  options: { forceRefresh?: boolean; preferredProvider?: InferenceProvider } = {},
  fetchImpl: typeof fetch = fetch
): Promise<ActiveInferenceSession> {
  const { forceRefresh = false, preferredProvider } = options;

  if (preferredProvider === "github-models") {
    return {
      provider: "github-models",
      token: accessToken,
      apiBaseUrl: GITHUB_MODELS_API_BASE
    };
  }

  if (!forceRefresh) {
    const cached = await getCachedCopilotSession();
    if (cached && cached.token && Date.now() < cached.expiresAt - TOKEN_REFRESH_BUFFER_MS) {
      return {
        provider: "copilot",
        token: cached.token,
        apiBaseUrl: cached.apiBaseUrl,
        directBearer: cached.directBearer
      };
    }
  }

  // 1. Standard Copilot short-lived session token exchange
  const exchangeRes = await fetchImpl("https://api.github.com/copilot_internal/v2/token", {
    method: "GET",
    headers: {
      Authorization: `token ${accessToken}`,
      Accept: "application/json",
      "Editor-Version": EDITOR_VERSION,
      "Editor-Plugin-Version": EDITOR_PLUGIN_VERSION
    }
  });

  if (exchangeRes.ok) {
    const payload = (await exchangeRes.json()) as {
      token?: string;
      expires_at?: number;
      endpoints?: { api?: string };
    };
    if (payload.token) {
      const apiBaseUrl = normalizeCopilotBaseUrl(payload.endpoints?.api);
      const expiresAt = payload.expires_at
        ? payload.expires_at * 1000
        : Date.now() + 25 * 60 * 1000;
      const session: CachedCopilotSession = {
        token: payload.token,
        expiresAt,
        apiBaseUrl
      };
      await setCachedCopilotSession(session);
      return {
        provider: "copilot",
        token: session.token,
        apiBaseUrl: session.apiBaseUrl
      };
    }
  }

  // 2. Copilot Business / Enterprise fallback: direct OAuth Bearer token against api.githubcopilot.com
  const directTest = await fetchImpl(`${DEFAULT_COPILOT_API_BASE}/models`, {
    method: "GET",
    headers: buildCopilotHeaders(accessToken, "user")
  });
  if (directTest.ok) {
    const session: CachedCopilotSession = {
      token: accessToken,
      expiresAt: Date.now() + 30 * 60 * 1000,
      apiBaseUrl: DEFAULT_COPILOT_API_BASE,
      directBearer: true
    };
    await setCachedCopilotSession(session);
    return {
      provider: "copilot",
      token: accessToken,
      apiBaseUrl: DEFAULT_COPILOT_API_BASE,
      directBearer: true
    };
  }

  // 3. Fallback to GitHub Models API if user has access there
  const ghModelsTest = await fetchImpl(`${GITHUB_MODELS_API_BASE}/catalog/models`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28"
    }
  });
  if (ghModelsTest.ok) {
    return {
      provider: "github-models",
      token: accessToken,
      apiBaseUrl: GITHUB_MODELS_API_BASE
    };
  }

  throw new Error(t("errorCopilotAccessDenied", exchangeRes.status));
}

interface RawCopilotModel {
  id?: string;
  name?: string;
  vendor?: string;
  model_picker_enabled?: boolean;
  model_picker_category?: string;
  supported_endpoints?: string[];
  capabilities?: {
    type?: string;
    supports?: {
      tool_calls?: boolean;
    };
  };
}

interface RawGitHubCatalogModel {
  id?: string;
  name?: string;
  publisher?: string;
  capabilities?: string[];
  supported_input_modalities?: string[];
  supported_output_modalities?: string[];
}

export function parseCopilotModelsResponse(payload: unknown): ModelOption[] {
  const list = Array.isArray(payload)
    ? (payload as RawCopilotModel[])
    : Array.isArray((payload as { data?: unknown })?.data)
      ? ((payload as { data: RawCopilotModel[] }).data)
      : [];

  const seen = new Set<string>();
  const models: ModelOption[] = [];

  for (const item of list) {
    if (!item.id || seen.has(item.id)) continue;
    const capType = item.capabilities?.type;
    if (capType && capType !== "chat") continue;
    if (/embedding/i.test(item.id)) continue;
    if (item.model_picker_enabled === false) continue;

    const endpoints = item.supported_endpoints;
    let endpoint: "chat-completions" | "responses" = "chat-completions";
    if (Array.isArray(endpoints) && endpoints.length > 0) {
      if (endpoints.includes("/chat/completions")) {
        endpoint = "chat-completions";
      } else if (endpoints.includes("/responses")) {
        endpoint = "responses";
      } else {
        continue;
      }
    }

    seen.add(item.id);
    models.push({
      id: item.id,
      name: item.name || item.id,
      vendor: item.vendor,
      category: item.model_picker_category,
      provider: "copilot",
      endpoint,
      supportsTools: item.capabilities?.supports?.tool_calls !== false
    });
  }

  return models.sort((a, b) => a.name.localeCompare(b.name));
}

export function parseGitHubCatalogModels(payload: unknown): ModelOption[] {
  const list = Array.isArray(payload) ? (payload as RawGitHubCatalogModel[]) : [];
  const seen = new Set<string>();
  const models: ModelOption[] = [];

  for (const item of list) {
    if (!item.id || seen.has(item.id)) continue;
    if (
      Array.isArray(item.supported_output_modalities) &&
      !item.supported_output_modalities.includes("text")
    ) {
      continue;
    }
    seen.add(item.id);
    models.push({
      id: item.id,
      name: item.name || item.id,
      vendor: item.publisher,
      provider: "github-models",
      endpoint: "chat-completions",
      supportsTools: !item.capabilities || item.capabilities.includes("tool-calling")
    });
  }

  return models.sort((a, b) => a.name.localeCompare(b.name));
}

export async function fetchAvailableModels(
  auth: GitHubAuthState,
  fetchImpl: typeof fetch = fetch
): Promise<{ models: ModelOption[]; session: ActiveInferenceSession }> {
  const session = await resolveInferenceSession(
    auth.accessToken,
    { preferredProvider: auth.provider },
    fetchImpl
  );

  if (session.provider === "copilot") {
    const res = await fetchImpl(`${session.apiBaseUrl}/models`, {
      method: "GET",
      headers: buildCopilotHeaders(session.token, "user")
    });
    if (!res.ok) {
      throw new Error(t("errorFetchCopilotModelsFailed", res.status));
    }
    const json = await res.json();
    const models = parseCopilotModelsResponse(json);
    return { models, session };
  }

  const res = await fetchImpl(`${GITHUB_MODELS_API_BASE}/catalog/models`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${session.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28"
    }
  });
  if (!res.ok) {
    throw new Error(t("errorFetchGitHubModelsFailed", res.status));
  }
  const json = await res.json();
  const models = parseGitHubCatalogModels(json);
  return { models, session };
}
