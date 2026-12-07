import { t } from "../shared/i18n.js";
import { getTargetLanguage } from "../shared/languages.js";
import {
  buildContextStyleGuidance,
  normalizeTranslationStyle
} from "../shared/translationStyle.js";
import type {
  ContextProgressStage,
  GitHubAuthState,
  GlossaryEntry,
  LlmTokenUsage,
  ModelOption,
  PageDigest,
  TranslationBrief,
  TranslationStyle
} from "../shared/types.js";
import {
  chatComplete,
  LlmApiError,
  type ChatMessage,
  type ChatToolDefinition
} from "./llmClient.js";
import { lookupOfficialTerm, searchWeb } from "./webSearch.js";

const MAX_TOOL_ROUNDS = 3;
const MAX_TOTAL_SEARCHES = 6;

const CONTEXT_TOOLS: ChatToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "lookup_official_term",
      description:
        "Look up official cross-language names and descriptions from Wikidata and Wikipedia. Best for video games, characters, franchises, books, movies, organizations, scientific or historical proper nouns.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "The entity or proper noun to look up (in the page's source language)."
          },
          source_lang: {
            type: "string",
            description: "Optional 2-letter source language code such as 'en' or 'ja'."
          }
        },
        required: ["query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "web_search",
      description:
        "Search the live web for domain background knowledge or canonical/community-standard translations (e.g. video game items, skills, bosses, quests, wiki terminology, recent releases, niche jargon). Include the game/franchise name and target language hint in the query.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Focused search query, e.g. 'Hollow Knight Silksong Hornet 中文 译名'."
          },
          term: {
            type: "string",
            description:
              "Exact proper noun or term as it appears on the webpage (e.g. 'Hornet'), used to locate it in the source text."
          }
        },
        required: ["query"]
      }
    }
  }
];

export function extractJsonObject(raw: string): Record<string, unknown> | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Direct parse
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Continue to fenced / substring extraction
  }

  // Markdown fenced JSON
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    try {
      const parsed = JSON.parse(fenceMatch[1].trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Continue
    }
  }

  // First balanced {...} block
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }

  return null;
}

function normalizeBrief(
  raw: Record<string, unknown> | null,
  digest: PageDigest,
  searchedTerms: string[]
): TranslationBrief {
  const glossaryRaw = Array.isArray(raw?.glossary) ? raw.glossary : [];
  const glossary: GlossaryEntry[] = [];
  const seen = new Set<string>();

  for (const item of glossaryRaw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const source = typeof obj.source === "string" ? obj.source.trim() : "";
    const target = typeof obj.target === "string" ? obj.target.trim() : "";
    const note = typeof obj.note === "string" ? obj.note.trim() : undefined;
    if (!source || !target) continue;
    const key = source.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    glossary.push(note ? { source, target, note } : { source, target });
    if (glossary.length >= 40) break;
  }

  // Deterministic ordering keeps the translation system prompt byte-stable for KV cache
  glossary.sort((a, b) => a.source.toLowerCase().localeCompare(b.source.toLowerCase()));

  const styleRules = Array.isArray(raw?.styleRules)
    ? raw.styleRules
        .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
        .map((r) => r.trim())
        .slice(0, 8)
    : [];

  return {
    domain:
      typeof raw?.domain === "string" && raw.domain.trim()
        ? raw.domain.trim()
        : digest.siteName || "General webpage",
    summary:
      typeof raw?.summary === "string" && raw.summary.trim()
        ? raw.summary.trim()
        : digest.title || digest.description || "",
    tone:
      typeof raw?.tone === "string" && raw.tone.trim()
        ? raw.tone.trim()
        : "Natural, accurate, and faithful to the original webpage register",
    styleRules,
    glossary,
    searchedTerms: searchedTerms.length > 0 ? searchedTerms : undefined
  };
}

function formatDigestForPrompt(digest: PageDigest, knownGlossary?: GlossaryEntry[]): string {
  const lines: string[] = [
    `URL: ${digest.url}`,
    `Title: ${digest.title || "(none)"}`,
    `Page lang attribute: ${digest.lang || "(unknown)"}`
  ];
  if (digest.siteName) lines.push(`Site: ${digest.siteName}`);
  if (digest.description) lines.push(`Meta description: ${digest.description}`);
  if (digest.headings.length > 0) {
    lines.push(`Headings:\n- ${digest.headings.slice(0, 18).join("\n- ")}`);
  }
  if (digest.candidateTerms.length > 0) {
    lines.push(
      `Recurring proper-noun / term candidates: ${digest.candidateTerms.slice(0, 30).join(", ")}`
    );
  }
  if (knownGlossary && knownGlossary.length > 0) {
    const formatted = knownGlossary
      .slice(0, 30)
      .map((g) => (g.note ? `${g.source} => ${g.target} (${g.note})` : `${g.source} => ${g.target}`))
      .join("; ");
    lines.push(
      `Previously verified site glossary (reuse directly without calling search tools unless this page refers to a different subject): ${formatted}`
    );
  }
  if (digest.sampleText) {
    lines.push(`Representative page text:\n${digest.sampleText.slice(0, 2600)}`);
  }
  return lines.join("\n");
}

function buildContextSystemPrompt(
  targetLanguageCode: string,
  translationStyle?: TranslationStyle
): string {
  const target = getTargetLanguage(targetLanguageCode);
  const styleGuidance = buildContextStyleGuidance(translationStyle);
  return [
    `You are a senior localization architect preparing a translation brief to translate a webpage into ${target.englishName} (${target.nativeName}).`,
    "",
    "Your goal is to ensure accurate, context-aware, domain-faithful translation—especially for proper nouns, video game terminology (game titles, characters, bosses, items, skills, stats, locations, factions), anime/fiction lore, technical terms, and recent releases.",
    "",
    "When to use search tools:",
    "- Use `lookup_official_term` or `web_search` ONLY when the webpage contains domain-specific proper nouns, game/ACG/fiction names, niche terminology, or unfamiliar/recent entities whose official or widely accepted translation in " +
      target.nativeName +
      " should be verified rather than translated literally.",
    `- For web_search queries, include the franchise/domain name and "${target.searchHint}" to find official or wiki translations quickly.`,
    "- If the page is ordinary prose or all terminology is standard/obvious, do NOT call tools—return the JSON brief directly.",
    "- Batch independent lookups in parallel in a single turn whenever possible.",
    "",
    styleGuidance,
    "",
    "Final output MUST be a single valid JSON object (no surrounding commentary) with this exact schema:",
    "{",
    '  "domain": "concise topic / franchise / field description",',
    '  "summary": "2-3 sentence summary of what this page is about and its context",',
    '  "tone": "recommended translation tone and register",',
    '  "styleRules": ["concise rule 1", "concise rule 2"],',
    '  "glossary": [{ "source": "original term", "target": "canonical translation", "note": "short context" }]',
    "}"
  ].join("\n");
}

export interface ContextProgressEvent {
  stage: ContextProgressStage;
  message: string;
  terms?: string[];
}

export interface AnalyzeContextOptions {
  auth: GitHubAuthState;
  model: ModelOption;
  targetLanguage: string;
  translationStyle?: TranslationStyle;
  digest: PageDigest;
  knownGlossary?: GlossaryEntry[];
  initialInitiator?: "user" | "agent";
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onStatus?: (message: string) => void;
  onProgress?: (event: ContextProgressEvent) => void;
  onUsage?: (usage: LlmTokenUsage | undefined) => void;
}

export interface SearchHighlightCallInput {
  toolName: string;
  query: string;
  term?: string;
}

const SEARCH_HINT_SUFFIX_RE =
  /(?:\s+(?:中文|简体中文|繁體中文|繁体中文|译名|譯名|翻译|翻譯|官方|官译|官譯|wiki|meaning|translation|official|english|japanese|korean|日本語|한국어|français|deutsch|español))+$/gi;

/**
 * Extracts exact webpage proper nouns from search tool calls so the content overlay
 * can highlight occurrences directly on the page rather than matching composite queries.
 */
export function extractSearchHighlightTerms(
  calls: SearchHighlightCallInput[],
  candidateTerms: string[] = []
): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    if (typeof raw !== "string") return;
    const cleaned = raw.trim().replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, "").trim();
    if (cleaned.length < 2 || cleaned.length > 64) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    unique.push(cleaned);
  };

  const sortedCandidates = [...candidateTerms]
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .sort((a, b) => b.length - a.length);

  for (const call of calls) {
    if (call.term && call.term.trim()) {
      add(call.term);
      continue;
    }

    const query = call.query.trim();
    if (!query) continue;

    if (call.toolName === "lookup_official_term" || call.toolName === "official") {
      add(query);
      continue;
    }

    // For composite web_search queries (e.g. "Elden Ring Malenia 中文 译名"), prefer
    // matching exact page candidate terms that appear inside the query.
    const lowerQuery = query.toLowerCase();
    let matchedAnyCandidate = false;
    for (const candidate of sortedCandidates) {
      const lowerCand = candidate.toLowerCase();
      const idx = lowerQuery.indexOf(lowerCand);
      if (idx === -1) continue;
      const before = idx > 0 ? query[idx - 1]! : "";
      const after = idx + candidate.length < query.length ? query[idx + candidate.length]! : "";
      const startsAscii = /^[A-Za-z0-9]/.test(candidate);
      const endsAscii = /[A-Za-z0-9]$/.test(candidate);
      if (startsAscii && /[A-Za-z0-9]/.test(before)) continue;
      if (endsAscii && /[A-Za-z0-9]/.test(after)) continue;
      add(candidate);
      matchedAnyCandidate = true;
    }

    if (!matchedAnyCandidate) {
      const stripped = query.replace(SEARCH_HINT_SUFFIX_RE, "").trim();
      if (stripped && stripped.length <= 48) {
        add(stripped);
      }
    }
  }

  return unique;
}

function emitProgress(opts: AnalyzeContextOptions, event: ContextProgressEvent): void {
  opts.onProgress?.(event);
  opts.onStatus?.(event.message);
}

async function runFallbackContextAnalysis(
  opts: AnalyzeContextOptions,
  searchedTerms: string[]
): Promise<TranslationBrief> {
  const target = getTargetLanguage(opts.targetLanguage);
  const styleGuidance = buildContextStyleGuidance(opts.translationStyle);
  const digestText = formatDigestForPrompt(opts.digest, opts.knownGlossary);

  const planRes = await chatComplete({
    auth: opts.auth,
    model: opts.model,
    jsonMode: true,
    temperature: 0.1,
    maxTokens: 1200,
    initiator: opts.initialInitiator ?? "user",
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
    messages: [
      {
        role: "system",
        content: [
          `You analyze a webpage before translating it into ${target.englishName} (${target.nativeName}).`,
          styleGuidance,
          "Return ONLY valid JSON with:",
          '{"domain":"...","summary":"...","tone":"...","styleRules":[...],"glossary":[{"source":"...","target":"...","note":"..."}],"searchQueries":[{"kind":"official"|"web","query":"...","term":"exact term on page"}]}',
          `Include up to 4 searchQueries ONLY if the page contains game/fiction/domain proper nouns whose official ${target.nativeName} translation should be verified online; otherwise leave searchQueries as [].`
        ].join("\n")
      },
      { role: "user", content: digestText }
    ]
  });
  opts.onUsage?.(planRes.usage);

  const draft = extractJsonObject(planRes.content);
  const rawQueries = Array.isArray(draft?.searchQueries) ? draft.searchQueries : [];
  const queries = rawQueries
    .filter(
      (q): q is { kind?: string; query: string; term?: string } =>
        Boolean(q && typeof q === "object" && typeof (q as { query?: unknown }).query === "string")
    )
    .slice(0, 4);

  if (queries.length === 0) {
    return normalizeBrief(draft, opts.digest, searchedTerms);
  }

  const queryTerms = extractSearchHighlightTerms(
    queries.map((q) => ({
      toolName: q.kind === "official" ? "official" : "web_search",
      query: q.query,
      term: typeof q.term === "string" ? q.term : undefined
    })),
    opts.digest.candidateTerms
  );
  emitProgress(opts, {
    stage: "searching",
    message: t("progressCheckingTerms"),
    terms: queryTerms
  });

  const searchOutputs = await Promise.all(
    queries.map(async (q) => {
      const cleaned = q.query.trim();
      if (!cleaned) return null;
      searchedTerms.push(cleaned);
      if (q.kind === "official") {
        const matches = await lookupOfficialTerm(
          cleaned,
          opts.targetLanguage,
          opts.digest.lang,
          opts.signal,
          opts.fetchImpl
        );
        return { query: cleaned, kind: "official", results: matches };
      }
      const results = await searchWeb(cleaned, {
        targetLanguageCode: opts.targetLanguage,
        maxResults: 5,
        signal: opts.signal,
        fetchImpl: opts.fetchImpl
      });
      return { query: cleaned, kind: "web", results };
    })
  );

  emitProgress(opts, {
    stage: "refining",
    message: t("progressRefiningStyle")
  });

  const refineRes = await chatComplete({
    auth: opts.auth,
    model: opts.model,
    jsonMode: true,
    temperature: 0.1,
    maxTokens: 1400,
    initiator: "agent",
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
    messages: [
      {
        role: "system",
        content: [
          `Refine the translation brief for translating into ${target.englishName} (${target.nativeName}) using the web/knowledge lookup evidence.`,
          styleGuidance,
          'Return ONLY valid JSON: {"domain":"...","summary":"...","tone":"...","styleRules":[...],"glossary":[{"source":"...","target":"...","note":"..."}]}'
        ].join("\n")
      },
      {
        role: "user",
        content: `Draft brief:\n${JSON.stringify(draft)}\n\nSearch evidence:\n${JSON.stringify(searchOutputs.filter(Boolean))}`
      }
    ]
  });
  opts.onUsage?.(refineRes.usage);

  const refined = extractJsonObject(refineRes.content) ?? draft;
  return normalizeBrief(refined, opts.digest, searchedTerms);
}

export async function analyzePageContext(opts: AnalyzeContextOptions): Promise<TranslationBrief> {
  const searchedTerms: string[] = [];
  const style = normalizeTranslationStyle(opts.translationStyle);

  emitProgress(opts, {
    stage: "analyzing",
    message: t("progressAnalyzingPage")
  });

  if (opts.model.supportsTools === false) {
    return runFallbackContextAnalysis({ ...opts, translationStyle: style }, searchedTerms);
  }

  const messages: ChatMessage[] = [
    { role: "system", content: buildContextSystemPrompt(opts.targetLanguage, style) },
    { role: "user", content: formatDigestForPrompt(opts.digest, opts.knownGlossary) }
  ];

  let totalSearches = 0;

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const allowTools = round < MAX_TOOL_ROUNDS && totalSearches < MAX_TOTAL_SEARCHES;

    let result;
    try {
      result = await chatComplete({
        auth: opts.auth,
        model: opts.model,
        messages,
        tools: allowTools ? CONTEXT_TOOLS : undefined,
        jsonMode: !allowTools,
        temperature: 0.1,
        maxTokens: 1400,
        initiator: round === 0 ? (opts.initialInitiator ?? "user") : "agent",
        signal: opts.signal,
        fetchImpl: opts.fetchImpl
      });
      opts.onUsage?.(result.usage);
    } catch (error) {
      if (
        round === 0 &&
        error instanceof LlmApiError &&
        error.status === 400 &&
        /tool|function/i.test(error.body)
      ) {
        return runFallbackContextAnalysis(opts, searchedTerms);
      }
      throw error;
    }

    if (result.toolCalls.length === 0 || !allowTools) {
      const parsed = extractJsonObject(result.content);
      return normalizeBrief(parsed, opts.digest, searchedTerms);
    }

    const remainingBudget = MAX_TOTAL_SEARCHES - totalSearches;
    const callsToRun = result.toolCalls.slice(0, remainingBudget);

    messages.push({
      role: "assistant",
      content: result.content || null,
      tool_calls: callsToRun.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: tc.argumentsJson }
      }))
    });

    const parsedCalls = callsToRun.map((tc) => {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.argumentsJson) as Record<string, unknown>;
      } catch {
        args = {};
      }
      const rawTerm = typeof args.term === "string" ? args.term.trim() : "";
      const rawQuery =
        typeof args.query === "string"
          ? args.query
          : rawTerm;
      return { tc, args, query: rawQuery.trim(), term: rawTerm || undefined };
    });

    const roundTerms = extractSearchHighlightTerms(
      parsedCalls.map((c) => ({
        toolName: c.tc.name,
        query: c.query,
        term: c.term
      })),
      opts.digest.candidateTerms
    );
    emitProgress(opts, {
      stage: "searching",
      message: t("progressCheckingTerms"),
      terms: roundTerms
    });

    const toolResults = await Promise.all(
      parsedCalls.map(async ({ tc, args, query }) => {
        totalSearches++;
        if (query) searchedTerms.push(query);

        try {
          if (tc.name === "lookup_official_term") {
            const sourceLang =
              typeof args.source_lang === "string" ? args.source_lang : opts.digest.lang;
            const matches = await lookupOfficialTerm(
              query,
              opts.targetLanguage,
              sourceLang,
              opts.signal,
              opts.fetchImpl
            );
            return {
              tool_call_id: tc.id,
              name: tc.name,
              content: JSON.stringify(
                matches.length > 0 ? matches : { note: "No Wikidata/Wikipedia matches found." }
              )
            };
          }

          if (tc.name === "web_search") {
            const hits = await searchWeb(query, {
              targetLanguageCode: opts.targetLanguage,
              maxResults: 6,
              signal: opts.signal,
              fetchImpl: opts.fetchImpl
            });
            return {
              tool_call_id: tc.id,
              name: tc.name,
              content: JSON.stringify(
                hits.length > 0 ? hits : { note: "No web search results returned." }
              )
            };
          }

          return {
            tool_call_id: tc.id,
            name: tc.name,
            content: JSON.stringify({ error: `Unknown tool: ${tc.name}` })
          };
        } catch (err) {
          return {
            tool_call_id: tc.id,
            name: tc.name,
            content: JSON.stringify({
              error: err instanceof Error ? err.message : "Search failed"
            })
          };
        }
      })
    );

    for (const tr of toolResults) {
      messages.push({
        role: "tool",
        tool_call_id: tr.tool_call_id,
        name: tr.name,
        content: tr.content
      });
    }

    emitProgress(opts, {
      stage: "refining",
      message: t("progressRefiningStyle")
    });
  }

  return normalizeBrief(null, opts.digest, searchedTerms);
}
