import { t } from "../shared/i18n.js";
import { setCachedCopilotSession } from "../shared/storage.js";
import type { GitHubAuthState, LlmTokenUsage, ModelOption } from "../shared/types.js";
import {
  buildCopilotHeaders,
  GITHUB_MODELS_API_BASE,
  resolveInferenceSession,
  type ActiveInferenceSession
} from "./githubAuth.js";

export interface ChatToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCallItem {
  id: string;
  name: string;
  argumentsJson: string;
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    }
  | { role: "tool"; tool_call_id: string; name: string; content: string };

export interface PromptCacheHint {
  promptCacheKey?: string;
  cacheSystemPrompt?: boolean;
}

export interface ChatCompletionRequest {
  auth: GitHubAuthState;
  model: ModelOption;
  messages: ChatMessage[];
  tools?: ChatToolDefinition[];
  jsonMode?: boolean;
  temperature?: number;
  maxTokens?: number;
  initiator?: "user" | "agent";
  cacheHint?: PromptCacheHint;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface ChatCompletionResult {
  content: string;
  toolCalls: ToolCallItem[];
  usage?: LlmTokenUsage;
  responseModel?: string;
}

function toFiniteNonNegInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

/**
 * Extracts normalized token usage from GitHub Copilot / OpenAI / Anthropic / GitHub Models
 * responses across both `/chat/completions` and `/responses` payload shapes.
 */
export function extractTokenUsage(data: unknown): LlmTokenUsage | undefined {
  if (!data || typeof data !== "object") return undefined;
  const rawUsage = (data as { usage?: unknown }).usage;
  if (!rawUsage || typeof rawUsage !== "object") return undefined;

  const u = rawUsage as {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    input_tokens?: unknown;
    output_tokens?: unknown;
    total_tokens?: unknown;
    cached_tokens?: unknown;
    cache_read_input_tokens?: unknown;
    cache_creation_input_tokens?: unknown;
    reasoning_tokens?: unknown;
    prompt_tokens_details?: {
      cached_tokens?: unknown;
      cache_creation_tokens?: unknown;
    };
    input_tokens_details?: {
      cached_tokens?: unknown;
      cache_creation_tokens?: unknown;
    };
    completion_tokens_details?: {
      reasoning_tokens?: unknown;
    };
    output_tokens_details?: {
      reasoning_tokens?: unknown;
    };
  };

  const promptTokens = toFiniteNonNegInt(u.prompt_tokens);
  const rawInputTokens = toFiniteNonNegInt(u.input_tokens);
  const completionTokens = toFiniteNonNegInt(u.completion_tokens);
  const rawOutputTokens = toFiniteNonNegInt(u.output_tokens);
  const rawTotalTokens = toFiniteNonNegInt(u.total_tokens);

  const cachedTokens =
    toFiniteNonNegInt(u.prompt_tokens_details?.cached_tokens) ??
    toFiniteNonNegInt(u.input_tokens_details?.cached_tokens) ??
    toFiniteNonNegInt(u.cache_read_input_tokens) ??
    toFiniteNonNegInt(u.cached_tokens) ??
    0;

  const cacheCreationTokens =
    toFiniteNonNegInt(u.cache_creation_input_tokens) ??
    toFiniteNonNegInt(u.prompt_tokens_details?.cache_creation_tokens) ??
    toFiniteNonNegInt(u.input_tokens_details?.cache_creation_tokens) ??
    0;

  const reasoningTokens =
    toFiniteNonNegInt(u.completion_tokens_details?.reasoning_tokens) ??
    toFiniteNonNegInt(u.output_tokens_details?.reasoning_tokens) ??
    toFiniteNonNegInt(u.reasoning_tokens) ??
    0;

  // Determine total input tokens:
  // - OpenAI/Copilot `/chat/completions` (`prompt_tokens`) and `/responses` (`input_tokens`)
  //   already include cached tokens.
  // - Native Anthropic-style payloads omit `prompt_tokens` & `total_tokens` and report
  //   `cache_read_input_tokens` / `cache_creation_input_tokens` separately from `input_tokens`.
  let inputTokens = 0;
  if (promptTokens !== null) {
    inputTokens = promptTokens;
  } else if (rawInputTokens !== null) {
    const isSeparateAnthropicStyle =
      rawTotalTokens === null &&
      (u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined);
    inputTokens = isSeparateAnthropicStyle
      ? rawInputTokens + cachedTokens + cacheCreationTokens
      : rawInputTokens;
  }

  const outputTokens = completionTokens ?? rawOutputTokens ?? 0;

  if (
    promptTokens === null &&
    rawInputTokens === null &&
    completionTokens === null &&
    rawOutputTokens === null &&
    rawTotalTokens === null
  ) {
    return undefined;
  }

  const clampedCached = Math.min(inputTokens, cachedTokens);
  const clampedReasoning = Math.min(outputTokens, reasoningTokens);
  const sumTokens = inputTokens + outputTokens;
  const totalTokens = rawTotalTokens !== null && rawTotalTokens >= sumTokens ? rawTotalTokens : sumTokens;

  return {
    inputTokens,
    outputTokens,
    cachedInputTokens: clampedCached,
    cacheCreationTokens,
    reasoningTokens: clampedReasoning,
    totalTokens
  };
}

export class LlmApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(message: string, status: number, body = "") {
    super(message);
    this.name = "LlmApiError";
    this.status = status;
    this.body = body;
  }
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

function buildHeaders(
  session: ActiveInferenceSession,
  initiator: "user" | "agent"
): Record<string, string> {
  if (session.provider === "copilot") {
    return buildCopilotHeaders(session.token, initiator);
  }
  return {
    Authorization: `Bearer ${session.token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28"
  };
}

function isOpenAiStyleModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return (
    lower.includes("gpt-") ||
    lower.startsWith("o1") ||
    lower.startsWith("o3") ||
    lower.startsWith("o4") ||
    lower.startsWith("openai/")
  );
}

function isClaudeModel(modelId: string): boolean {
  return modelId.toLowerCase().includes("claude");
}

function buildResponsesPayload(
  req: ChatCompletionRequest,
  allowCacheHint: boolean
): Record<string, unknown> {
  const instructionsParts: string[] = [];
  const input: unknown[] = [];

  for (const msg of req.messages) {
    if (msg.role === "system") {
      instructionsParts.push(msg.content);
    } else if (msg.role === "user") {
      input.push({ role: "user", content: msg.content });
    } else if (msg.role === "assistant") {
      if (msg.content) {
        input.push({ role: "assistant", content: msg.content });
      }
      if (msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          input.push({
            type: "function_call",
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments
          });
        }
      }
    } else if (msg.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: msg.tool_call_id,
        output: msg.content
      });
    }
  }

  const body: Record<string, unknown> = {
    model: req.model.id,
    input
  };
  if (instructionsParts.length > 0) {
    body.instructions = instructionsParts.join("\n\n");
  }
  if (typeof req.maxTokens === "number") {
    body.max_output_tokens = req.maxTokens;
  }
  if (
    allowCacheHint &&
    req.cacheHint?.promptCacheKey &&
    isOpenAiStyleModel(req.model.id)
  ) {
    body.prompt_cache_key = req.cacheHint.promptCacheKey.slice(0, 64);
  }
  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      name: t.function.name,
      description: t.function.description,
      parameters: t.function.parameters
    }));
  }
  return body;
}

function parseResponsesOutput(data: unknown): ChatCompletionResult {
  const payload = data as {
    model?: string;
    output_text?: string;
    output?: Array<{
      type?: string;
      content?: Array<{ type?: string; text?: string }>;
      call_id?: string;
      id?: string;
      name?: string;
      arguments?: string;
    }>;
  };

  let content = typeof payload.output_text === "string" ? payload.output_text : "";
  const toolCalls: ToolCallItem[] = [];

  if (Array.isArray(payload.output)) {
    const textChunks: string[] = [];
    for (const item of payload.output) {
      if (item.type === "message" && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (typeof part.text === "string") {
            textChunks.push(part.text);
          }
        }
      } else if (item.type === "function_call" && item.name) {
        toolCalls.push({
          id: item.call_id || item.id || `call_${toolCalls.length}`,
          name: item.name,
          argumentsJson: item.arguments || "{}"
        });
      }
    }
    if (!content && textChunks.length > 0) {
      content = textChunks.join("");
    }
  }

  const usage = extractTokenUsage(data);
  const responseModel = typeof payload.model === "string" ? payload.model : undefined;
  return { content, toolCalls, ...(usage ? { usage } : {}), ...(responseModel ? { responseModel } : {}) };
}

function parseChatCompletionsOutput(data: unknown): ChatCompletionResult {
  const payload = data as {
    model?: string;
    choices?: Array<{
      message?: {
        content?: string | Array<{ type?: string; text?: string }> | null;
        tool_calls?: Array<{
          id?: string;
          function?: { name?: string; arguments?: string };
        }>;
      };
    }>;
  };

  const message = payload.choices?.[0]?.message;
  let content = "";
  if (typeof message?.content === "string") {
    content = message.content;
  } else if (Array.isArray(message?.content)) {
    content = message.content
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("");
  }

  const toolCalls: ToolCallItem[] = [];
  if (Array.isArray(message?.tool_calls)) {
    for (const tc of message.tool_calls) {
      if (tc.function?.name) {
        toolCalls.push({
          id: tc.id || `call_${toolCalls.length}`,
          name: tc.function.name,
          argumentsJson: tc.function.arguments || "{}"
        });
      }
    }
  }

  const usage = extractTokenUsage(data);
  const responseModel = typeof payload.model === "string" ? payload.model : undefined;
  return { content, toolCalls, ...(usage ? { usage } : {}), ...(responseModel ? { responseModel } : {}) };
}

export async function chatComplete(req: ChatCompletionRequest): Promise<ChatCompletionResult> {
  const fetchImpl = req.fetchImpl ?? fetch;
  const initiator = req.initiator ?? "user";
  let session = await resolveInferenceSession(
    req.auth.accessToken,
    { preferredProvider: req.model.provider ?? req.auth.provider },
    fetchImpl
  );

  let refreshedOnce = false;
  let allowJsonMode = Boolean(req.jsonMode && (!req.tools || req.tools.length === 0));
  let allowTemperature = typeof req.temperature === "number";
  let allowCacheHint = Boolean(req.cacheHint);

  const maxAttempts = 4;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const useResponses = session.provider === "copilot" && req.model.endpoint === "responses";
    const endpointUrl =
      session.provider === "github-models"
        ? `${GITHUB_MODELS_API_BASE}/inference/chat/completions`
        : useResponses
          ? `${session.apiBaseUrl}/responses`
          : `${session.apiBaseUrl}/chat/completions`;

    const chatMessages =
      !useResponses &&
      allowCacheHint &&
      session.provider === "copilot" &&
      req.cacheHint?.cacheSystemPrompt &&
      isClaudeModel(req.model.id)
        ? req.messages.map((m, idx) =>
            idx === 0 && m.role === "system"
              ? { ...m, copilot_cache_control: { type: "ephemeral" } }
              : m
          )
        : req.messages;

    const usePromptCacheKey =
      !useResponses &&
      allowCacheHint &&
      session.provider === "copilot" &&
      Boolean(req.cacheHint?.promptCacheKey) &&
      isOpenAiStyleModel(req.model.id);

    const body: Record<string, unknown> = useResponses
      ? buildResponsesPayload(req, allowCacheHint)
      : {
          model: req.model.id,
          messages: chatMessages,
          stream: false,
          ...(allowTemperature ? { temperature: req.temperature } : {}),
          ...(typeof req.maxTokens === "number" ? { max_tokens: req.maxTokens } : {}),
          ...(usePromptCacheKey
            ? { prompt_cache_key: req.cacheHint!.promptCacheKey!.slice(0, 64) }
            : {}),
          ...(req.tools && req.tools.length > 0
            ? { tools: req.tools, tool_choice: "auto" }
            : {}),
          ...(allowJsonMode ? { response_format: { type: "json_object" } } : {})
        };

    const response = await fetchImpl(endpointUrl, {
      method: "POST",
      headers: buildHeaders(session, initiator),
      body: JSON.stringify(body),
      signal: req.signal
    });

    if (response.ok) {
      const json = await response.json();
      return useResponses ? parseResponsesOutput(json) : parseChatCompletionsOutput(json);
    }

    const errorText = await response.text().catch(() => "");

    // Refresh expired Copilot session token once on 401
    if (response.status === 401 && session.provider === "copilot" && !refreshedOnce) {
      refreshedOnce = true;
      await setCachedCopilotSession(null);
      session = await resolveInferenceSession(
        req.auth.accessToken,
        { forceRefresh: true, preferredProvider: "copilot" },
        fetchImpl
      );
      continue;
    }

    // Some reasoning / vendor models reject cache hints, response_format, or temperature; retry cleanly without them
    if (response.status === 400 && (allowCacheHint || allowJsonMode || allowTemperature)) {
      const lower = errorText.toLowerCase();
      if (
        allowCacheHint &&
        (lower.includes("cache") ||
          lower.includes("prompt_cache_key") ||
          lower.includes("copilot_cache_control") ||
          lower.includes("unknown parameter") ||
          lower.includes("unrecognized") ||
          lower.includes("additional properties"))
      ) {
        allowCacheHint = false;
        continue;
      }
      if (allowJsonMode && (lower.includes("response_format") || lower.includes("json_object"))) {
        allowJsonMode = false;
        continue;
      }
      if (allowTemperature && lower.includes("temperature")) {
        allowTemperature = false;
        continue;
      }
    }

    // Retry transient rate limits and upstream 5xx
    if (
      (response.status === 429 || (response.status >= 500 && response.status <= 504)) &&
      attempt < maxAttempts - 1
    ) {
      const retryAfterHeader = response.headers.get("retry-after");
      const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : Number.NaN;
      const delayMs = Number.isFinite(retryAfterSec)
        ? Math.min(15000, Math.max(800, retryAfterSec * 1000))
        : Math.min(10000, 1000 * 2 ** attempt + Math.floor(Math.random() * 400));
      await sleep(delayMs, req.signal);
      continue;
    }

    throw new LlmApiError(
      t("errorLlmRequestFailed", [response.status, errorText.slice(0, 240) || response.statusText]),
      response.status,
      errorText
    );
  }

  throw new LlmApiError(t("errorLlmMaxRetries"), 503);
}
