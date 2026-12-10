import { t } from "../shared/i18n.js";
import { getTargetLanguage } from "../shared/languages.js";
import {
  buildTranslatorStyleDirective,
  resolveTranslationTemperature
} from "../shared/translationStyle.js";
import type {
  BatchTranslatePayload,
  GitHubAuthState,
  LlmTokenUsage,
  ModelOption,
  TranslationBrief,
  TranslationStyle
} from "../shared/types.js";
import { extractJsonObject } from "./contextAnalyzer.js";
import { chatComplete } from "./llmClient.js";

function formatGlossary(brief: TranslationBrief): string {
  if (!brief.glossary || brief.glossary.length === 0) {
    return "(none)";
  }
  const eligible = brief.glossary.filter(
    (entry) => !(entry.confidence === "low" && !entry.verified)
  );
  if (eligible.length === 0) {
    return "(none)";
  }
  const sorted = [...eligible].sort((a, b) =>
    a.source.toLowerCase().localeCompare(b.source.toLowerCase())
  );
  return sorted
    .map((entry) => {
      const meta: string[] = [];
      if (entry.canonicalName && entry.canonicalName.toLowerCase() !== entry.source.toLowerCase()) {
        meta.push(entry.canonicalName);
      }
      if (entry.entityType) meta.push(entry.entityType);
      if (entry.verified && entry.sourceType && entry.sourceType !== "model") {
        meta.push(`verified:${entry.sourceType}`);
      }
      if (entry.note) meta.push(entry.note);
      return meta.length > 0
        ? `- ${entry.source} => ${entry.target} (${meta.join("; ")})`
        : `- ${entry.source} => ${entry.target}`;
    })
    .join("\n");
}

function formatStructuredContextLines(brief: TranslationBrief): string[] {
  const ctx = brief.pageContext;
  if (!ctx) return [];
  const parts: string[] = [];
  if (ctx.website) parts.push(`Site: ${ctx.website}`);
  if (ctx.product) parts.push(`Product: ${ctx.product}`);
  if (ctx.franchise && ctx.franchise.toLowerCase() !== ctx.product?.toLowerCase()) {
    parts.push(`Franchise: ${ctx.franchise}`);
  }
  if (ctx.publisher) parts.push(`Publisher: ${ctx.publisher}`);
  if (ctx.topic) parts.push(`Topic: ${ctx.topic}`);
  return parts.length > 0 ? [`Context: ${parts.join(" | ")}`] : [];
}

export function estimateRoughTokens(text: string): number {
  let cjkCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjkCount++;
    }
  }
  const otherCount = text.length - cjkCount;
  return Math.ceil(cjkCount * 1.2 + otherCount / 3.6);
}

export function buildTranslationSystemPrompt(
  targetLanguageCode: string,
  brief: TranslationBrief,
  translationStyle?: TranslationStyle
): string {
  const target = getTargetLanguage(targetLanguageCode);
  const rulesText =
    brief.styleRules.length > 0
      ? brief.styleRules.map((r) => `- ${r}`).join("\n")
      : "- Keep translations fluent, accurate, and natural.";
  const styleDirective = buildTranslatorStyleDirective(translationStyle);

  return [
    `You are an expert webpage translator translating into ${target.englishName} (${target.nativeName}).`,
    "",
    "=== Page Context ===",
    `Domain: ${brief.domain}`,
    ...formatStructuredContextLines(brief),
    `Summary: ${brief.summary}`,
    `Tone: ${brief.tone}`,
    `Style rules:\n${rulesText}`,
    ...(styleDirective ? [styleDirective] : []),
    `Entity glossary (apply each mapping ONLY when the term in context refers to that specific entity/sense—never mechanically replace ordinary word usages of the same spelling):\n${formatGlossary(brief)}`,
    "If the user payload also includes a `batchGlossary` array of additional verified terms matched in this batch's items, apply those entries with the exact same priority and context-aware rules as the Entity glossary above.",
    "",
    "=== Critical Formatting & Layout Rules ===",
    "1. Translate naturally using the full page context and neighboring items—never translate word-by-word. Distinguish domain proper nouns from ordinary words by sentence context; for unfamiliar proper nouns not in the glossary, keep them recognizable rather than inventing misleading literal translations.",
    "2. For items with role='ui' or role='table-cell', keep translations concise so buttons, navigation links, badges, and tables do not overflow.",
    "3. Some items contain inline slot markers like <t0>...</t0><t1>...</t1> representing DOM inline elements (links, bold spans, etc.) and <keep>...</keep> representing immutable code/shortcuts:",
    "   - You MUST preserve EVERY <tN>...</tN> tag with the exact same indices (0..N-1) in ascending order.",
    "   - Place the translated text belonging to each inline element inside its matching <tN>...</tN> tag so hyperlinks and formatting stay attached to the right words.",
    "   - A <tN></tN> tag may be empty if grammar moves its text into an adjacent slot, but NEVER omit or renumber any <tN> tag.",
    "   - Keep <keep>...</keep> tags and their inner text verbatim.",
    "4. Do NOT translate code snippets, URLs, email addresses, version numbers, keyboard shortcuts, or items already naturally in the target language.",
    "5. Output ONLY a valid JSON object of the form:",
    '   {"translations": {"<item_id>": "<translated string>", ...}}',
    "   Include every requested item id. No markdown fences or extra commentary."
  ].join("\n");
}

export interface TranslateBatchOptions {
  auth: GitHubAuthState;
  model: ModelOption;
  payload: BatchTranslatePayload;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onUsage?: (usage: LlmTokenUsage | undefined) => void;
}

export async function translateBatch(
  opts: TranslateBatchOptions
): Promise<Record<string, string>> {
  const { payload } = opts;
  if (payload.items.length === 0) return {};

  const userPayload: Record<string, unknown> = {
    items: payload.items.map((item) => ({
      id: item.id,
      role: item.role,
      ...(item.hasSlots ? { slots: item.slotCount } : {}),
      text: item.text
    }))
  };
  if (payload.precedingContext?.trim()) {
    userPayload.precedingContext = payload.precedingContext.trim().slice(-400);
  }
  if (payload.batchGlossary && payload.batchGlossary.length > 0) {
    userPayload.batchGlossary = payload.batchGlossary.map((g) => ({
      source: g.source,
      target: g.target,
      ...(g.canonicalName && g.canonicalName.toLowerCase() !== g.source.toLowerCase()
        ? { canonicalName: g.canonicalName }
        : {}),
      ...(g.entityType ? { entityType: g.entityType } : {}),
      ...(g.note ? { note: g.note } : {})
    }));
  }

  const systemPrompt = buildTranslationSystemPrompt(
    payload.targetLanguage,
    payload.brief,
    payload.translationStyle
  );
  const shouldCacheSystemPrompt =
    Boolean(payload.multiBatch) && estimateRoughTokens(systemPrompt) >= 950;
  const cacheHint =
    payload.cacheKey || shouldCacheSystemPrompt
      ? {
          promptCacheKey: payload.cacheKey,
          cacheSystemPrompt: shouldCacheSystemPrompt
        }
      : undefined;

  const res = await chatComplete({
    auth: opts.auth,
    model: opts.model,
    jsonMode: true,
    temperature: resolveTranslationTemperature(payload.translationStyle, payload.brief.tone),
    maxTokens: 8192,
    initiator: "agent",
    cacheHint,
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
    messages: [
      {
        role: "system",
        content: systemPrompt
      },
      {
        role: "user",
        content: JSON.stringify(userPayload)
      }
    ]
  });
  opts.onUsage?.(res.usage);

  const parsed = extractJsonObject(res.content);
  if (!parsed) {
    throw new Error(t("errorInvalidTranslationJson"));
  }

  const output: Record<string, string> = {};

  if (Array.isArray(parsed.translations)) {
    const byId = new Map<string, string>();
    for (const entry of parsed.translations) {
      if (
        entry &&
        typeof entry === "object" &&
        typeof (entry as { id?: unknown }).id === "string" &&
        typeof (entry as { text?: unknown }).text === "string"
      ) {
        byId.set((entry as { id: string }).id, (entry as { text: string }).text);
      }
    }
    for (const item of payload.items) {
      const value = byId.get(item.id);
      if (typeof value === "string") {
        output[item.id] = value;
      }
    }
    return output;
  }

  const rawMap =
    parsed.translations && typeof parsed.translations === "object"
      ? (parsed.translations as Record<string, unknown>)
      : parsed;

  for (const item of payload.items) {
    const value = rawMap[item.id];
    if (typeof value === "string") {
      output[item.id] = value;
    }
  }

  return output;
}
