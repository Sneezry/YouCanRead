const INLINE_SLOT_TAG_RE = /<\/?(?:t\d+|keep)>/g;
const PURE_ASCII_LETTERS_RE = /^[a-z]+$/;
const ASCII_TOKEN_RE = /[a-z0-9]+/g;
const PHRASE_GAP_RE = /^[\s_-]+$/;
const STANDALONE_EDGE_PUNCT_RE =
  /^[\s"'`“”‘’([{<\-–—:;,./!?·•|]+|[\s"'`“”‘’)\]}>\-–—:;,./!?·•|]+$/g;
const CJK_SCRIPT_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

export interface CompiledTermMatcher {
  term: string;
  normTerm: string;
  isMultiWord: boolean;
  match: (plainText: string, plainLower: string) => boolean;
  matchStandalone: (plainText: string, plainLower: string) => boolean;
  expectedTargetLower?: string;
  expectedTargetsLower?: string[];
  updatedAt?: number;
}

export function stripInlineSlotTags(text: string): string {
  if (!text || !text.includes("<")) return text;
  return text.replace(INLINE_SLOT_TAG_RE, "");
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasCjkScript(text: string): boolean {
  return CJK_SCRIPT_RE.test(text);
}

function normalizeExpectedTargets(
  raw?: string | string[]
): string[] | undefined {
  if (!raw) return undefined;
  const list = Array.isArray(raw) ? raw : [raw];
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item !== "string") continue;
    const cleaned = stripInlineSlotTags(item).trim().toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    deduped.push(cleaned);
  }
  return deduped.length > 0 ? deduped : undefined;
}

/**
 * Returns true iff `a` and `b` have Damerau-Levenshtein distance === 1
 * (single substitution, insertion, deletion, or adjacent character swap).
 */
function isDamerauLevenshteinOne(a: string, b: string): boolean {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > 1) return false;

  let i = 0;
  const minLen = Math.min(lenA, lenB);
  while (i < minLen && a.charCodeAt(i) === b.charCodeAt(i)) {
    i++;
  }
  if (i === minLen) {
    return lenA !== lenB;
  }

  if (lenA === lenB) {
    // Substitution at i
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    // Adjacent transposition at i, i + 1
    if (
      i + 1 < lenA &&
      a.charCodeAt(i) === b.charCodeAt(i + 1) &&
      a.charCodeAt(i + 1) === b.charCodeAt(i) &&
      a.slice(i + 2) === b.slice(i + 2)
    ) {
      return true;
    }
    return false;
  }

  if (lenA + 1 === lenB) {
    return a.slice(i) === b.slice(i + 1);
  }
  return a.slice(i + 1) === b.slice(i);
}

function isNearAlphabeticWord(termWord: string, textWord: string): boolean {
  if (termWord === textWord) return true;
  if (!PURE_ASCII_LETTERS_RE.test(textWord)) return false;
  if (termWord.charCodeAt(0) !== textWord.charCodeAt(0)) return false;

  const minLen = Math.min(termWord.length, textWord.length);
  // Plural / singular 's' inflection on words of length >= 4
  if (minLen >= 4 && (textWord === `${termWord}s` || termWord === `${textWord}s`)) {
    return true;
  }
  // Single-character typo on longer alphabetic words (>= 6 letters)
  if (minLen >= 6 && isDamerauLevenshteinOne(termWord, textWord)) {
    return true;
  }
  return false;
}

/**
 * Conservative typo/inflection-tolerant matching for multi-word pure-alphabetic ASCII phrases
 * (e.g. matching Wowhead's typo "Turbulant Timeways" against glossary term "Turbulent Timeways").
 * Requires ALL words except at most 1 to match verbatim and consecutive tokens to be separated
 * only by whitespace/hyphen/underscore (never across punctuation boundaries).
 */
function matchNearMultiWordPhrase(
  plainLower: string,
  words: string[],
  anchorWords: string[]
): boolean {
  let hasAnchor = false;
  for (let i = 0; i < anchorWords.length; i++) {
    if (plainLower.includes(anchorWords[i]!)) {
      hasAnchor = true;
      break;
    }
  }
  if (!hasAnchor) return false;

  const tokens: Array<{ word: string; start: number; end: number }> = [];
  ASCII_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ASCII_TOKEN_RE.exec(plainLower)) !== null) {
    tokens.push({ word: m[0], start: m.index, end: m.index + m[0].length });
  }
  const n = words.length;
  if (tokens.length < n) return false;

  for (let i = 0; i <= tokens.length - n; i++) {
    let contiguous = true;
    for (let k = 0; k < n - 1; k++) {
      const gap = plainLower.slice(tokens[i + k]!.end, tokens[i + k + 1]!.start);
      if (!PHRASE_GAP_RE.test(gap)) {
        contiguous = false;
        break;
      }
    }
    if (!contiguous) continue;

    let mismatches = 0;
    let valid = true;
    for (let k = 0; k < n; k++) {
      const wTerm = words[k]!;
      const wText = tokens[i + k]!.word;
      if (wTerm === wText) continue;
      mismatches += 1;
      if (mismatches > 1 || !isNearAlphabeticWord(wTerm, wText)) {
        valid = false;
        break;
      }
    }
    if (valid) return true;
  }
  return false;
}

/**
 * Compiles a fast, word-boundary-safe matcher for a glossary source term or context name.
 * - Non-ASCII terms (CJK/kana/hangul/etc.) use case-insensitive substring matching.
 * - ASCII terms enforce alphanumeric word boundaries (`(?<![a-z0-9])...(?![a-z0-9])`) and allow
 *   flexible whitespace/hyphen/underscore separators across multi-word phrases.
 * - Multi-word pure-alphabetic ASCII phrases (>= 10 letters) additionally allow a single-word
 *   plural or 1-character typo while requiring all remaining words to match verbatim.
 * - Short 2-character ASCII uppercase acronyms (e.g. "AI", "XP", "HP") match case-sensitively
 *   so common lowercase words aren't falsely triggered.
 */
export function compileTermMatcher(
  term: string,
  options?: {
    minAsciiLength?: number;
    expectedTarget?: string | string[];
    updatedAt?: number;
  }
): CompiledTermMatcher | null {
  const trimmed = term.trim();
  if (!trimmed) return null;

  const expectedTargetsLower = normalizeExpectedTargets(options?.expectedTarget);
  const expectedTargetLower = expectedTargetsLower?.[0];
  const updatedAt = options?.updatedAt;

  const hasNonAscii = /[^\x00-\x7F]/.test(trimmed);
  if (hasNonAscii) {
    const minNonAscii = options?.minAsciiLength && options.minAsciiLength >= 2 ? 2 : 1;
    if (trimmed.length < minNonAscii) return null;
    const lowerNeedle = trimmed.toLowerCase();
    return {
      term: trimmed,
      normTerm: lowerNeedle,
      isMultiWord: trimmed.length >= 2,
      expectedTargetLower,
      expectedTargetsLower,
      updatedAt,
      match: (_plainText, plainLower) => plainLower.includes(lowerNeedle),
      matchStandalone: (_plainText, plainLower) =>
        plainLower.replace(STANDALONE_EDGE_PUNCT_RE, "").trim() === lowerNeedle
    };
  }

  const normalizedWords = trimmed
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const minAsciiLength = options?.minAsciiLength ?? 2;
  if (normalizedWords.length < minAsciiLength) return null;

  const isShortAcronym = normalizedWords.length === 2;
  if (isShortAcronym && !/^[A-Z0-9]{2}$/.test(trimmed)) {
    // Reject 2-letter lowercase/mixed ASCII words like "of", "in", "to"
    return null;
  }

  const words = normalizedWords.split(" ").filter(Boolean);
  const pattern = isShortAcronym
    ? escapeRegExp(trimmed)
    : words.map(escapeRegExp).join("[\\s_-]+");
  const flags = isShortAcronym ? "" : "i";
  const precheckToken = words[0] ?? normalizedWords;

  const totalLetters = words.reduce((sum, w) => sum + w.length, 0);
  const anchorWords = words.filter((w) => w.length >= 4);
  const allowNearMultiWord =
    words.length >= 2 &&
    totalLetters >= 10 &&
    anchorWords.length > 0 &&
    words.every((w) => PURE_ASCII_LETTERS_RE.test(w));

  let regex: RegExp | null = null;
  try {
    regex = new RegExp(`(?<![A-Za-z0-9])${pattern}(?![A-Za-z0-9])`, flags);
  } catch {
    regex = null;
  }

  const matchExact = (plainText: string, plainLower: string): boolean => {
    if (!plainLower.includes(precheckToken)) return false;
    if (regex) return regex.test(plainText);
    return plainLower.includes(normalizedWords);
  };

  const match = (plainText: string, plainLower: string): boolean => {
    if (matchExact(plainText, plainLower)) return true;
    if (allowNearMultiWord) {
      return matchNearMultiWordPhrase(plainLower, words, anchorWords);
    }
    return false;
  };

  const matchStandalone = (plainText: string, plainLower: string): boolean => {
    const strippedText = plainText.replace(STANDALONE_EDGE_PUNCT_RE, "").trim();
    if (!strippedText) return false;
    const strippedLower = strippedText.toLowerCase();
    const strippedWords = strippedLower.replace(/[_-]+/g, " ").split(/\s+/).filter(Boolean);
    if (strippedWords.length !== words.length) return false;
    if (Math.abs(strippedLower.length - normalizedWords.length) > 2) return false;
    return match(strippedText, strippedLower);
  };

  return {
    term: trimmed,
    normTerm: normalizedWords,
    isMultiWord: words.length >= 2,
    expectedTargetLower,
    expectedTargetsLower,
    updatedAt,
    match,
    matchStandalone
  };
}

export function matchTermInText(
  text: string,
  term: string,
  options?: { minAsciiLength?: number }
): boolean {
  if (!text) return false;
  const compiled = compileTermMatcher(term, options);
  if (!compiled) return false;
  const plain = stripInlineSlotTags(text);
  return compiled.match(plain, plain.toLowerCase());
}

function translationMatchesExpected(
  plainTranslatedLower: string,
  expectedTargetsLower: string[]
): boolean {
  for (let i = 0; i < expectedTargetsLower.length; i++) {
    if (plainTranslatedLower.includes(expectedTargetsLower[i]!)) {
      return true;
    }
  }
  return false;
}

/**
 * Determines whether a cached translation block is stale given a set of invalidated terms.
 * - If a matcher has no `expectedTargetsLower` (e.g. user edited/deleted term), ANY block whose
 *   source mentions that term is treated as stale.
 * - If a matcher specifies `expectedTargetsLower` (e.g. newly auto-learned term or startup
 *   reconciliation), a block whose cached translation ALREADY contains any acceptable target is
 *   preserved; otherwise it is evicted.
 */
export function isCachedBlockStaleForTerms(
  source: string,
  translated: string,
  matchers: CompiledTermMatcher[]
): boolean {
  if (!source || matchers.length === 0) return false;
  const plainSource = stripInlineSlotTags(source);
  const plainSourceLower = plainSource.toLowerCase();
  let plainTranslatedLower: string | null = null;

  for (const matcher of matchers) {
    if (!matcher.match(plainSource, plainSourceLower)) continue;
    const expected = matcher.expectedTargetsLower;
    if (!expected || expected.length === 0) {
      return true;
    }
    if (plainTranslatedLower === null) {
      plainTranslatedLower = stripInlineSlotTags(translated || "").toLowerCase();
    }
    if (!translationMatchesExpected(plainTranslatedLower, expected)) {
      return true;
    }
  }
  return false;
}

/**
 * Read-time staleness guard that rejects cached blocks contradicting the current page's active
 * verified/user glossary while avoiding cache thrashing on ordinary prose homographs
 * (e.g. single word "forever" inside a sentence when "Forever" is a domain term).
 *
 * Returns the stale matcher(s) that matched `source` without matching any expected target in
 * `translated`, subject to at least one zero-thrashing guarantee:
 * 1. Standalone match (the entire trimmed block is the term, e.g. nav link / heading / badge), OR
 * 2. Multi-word verified/user term whose expected target uses invariant CJK script, OR
 * 3. Cached block predates the glossary entry (`cachedUpdatedAt < matcher.updatedAt`).
 */
export function findStaleReadTimeMatchers(
  source: string,
  translated: string,
  matchers: CompiledTermMatcher[],
  cachedUpdatedAt?: number
): CompiledTermMatcher[] {
  if (!source || matchers.length === 0) return [];
  const plainSource = stripInlineSlotTags(source);
  const plainSourceLower = plainSource.toLowerCase();
  let plainTranslatedLower: string | null = null;
  let stale: CompiledTermMatcher[] | null = null;

  for (const matcher of matchers) {
    const expected = matcher.expectedTargetsLower;
    if (!expected || expected.length === 0) continue;
    if (!matcher.match(plainSource, plainSourceLower)) continue;

    if (plainTranslatedLower === null) {
      plainTranslatedLower = stripInlineSlotTags(translated || "").toLowerCase();
    }
    if (translationMatchesExpected(plainTranslatedLower, expected)) continue;

    const isStandalone = matcher.matchStandalone(plainSource, plainSourceLower);
    const isMultiWordCjk = matcher.isMultiWord && expected.every(hasCjkScript);
    const isOlderThanGlossary =
      typeof cachedUpdatedAt === "number" &&
      cachedUpdatedAt > 0 &&
      typeof matcher.updatedAt === "number" &&
      matcher.updatedAt > 0 &&
      cachedUpdatedAt < matcher.updatedAt;

    if (isStandalone || isMultiWordCjk || isOlderThanGlossary) {
      if (!stale) stale = [];
      stale.push(matcher);
    }
  }

  return stale ?? [];
}

export function isCachedBlockStaleAtReadTime(
  source: string,
  translated: string,
  matchers: CompiledTermMatcher[],
  cachedUpdatedAt?: number
): boolean {
  return findStaleReadTimeMatchers(source, translated, matchers, cachedUpdatedAt).length > 0;
}
