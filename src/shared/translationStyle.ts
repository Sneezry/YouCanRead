import { t, type MessageKey } from "./i18n.js";
import type { StyleCacheBehavior, TranslationStyle } from "./types.js";

export interface TranslationStyleOption {
  id: TranslationStyle;
  labelKey: MessageKey;
  hintKey: MessageKey;
}

export interface StyleCacheBehaviorOption {
  id: StyleCacheBehavior;
  labelKey: MessageKey;
  hintKey: MessageKey;
}

export const DEFAULT_TRANSLATION_STYLE: TranslationStyle = "balanced";
export const DEFAULT_STYLE_CACHE_BEHAVIOR: StyleCacheBehavior = "reuse";

export const STYLE_CACHE_BEHAVIORS: readonly StyleCacheBehaviorOption[] = [
  {
    id: "reuse",
    labelKey: "optionsStyleCacheReuse",
    hintKey: "optionsStyleCacheReuseHint"
  },
  {
    id: "update",
    labelKey: "optionsStyleCacheUpdate",
    hintKey: "optionsStyleCacheUpdateHint"
  }
];

export const TRANSLATION_STYLES: readonly TranslationStyleOption[] = [
  {
    id: "balanced",
    labelKey: "optionsStyleBalanced",
    hintKey: "optionsStyleBalancedHint"
  },
  {
    id: "professional",
    labelKey: "optionsStyleProfessional",
    hintKey: "optionsStyleProfessionalHint"
  },
  {
    id: "casual",
    labelKey: "optionsStyleCasual",
    hintKey: "optionsStyleCasualHint"
  },
  {
    id: "humorous",
    labelKey: "optionsStyleHumorous",
    hintKey: "optionsStyleHumorousHint"
  }
];

const SUPPORTED_STYLE_IDS = new Set<string>(TRANSLATION_STYLES.map((opt) => opt.id));

export function isSupportedTranslationStyle(value: unknown): value is TranslationStyle {
  return typeof value === "string" && SUPPORTED_STYLE_IDS.has(value);
}

export function normalizeTranslationStyle(value: unknown): TranslationStyle {
  return isSupportedTranslationStyle(value) ? value : DEFAULT_TRANSLATION_STYLE;
}

export function isSupportedStyleCacheBehavior(value: unknown): value is StyleCacheBehavior {
  return value === "reuse" || value === "update";
}

export function normalizeStyleCacheBehavior(value: unknown): StyleCacheBehavior {
  return isSupportedStyleCacheBehavior(value) ? value : DEFAULT_STYLE_CACHE_BEHAVIOR;
}

export function getStyleCacheBehaviorOption(behavior: unknown): StyleCacheBehaviorOption {
  const normalized = normalizeStyleCacheBehavior(behavior);
  return STYLE_CACHE_BEHAVIORS.find((opt) => opt.id === normalized) ?? STYLE_CACHE_BEHAVIORS[0]!;
}

export function getStyleCacheBehaviorLabel(behavior: unknown): string {
  return t(getStyleCacheBehaviorOption(behavior).labelKey);
}

export function getStyleCacheBehaviorHint(behavior: unknown): string {
  return t(getStyleCacheBehaviorOption(behavior).hintKey);
}

export function getFallbackTranslationStyles(primary: unknown): TranslationStyle[] {
  const normalized = normalizeTranslationStyle(primary);
  return TRANSLATION_STYLES.map((opt) => opt.id).filter((id) => id !== normalized);
}

const STYLE_KEY_SEGMENT_RE = /::style=([a-z0-9-]+)(?=$|::)/;

/**
 * Parses the translation style encoded inside a cache key.
 * Glossary keys (`g::...`) are style-agnostic and return `null`.
 */
export function extractStyleFromCacheKey(key: string): TranslationStyle | null {
  if (!key || key.startsWith("g::")) return null;
  const match = STYLE_KEY_SEGMENT_RE.exec(key);
  if (match && isSupportedTranslationStyle(match[1])) {
    return match[1];
  }
  return DEFAULT_TRANSLATION_STYLE;
}

export function getTranslationStyleOption(style: unknown): TranslationStyleOption {
  const normalized = normalizeTranslationStyle(style);
  return TRANSLATION_STYLES.find((opt) => opt.id === normalized) ?? TRANSLATION_STYLES[0]!;
}

export function getTranslationStyleLabel(style: unknown): string {
  return t(getTranslationStyleOption(style).labelKey);
}

export function getTranslationStyleHint(style: unknown): string {
  return t(getTranslationStyleOption(style).hintKey);
}

/**
 * Returns a cache-key suffix isolating non-default translation styles while keeping
 * the default ("balanced") cache keys byte-identical for backwards compatibility.
 */
export function getStyleCacheSuffix(style: unknown): string {
  const normalized = normalizeTranslationStyle(style);
  return normalized === DEFAULT_TRANSLATION_STYLE ? "" : `::style=${normalized}`;
}

export function buildContextStyleGuidance(style: unknown): string {
  const normalized = normalizeTranslationStyle(style);

  switch (normalized) {
    case "professional":
      return [
        "User style preference: Professional & Formal (calibrated to page genre):",
        "- For official technical documentation, API references, specifications, academic papers, legal/policy notices, and news: enforce strictly rigorous, formal, domain-accurate prose.",
        "- For technical blogs, tutorials, and opinion pieces: keep wording polished, clear, authoritative, and free of slang or playful banter.",
        "- For forum posts, community discussions, and social feeds: faithfully preserve the author's meaning and sentiment, while expressing casual or slangy remarks in clean, restrained, readable prose.",
        "- Reflect this calibration concretely in the `tone` and `styleRules` fields."
      ].join("\n");

    case "casual":
      return [
        "User style preference: Casual & Natural (calibrated to page genre—never apply blindly):",
        "- For official technical documentation, API references, legal/financial/medical notices, and academic papers: keep technical facts and terminology strictly accurate and professional, while avoiding stiff translationese so explanations read smoothly.",
        "- For technical blogs, tutorials, product reviews, and newsletters: use approachable, fluent, natural everyday prose while keeping all technical details precise.",
        "- For forum posts, Reddit/Hacker News threads, comments, and social discussions: use authentic, conversational native-speaker phrasing that reads effortlessly.",
        "- Reflect this genre-specific calibration concretely in the `tone` and `styleRules` fields."
      ].join("\n");

    case "humorous":
      return [
        "User style preference: Witty & Humorous (strictly calibrated to page genre—NEVER apply blind humor everywhere):",
        "- First classify the page's actual genre from its URL, site, headings, and text before deciding `tone` and `styleRules`:",
        "  1. Strict/formal genres (official technical documentation, API references, specifications, academic papers, legal/financial/medical notices, serious hard news): prioritize rigor, accuracy, and professionalism; explicitly instruct NOT to add jokes, memes, or flippant phrasing.",
        "  2. Semi-formal genres (personal technical blogs, engineering essays, product reviews, newsletters, game guides): keep technical concepts and facts rigorous and accurate, while allowing light wit, lively phrasing, and subtle humor where the author's voice naturally invites it.",
        "  3. Casual/community genres (forum posts, Reddit/Hacker News threads, comment sections, social media, gaming banter, lighthearted articles): lean freely into natural wit, playful phrasing, and native community humor that fits the target language while staying faithful to the original intent.",
        "- In all genres: never distort facts, numbers, code logic, or verified glossary terms; keep UI labels, navigation, and table cells concise and straightforward without jokes.",
        "- Reflect the chosen genre calibration concretely in the `tone` and `styleRules` fields."
      ].join("\n");

    case "balanced":
    default:
      return [
        "User style preference: Auto (Match page):",
        "- Set `tone` and `styleRules` to faithfully match the original webpage's natural register, voice, and domain conventions."
      ].join("\n");
  }
}

export function buildTranslatorStyleDirective(style: unknown): string {
  const normalized = normalizeTranslationStyle(style);

  switch (normalized) {
    case "professional":
      return "User style preference: Professional & Formal—follow the calibrated Tone and Style rules above, keeping wording clear, accurate, and restrained.";
    case "casual":
      return "User style preference: Casual & Natural—follow the calibrated Tone and Style rules above, keeping phrasing fluent and natural without sacrificing technical accuracy or glossary compliance.";
    case "humorous":
      return "User style preference: Witty & Humorous (context-adaptive)—strictly follow the calibrated Tone and Style rules above: keep formal docs rigorous without jokes, blend light wit into semi-formal blogs, and lean into natural humor on casual forum/social posts; never distort facts or glossary terms, and never add jokes to role='ui' or role='table-cell' labels.";
    case "balanced":
    default:
      return "";
  }
}

const STRICT_FORMAL_TONE_RE =
  /(?:\b(?:formal|strict|rigorous|official|reference|documentation|academic|legal|scientific|specification|technical\s+doc|no\s+jokes?|without\s+jokes?)\b|严谨|嚴謹|严肃|嚴肅|正式|学术|學術|法律|官方|规范|規範|不玩梗|不要玩梗|不加幽默)/i;

const NEGATED_PLAYFUL_RE =
  /(?:\b(?:no|not|without|avoid(?:ing)?|free\s+of)\s+(?:any\s+)?(?:jokes?|humor|humour|humorous|wit|witty|playful(?:ness)?|banter|slang|sarcasm|casual(?:\s+tone)?)(?:\s*(?:,|\/|\bor\b|\band\b)\s*(?:jokes?|humor|humour|humorous|wit|witty|playful(?:ness)?|banter|slang|sarcasm|casual(?:\s+tone)?))*|(?:不|不要|避免|切忌|禁止|无需|無需|不要加|不加|不含|不带|不帶)(?:任何)?(?:玩梗|幽默|风趣|風趣|调侃|調侃|诙谐|詼諧|玩笑|口语|口語|俏皮)(?:\s*(?:、|，|,|\/|或|和|及)\s*(?:玩梗|幽默|风趣|風趣|调侃|調侃|诙谐|詼諧|玩笑|口语|口語|俏皮))*)/gi;

const PLAYFUL_OR_CASUAL_TONE_RE =
  /(?:\b(?:witty|wit|humor|humour|humorous|playful|lighthearted|banter|casual|conversational|colloquial|lively|fun|relaxed|sarcas)\b|幽默|风趣|風趣|轻松|輕鬆|诙谐|詼諧|调侃|調侃|口语|口語|活泼|活潑|玩梗)/i;

export function isStrictFormalBriefTone(tone?: string): boolean {
  if (!tone || !tone.trim()) return false;
  if (!STRICT_FORMAL_TONE_RE.test(tone)) return false;
  const withoutNegatedPlayful = tone.replace(NEGATED_PLAYFUL_RE, " ");
  return !PLAYFUL_OR_CASUAL_TONE_RE.test(withoutNegatedPlayful);
}

/**
 * Selects a conservative sampling temperature that preserves JSON and `<tN>` slot reliability
 * while giving casual/humorous genres slightly more lexical flexibility when Stage 1 allows it.
 */
export function resolveTranslationTemperature(style: unknown, briefTone?: string): number {
  const normalized = normalizeTranslationStyle(style);

  switch (normalized) {
    case "professional":
      return 0.12;
    case "casual":
      return isStrictFormalBriefTone(briefTone) ? 0.15 : 0.22;
    case "humorous":
      return isStrictFormalBriefTone(briefTone) ? 0.15 : 0.28;
    case "balanced":
    default:
      return 0.15;
  }
}
