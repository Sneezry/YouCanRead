import type {
  AlternateLocaleLink,
  PageDigest,
  PageLinkHint,
  TextBlockRole,
  TranslationUnit
} from "../shared/types.js";
import {
  hasHiddenComposedAncestor,
  isElementVisuallyHidden,
  isTextNodeVisuallyHidden,
  safeComputedStyle
} from "./domVisibility.js";

const SKIP_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "TEXTAREA",
  "INPUT",
  "SELECT",
  "SVG",
  "CANVAS",
  "MATH",
  "CODE",
  "PRE",
  "KBD",
  "SAMP",
  "VAR",
  "IFRAME",
  "OBJECT",
  "EMBED",
  "AUDIO",
  "VIDEO",
  "HEAD",
  "META",
  "LINK",
  "TITLE",
  "BR",
  "HR",
  "IMG",
  "PICTURE",
  "SOURCE"
]);

const IMMUTABLE_INLINE_TAGS = new Set(["CODE", "KBD", "SAMP", "VAR"]);

const INLINE_TAGS = new Set([
  "A",
  "ABBR",
  "ACRONYM",
  "B",
  "BDI",
  "BDO",
  "BIG",
  "CITE",
  "DATA",
  "DEL",
  "DFN",
  "EM",
  "FONT",
  "I",
  "INS",
  "LABEL",
  "MARK",
  "Q",
  "RP",
  "RT",
  "RUBY",
  "S",
  "SMALL",
  "SPAN",
  "STRIKE",
  "STRONG",
  "SUB",
  "SUP",
  "TIME",
  "TT",
  "U",
  "WBR"
]);

const ICON_CLASS_PATTERN =
  /(?:^|\s)(?:material-icons(?:-[a-z]+)?|material-symbols(?:-[a-z]+)?|fa|fas|far|fab|fal|fad|fa-[a-z0-9-]+|codicon|octicon|glyphicon|icomoon|iconfont|ri-[a-z0-9-]+|bi-[a-z0-9-]+|el-icon-[a-z0-9-]+)(?:\s|$)/i;

const ICON_FONT_PATTERN =
  /material\s+(?:icons|symbols)|font\s*awesome|fontawesome|codicon|icomoon|glyphicons|segoe\s+(?:fluent|mdl2)|phosphor|remixicon|bootstrap-icons/i;

const UI_CONTAINER_TAGS = new Set(["BUTTON", "NAV", "MENU", "SUMMARY", "LABEL"]);
const HEADING_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6"]);

export interface ExtractedTextBlock {
  id: string;
  container: Element;
  nodes: Text[];
  sourceNodeValues?: readonly string[];
  serializedText: string;
  plainText: string;
  role: TextBlockRole;
  hasSlots: boolean;
  slotCount: number;
}

export interface ExtractedPlaceholder {
  id: string;
  element: HTMLInputElement | HTMLTextAreaElement;
  originalText: string;
}

export interface ExtractionResult {
  blocks: ExtractedTextBlock[];
  placeholders: ExtractedPlaceholder[];
  shadowRoots: ShadowRoot[];
}

export function isIconElement(el: Element): boolean {
  const cls = typeof el.className === "string" ? el.className : "";
  if (cls && ICON_CLASS_PATTERN.test(cls)) {
    return true;
  }

  const style = safeComputedStyle(el);
  if (style?.fontFamily && ICON_FONT_PATTERN.test(style.fontFamily)) {
    return true;
  }

  if (el.getAttribute("aria-hidden") === "true") {
    const raw = (el.textContent ?? "").trim();
    // Icon ligatures like "chevron_right", "arrow_back", or single symbol glyphs
    if (raw.length <= 2 || /^[a-z0-9_+-]+$/.test(raw)) {
      return true;
    }
  }

  return false;
}

export function shouldSkipElement(el: Element): boolean {
  if (el.getAttribute("data-youcanread-ui") === "true") return true;
  if (SKIP_TAGS.has(el.tagName)) return true;

  const translateAttr = el.getAttribute("translate");
  if (translateAttr && translateAttr.toLowerCase() === "no") return true;

  if (el.classList?.contains("notranslate")) return true;

  const contentEditable = el.getAttribute("contenteditable");
  if (
    contentEditable === "" ||
    contentEditable === "true" ||
    contentEditable === "plaintext-only" ||
    (el as HTMLElement).isContentEditable
  ) {
    return true;
  }

  if (isIconElement(el)) return true;

  if (isElementVisuallyHidden(el, { treatZeroOpacityAsHidden: false })) {
    return true;
  }

  return false;
}

function isInlineForGrouping(el: Element): boolean {
  if (!INLINE_TAGS.has(el.tagName)) return false;
  const style = safeComputedStyle(el);
  if (!style) return true;
  const display = style.display;
  // Treat flex/grid/block-styled spans or links as separate layout containers
  if (
    display === "block" ||
    display === "flex" ||
    display === "inline-flex" ||
    display === "grid" ||
    display === "inline-grid" ||
    display === "table" ||
    display === "table-row" ||
    display === "table-cell" ||
    display === "list-item"
  ) {
    return false;
  }
  return true;
}

export function isTranslatableText(text: string, targetLanguageCode?: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  // Skip URLs, emails, handles, pure numbers/symbols/timestamps/versions
  if (/^(?:https?:\/\/|www\.|mailto:|@[\w.-]+$)/i.test(trimmed)) return false;
  if (/^[vV]?\d+(?:[.,:/-]\d+)*[%$€£¥+]?$/.test(trimmed)) return false;
  if (/^[\d\s.,:;!?@#$%^&*()_+\-=[\]{}|\\/<>~`'"“”‘’—–·•…©®™]+$/.test(trimmed)) {
    return false;
  }

  const cjkChars = trimmed.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? [];
  const letterChars = trimmed.match(/\p{L}/gu) ?? [];
  if (letterChars.length === 0) return false;
  if (cjkChars.length === 0 && letterChars.length < 2) return false;

  // Avoid re-translating text already predominantly in the target non-Latin script
  if (targetLanguageCode === "zh-CN" || targetLanguageCode === "zh-TW") {
    const hanChars = trimmed.match(/[\u3400-\u9fff]/g) ?? [];
    const kanaOrHangul = trimmed.match(/[\u3040-\u30ff\uac00-\ud7af]/g) ?? [];
    const latinWords = trimmed.match(/[A-Za-z]{2,}/g) ?? [];
    if (
      hanChars.length >= 2 &&
      kanaOrHangul.length === 0 &&
      latinWords.length === 0 &&
      hanChars.length / letterChars.length >= 0.85
    ) {
      return false;
    }
  } else if (targetLanguageCode === "ja") {
    const kana = trimmed.match(/[\u3040-\u30ff]/g) ?? [];
    const latinWords = trimmed.match(/[A-Za-z]{3,}/g) ?? [];
    if (kana.length >= 2 && latinWords.length === 0) {
      return false;
    }
  } else if (targetLanguageCode === "ko") {
    const hangul = trimmed.match(/[\uac00-\ud7af]/g) ?? [];
    const latinWords = trimmed.match(/[A-Za-z]{3,}/g) ?? [];
    if (hangul.length >= 2 && latinWords.length === 0) {
      return false;
    }
  } else if (targetLanguageCode === "ru") {
    const cyrillic = trimmed.match(/[\u0400-\u04ff]/g) ?? [];
    if (cyrillic.length >= 2 && cyrillic.length / letterChars.length >= 0.85) {
      return false;
    }
  } else if (targetLanguageCode === "ar") {
    const arabic = trimmed.match(/[\u0600-\u06ff]/g) ?? [];
    if (arabic.length >= 2 && arabic.length / letterChars.length >= 0.85) {
      return false;
    }
  }

  return true;
}

function classifyRole(container: Element): TextBlockRole {
  const tag = container.tagName;
  if (HEADING_TAGS.has(tag)) return "heading";
  if (tag === "P" || tag === "BLOCKQUOTE" || tag === "ARTICLE") return "paragraph";
  if (tag === "LI" || tag === "DT" || tag === "DD") return "list-item";
  if (tag === "TD" || tag === "TH") return "table-cell";
  if (tag === "FIGCAPTION" || tag === "CAPTION") return "caption";
  if (UI_CONTAINER_TAGS.has(tag) || container.getAttribute("role") === "button") return "ui";
  if (container.closest("nav, header, button, [role='tab'], [role='menuitem'], [role='button']")) {
    return "ui";
  }
  return "other";
}

function hasDirectBlockDescendants(el: Element): boolean {
  for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
    if (shouldSkipElement(child)) continue;
    if (IMMUTABLE_INLINE_TAGS.has(child.tagName)) continue;
    if (!isInlineForGrouping(child)) return true;
    if (hasDirectBlockDescendants(child)) return true;
  }
  return false;
}

function serializeInlineRun(
  container: Element,
  runNodes: Array<{ kind: "text"; node: Text } | { kind: "keep"; text: string }>,
  blockId: string,
  targetLanguageCode?: string
): ExtractedTextBlock | null {
  // Trim leading/trailing whitespace-only text nodes from the run
  let start = 0;
  let end = runNodes.length - 1;
  while (
    start <= end &&
    runNodes[start]!.kind === "text" &&
    !(runNodes[start] as { kind: "text"; node: Text }).node.nodeValue?.trim()
  ) {
    start++;
  }
  while (
    end >= start &&
    runNodes[end]!.kind === "text" &&
    !(runNodes[end] as { kind: "text"; node: Text }).node.nodeValue?.trim()
  ) {
    end--;
  }

  if (start > end) return null;

  const trimmedRun = runNodes.slice(start, end + 1);
  const textNodes: Text[] = [];
  const plainParts: string[] = [];

  for (const part of trimmedRun) {
    if (part.kind === "text") {
      if ((part.node.nodeValue ?? "").length > 0) {
        textNodes.push(part.node);
        plainParts.push(part.node.nodeValue ?? "");
      }
    } else {
      plainParts.push(part.text);
    }
  }

  if (textNodes.length === 0) return null;

  const plainText = plainParts.join("").replace(/\s+/g, " ").trim();
  if (!isTranslatableText(plainText, targetLanguageCode)) {
    return null;
  }

  const hasKeep = trimmedRun.some((p) => p.kind === "keep");
  const hasSlots = textNodes.length > 1 || hasKeep;

  let serializedText: string;
  if (!hasSlots) {
    serializedText = (textNodes[0]!.nodeValue ?? "").replace(/\s+/g, " ").trim();
  } else {
    let slotIdx = 0;
    const chunks: string[] = [];
    for (const part of trimmedRun) {
      if (part.kind === "text") {
        const val = (part.node.nodeValue ?? "").replace(/\s+/g, " ");
        if (val.length === 0) continue;
        chunks.push(`<t${slotIdx}>${val}</t${slotIdx}>`);
        slotIdx++;
      } else {
        chunks.push(`<keep>${part.text}</keep>`);
      }
    }
    serializedText = chunks.join("");
  }

  return {
    id: blockId,
    container,
    nodes: textNodes,
    sourceNodeValues: textNodes.map((node) => node.nodeValue ?? ""),
    serializedText,
    plainText,
    role: classifyRole(container),
    hasSlots,
    slotCount: textNodes.length
  };
}

export function extractTranslatableContent(
  root: ParentNode,
  options: {
    targetLanguageCode?: string;
    skipTextNodes?: WeakSet<Text>;
    skipPlaceholders?: WeakSet<Element>;
    idPrefix?: string;
  } = {}
): ExtractionResult {
  const blocks: ExtractedTextBlock[] = [];
  const placeholders: ExtractedPlaceholder[] = [];
  const shadowRoots: ShadowRoot[] = [];
  const seenShadowRoots = new Set<ShadowRoot>();
  const prefix = options.idPrefix ?? "b";
  let blockCounter = 0;
  let placeholderCounter = 0;

  function collectPlaceholderIfEligible(el: Element): boolean {
    if (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") return false;
    if (options.skipPlaceholders?.has(el)) return true;
    if (
      el.getAttribute("translate") === "no" ||
      el.classList.contains("notranslate") ||
      el.getAttribute("aria-hidden") === "true" ||
      isElementVisuallyHidden(el, { treatZeroOpacityAsHidden: false })
    ) {
      return true;
    }
    const inputEl = el as HTMLInputElement | HTMLTextAreaElement;
    const placeholder = inputEl.placeholder;
    if (placeholder && isTranslatableText(placeholder, options.targetLanguageCode)) {
      placeholders.push({
        id: `${prefix}_ph_${placeholderCounter++}`,
        element: inputEl,
        originalText: placeholder
      });
    }
    return true;
  }

  function collectInlineSubtree(
    el: Element,
    run: Array<{ kind: "text"; node: Text } | { kind: "keep"; text: string }>
  ): void {
    if (el.shadowRoot && !seenShadowRoots.has(el.shadowRoot)) {
      seenShadowRoots.add(el.shadowRoot);
      shadowRoots.push(el.shadowRoot);
      walkParent(el.shadowRoot);
    }

    for (let child = el.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 3) {
        const textNode = child as Text;
        if (options.skipTextNodes?.has(textNode)) continue;
        if (isTextNodeVisuallyHidden(textNode, { treatZeroOpacityAsHidden: false })) continue;
        run.push({ kind: "text", node: textNode });
      } else if (child.nodeType === 1) {
        const childEl = child as Element;
        if (collectPlaceholderIfEligible(childEl)) continue;
        if (isElementVisuallyHidden(childEl, { treatZeroOpacityAsHidden: false })) continue;
        if (IMMUTABLE_INLINE_TAGS.has(childEl.tagName)) {
          const keepText = (childEl.textContent ?? "").trim();
          if (keepText) {
            run.push({ kind: "keep", text: keepText });
          }
          continue;
        }
        if (shouldSkipElement(childEl)) continue;
        collectInlineSubtree(childEl, run);
      }
    }
  }

  function flushRun(
    container: Element,
    run: Array<{ kind: "text"; node: Text } | { kind: "keep"; text: string }>
  ): void {
    if (run.length === 0) return;
    const block = serializeInlineRun(
      container,
      run,
      `${prefix}_${blockCounter}`,
      options.targetLanguageCode
    );
    run.length = 0;
    if (block) {
      blockCounter++;
      blocks.push(block);
    }
  }

  function walkElement(el: Element): void {
    // Capture input/textarea placeholders before skipping form controls
    if (collectPlaceholderIfEligible(el)) {
      return;
    }

    if (shouldSkipElement(el)) return;

    if (el.shadowRoot && !seenShadowRoots.has(el.shadowRoot)) {
      seenShadowRoots.add(el.shadowRoot);
      shadowRoots.push(el.shadowRoot);
      walkParent(el.shadowRoot);
    }

    // Leaf phrasing block: collect all inline content as one unified contextual block
    if (!hasDirectBlockDescendants(el)) {
      const run: Array<{ kind: "text"; node: Text } | { kind: "keep"; text: string }> = [];
      collectInlineSubtree(el, run);
      flushRun(el, run);
      return;
    }

    // Mixed container (contains nested block children + possibly loose inline children)
    const inlineRun: Array<{ kind: "text"; node: Text } | { kind: "keep"; text: string }> = [];
    for (let child = el.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 3) {
        const textNode = child as Text;
        if (
          !options.skipTextNodes?.has(textNode) &&
          !isTextNodeVisuallyHidden(textNode, { treatZeroOpacityAsHidden: false })
        ) {
          inlineRun.push({ kind: "text", node: textNode });
        }
      } else if (child.nodeType === 1) {
        const childEl = child as Element;
        if (collectPlaceholderIfEligible(childEl)) {
          flushRun(el, inlineRun);
          continue;
        }
        if (isElementVisuallyHidden(childEl, { treatZeroOpacityAsHidden: false })) {
          continue;
        }
        if (IMMUTABLE_INLINE_TAGS.has(childEl.tagName)) {
          const keepText = (childEl.textContent ?? "").trim();
          if (keepText) {
            inlineRun.push({ kind: "keep", text: keepText });
          }
          continue;
        }
        if (shouldSkipElement(childEl)) {
          // Break run at <br> or <hr> so separate lines remain distinct blocks
          if (childEl.tagName === "BR" || childEl.tagName === "HR") {
            flushRun(el, inlineRun);
          }
          continue;
        }
        if (isInlineForGrouping(childEl) && !hasDirectBlockDescendants(childEl)) {
          collectInlineSubtree(childEl, inlineRun);
        } else {
          flushRun(el, inlineRun);
          walkElement(childEl);
        }
      }
    }
    flushRun(el, inlineRun);
  }

  function walkParent(parent: ParentNode): void {
    if ((parent as Node).nodeType === 1) {
      walkElement(parent as Element);
      return;
    }
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 1) {
        walkElement(child as Element);
      }
    }
  }

  // When dynamically extracting a descendant subtree (e.g. from MutationObserver),
  // abort immediately if any composed ancestor hides it (display: none, .sr-only,
  // closed <details>, or unslotted Shadow DOM).
  if ((root as Node).nodeType === 1) {
    const rootEl = root as Element;
    const rootTag = rootEl.tagName?.toUpperCase();
    if (
      rootTag !== "BODY" &&
      rootTag !== "HTML" &&
      hasHiddenComposedAncestor(rootEl, { treatZeroOpacityAsHidden: false })
    ) {
      return { blocks, placeholders, shadowRoots };
    }
  } else if ((root as Node).nodeType === 11 && "host" in root) {
    const host = (root as ShadowRoot).host;
    if (
      host &&
      (shouldSkipElement(host) ||
        hasHiddenComposedAncestor(host, { treatZeroOpacityAsHidden: false }))
    ) {
      return { blocks, placeholders, shadowRoots };
    }
  }

  walkParent(root);

  return { blocks, placeholders, shadowRoots };
}

function preserveBoundaryWhitespace(original: string, translated: string): string {
  const lead = original.match(/^\s+/)?.[0] ?? "";
  const trail = original.match(/\s+$/)?.[0] ?? "";
  const core = translated.trim();
  if (!core) return original;
  return `${lead}${core}${trail}`;
}

export function parseSlotTranslation(rawTranslated: string, slotCount: number): string[] | null {
  const results: string[] = [];
  for (let i = 0; i < slotCount; i++) {
    const regex = new RegExp(`<t${i}>([\\s\\S]*?)<\\/t${i}>`, "i");
    const match = rawTranslated.match(regex);
    if (!match) return null;
    const cleaned = (match[1] ?? "")
      .replace(/<\/?keep>/gi, "")
      .replace(/<\/?t\d+>/gi, "");
    results.push(cleaned);
  }
  return results;
}

export function applyTranslationToBlock(
  block: ExtractedTextBlock,
  translated: string
): { applied: boolean; values: Map<Text, string> } {
  const values = new Map<Text, string>();
  if (!translated || !translated.trim()) {
    return { applied: false, values };
  }

  if (!block.hasSlots && block.nodes.length === 1) {
    const node = block.nodes[0]!;
    const cleaned = translated.replace(/<\/?t\d+>/gi, "").replace(/<\/?keep>/gi, "");
    const nextValue = preserveBoundaryWhitespace(node.nodeValue ?? "", cleaned);
    node.nodeValue = nextValue;
    values.set(node, nextValue);
    return { applied: true, values };
  }

  const parsedSlots = parseSlotTranslation(translated, block.slotCount);
  if (!parsedSlots || parsedSlots.length !== block.nodes.length) {
    // Safety fallback: never inject raw <t0> tags into the page DOM
    return { applied: false, values };
  }

  for (let i = 0; i < block.nodes.length; i++) {
    const node = block.nodes[i]!;
    const nextValue = parsedSlots[i]!;
    node.nodeValue = nextValue;
    values.set(node, nextValue);
  }

  return { applied: true, values };
}

export function toTranslationUnit(block: ExtractedTextBlock): TranslationUnit {
  return {
    id: block.id,
    text: block.serializedText,
    role: block.role,
    hasSlots: block.hasSlots,
    slotCount: block.slotCount
  };
}

/**
 * Fallback helper: if a multi-slot inline block fails <tN> slot parsing even after retry,
 * decompose it into individual plain Text-node blocks so translation still succeeds safely
 * without breaking any DOM elements or injecting raw slot tags.
 */
export function splitBlockIntoSingleNodeBlocks(
  block: ExtractedTextBlock,
  targetLanguageCode: string
): ExtractedTextBlock[] {
  const singles: ExtractedTextBlock[] = [];
  block.nodes.forEach((node, idx) => {
    const raw = node.nodeValue ?? "";
    const trimmed = raw.replace(/\s+/g, " ").trim();
    if (!trimmed || !isTranslatableText(trimmed, targetLanguageCode)) return;
    singles.push({
      id: `${block.id}_n${idx}`,
      container: block.container,
      nodes: [node],
      sourceNodeValues: [raw],
      serializedText: trimmed,
      plainText: trimmed,
      role: block.role,
      hasSlots: false,
      slotCount: 1
    });
  });
  return singles;
}

export function extractCandidateTerms(
  blocks: ExtractedTextBlock[],
  maxTerms = 30,
  title?: string
): string[] {
  const counts = new Map<string, number>();

  // Multi-word Title Case proper noun phrases (e.g. "Hollow Knight", "Blade of Miquella", "Elden Ring")
  const titleCasePhrase =
    /\b[A-Z][a-zA-Z0-9'’-]+(?:\s+(?:of|the|and|in|for|to|de|la|du)\s+[A-Z][a-zA-Z0-9'’-]+|\s+[A-Z][a-zA-Z0-9'’-]+){1,4}\b/g;
  // Mid-sentence or post-punctuation capitalized words (proper nouns / expansions / game items / characters)
  const midSentenceCap = /(?<=(?:[a-z,;:]|[—–\-(\["'“‘])\s*)[A-Z][a-zA-Z'’-]{2,}\b/g;
  // Japanese Katakana terms (often loanwords, character/skill/game names)
  const katakanaTerm = /[\u30a0-\u30ffー]{3,}/g;

  const stopWords = new Set([
    "The",
    "This",
    "That",
    "These",
    "Those",
    "When",
    "Where",
    "What",
    "Which",
    "While",
    "With",
    "From",
    "Into",
    "Over",
    "After",
    "Before",
    "About",
    "More",
    "Most",
    "Some",
    "Many",
    "Other",
    "Also",
    "Here",
    "There",
    "They",
    "Their",
    "Your",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
    "Home",
    "Menu",
    "Search",
    "Login",
    "Sign",
    "Settings",
    "Privacy",
    "Terms",
    "Cookie",
    "News",
    "Guide",
    "Guides",
    "Overview",
    "Latest",
    "Read",
    "Click",
    "Share",
    "Comments",
    "Comment",
    "Reply",
    "Next",
    "Previous",
    "Back",
    "View",
    "All",
    "New",
    "Best",
    "Top",
    "How",
    "Why"
  ]);

  const genericTitleSuffix =
    /\s+(?:Guide|Guides|Overview|Rewards|Walkthrough|Tutorial|Summary|Checklist|Tracker|Calendar|Schedule|Details|Info|Database|Questline|Questlines|Event|Events|News|Preview|Patch|Notes|FAQ|Wiki|Tips|Tricks)$/i;

  const bump = (term: string, weight: number) => {
    const cleaned = term.trim().replace(/^['"“‘]+|['"”’]+$/g, "");
    if (cleaned.length < 3 || cleaned.length > 48) return;
    if (stopWords.has(cleaned)) return;
    counts.set(cleaned, (counts.get(cleaned) ?? 0) + weight);
  };

  const bumpWithStem = (term: string, weight: number) => {
    bump(term, weight);
    let stem = term.trim();
    for (let i = 0; i < 2; i++) {
      const stripped = stem.replace(genericTitleSuffix, "").trim();
      if (!stripped || stripped === stem) break;
      stem = stripped;
      bump(stem, weight);
    }
  };

  const allCapWords = new Map<string, number>();
  const prominentCapWords = new Set<string>();
  const singleCapWord = /\b[A-Z][a-zA-Z'’-]{2,}\b/g;

  const scanText = (text: string, weight: number, isProminent: boolean) => {
    for (const match of text.matchAll(titleCasePhrase)) {
      bumpWithStem(match[0], 2 * weight);
    }
    for (const match of text.matchAll(midSentenceCap)) {
      const m = match[0];
      // Non-possessive apostrophe/hyphen proper nouns (e.g. Quel'Thalas, Kael'thas) are strong single-occurrence candidates
      const isCompoundProperNoun = /['’-][A-Za-z]{2,}/.test(m);
      bump(m, isCompoundProperNoun ? Math.max(2, weight) : weight);
    }
    for (const match of text.matchAll(katakanaTerm)) {
      bump(match[0], 2 * weight);
    }
    for (const match of text.matchAll(singleCapWord)) {
      const w = match[0];
      if (!stopWords.has(w)) {
        allCapWords.set(w, (allCapWords.get(w) ?? 0) + 1);
        if (isProminent) prominentCapWords.add(w);
      }
    }
  };

  // Title segments carry high proper-noun signal (e.g. "World of Warcraft: Midnight — Launch Details | Wowhead")
  if (title && title.trim()) {
    scanText(title, 2, true);
    for (const segment of title.split(/\s*(?:\||—|–|:|\s-\s)\s*/)) {
      const trimmedSeg = segment.trim();
      if (!trimmedSeg) continue;
      if (/^[A-Z][a-zA-Z0-9'’-]{2,}(?:\s+[A-Z][a-zA-Z0-9'’-]+){0,3}$/.test(trimmedSeg)) {
        bumpWithStem(trimmedSeg, 2);
      }
    }
  }

  for (const block of blocks) {
    const isHeading = block.role === "heading";
    scanText(block.plainText, isHeading ? 2 : 1, isHeading);
  }

  // Promote single capitalized proper nouns that appear mid-sentence OR in title/headings AND repeat elsewhere
  for (const [word, totalCount] of allCapWords) {
    if (totalCount >= 2 && (counts.has(word) || prominentCapWords.has(word))) {
      bump(word, Math.max(2, totalCount));
    }
  }

  return Array.from(counts.entries())
    .filter(([, score]) => score >= 2)
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, maxTerms)
    .map(([term]) => term);
}

const GENERIC_LINK_TEXTS = new Set([
  "home",
  "menu",
  "search",
  "login",
  "log in",
  "sign in",
  "sign up",
  "register",
  "read more",
  "learn more",
  "click here",
  "more",
  "next",
  "previous",
  "prev",
  "back",
  "top",
  "share",
  "comments",
  "comment",
  "reply",
  "edit",
  "privacy",
  "terms",
  "cookies",
  "about",
  "contact",
  "help",
  "skip to content"
]);

const TRACKING_QUERY_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
  "ref",
  "ref_src",
  "ref_url"
]);

function safeQueryAll(root: ParentNode | null | undefined, selector: string): Element[] {
  if (!root || typeof root.querySelectorAll !== "function") return [];
  try {
    return Array.from(root.querySelectorAll(selector));
  } catch {
    return [];
  }
}

function cleanLinkHref(rawHref: string, baseUrl: string): string | null {
  const trimmed = rawHref.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    /^javascript:/i.test(trimmed) ||
    /^mailto:/i.test(trimmed) ||
    /^tel:/i.test(trimmed)
  ) {
    return null;
  }
  try {
    const parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (TRACKING_QUERY_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.hash = "";
    const out = parsed.toString();
    return out.length > 180 ? `${parsed.origin}${parsed.pathname}`.slice(0, 180) : out;
  } catch {
    return trimmed.startsWith("/") ? trimmed.slice(0, 160) : null;
  }
}

function extractBreadcrumbs(doc: Document): string[] {
  const selectors = [
    'nav[aria-label*="breadcrumb" i] a, nav[aria-label*="breadcrumb" i] [aria-current="page"]',
    '[itemtype*="BreadcrumbList" i] [itemprop="name"]',
    ".breadcrumb a, .breadcrumbs a, .breadcrumb li, .breadcrumbs li"
  ];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const sel of selectors) {
    for (const el of safeQueryAll(doc, sel)) {
      const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
      if (!text || text.length > 60) continue;
      if (/^[>/»›|]+$/.test(text)) continue;
      const key = text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(text);
      if (out.length >= 8) return out;
    }
    if (out.length > 0) break;
  }
  return out;
}

function extractTags(doc: Document): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const cleaned = raw.replace(/\s+/g, " ").trim();
    if (!cleaned || cleaned.length < 2 || cleaned.length > 48) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cleaned);
  };

  const keywords = doc.querySelector?.('meta[name="keywords"]')?.getAttribute("content") ?? "";
  for (const part of keywords.split(/[,，;]+/)) {
    add(part);
    if (out.length >= 12) return out;
  }

  for (const meta of safeQueryAll(
    doc,
    'meta[property="article:section"], meta[property="article:tag"], meta[name="news_keywords"]'
  )) {
    const content = meta.getAttribute("content") ?? "";
    for (const part of content.split(/[,，;]+/)) {
      add(part);
      if (out.length >= 12) return out;
    }
  }

  for (const el of safeQueryAll(doc, 'a[rel="tag"], .tags a, .tag-list a, [class*="tag"] a')) {
    const text = (el.textContent ?? "").replace(/^#/, "");
    add(text);
    if (out.length >= 12) return out;
  }

  return out;
}

function collectJsonLdEntities(node: unknown, out: string[], seen: Set<string>, depth = 0): void {
  if (depth > 3 || out.length >= 12 || !node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectJsonLdEntities(item, out, seen, depth + 1);
      if (out.length >= 12) return;
    }
    return;
  }

  const obj = node as Record<string, unknown>;
  const add = (value: string) => {
    const cleaned = value.replace(/\s+/g, " ").trim();
    if (!cleaned || cleaned.length < 2 || cleaned.length > 100) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cleaned);
  };

  const rawType = obj["@type"];
  const typeLabel = Array.isArray(rawType)
    ? rawType.filter((t) => typeof t === "string").join("/")
    : typeof rawType === "string"
      ? rawType
      : "";

  const name =
    (typeof obj.name === "string" && obj.name.trim()) ||
    (typeof obj.headline === "string" && obj.headline.trim()) ||
    "";

  if (typeLabel && name && typeLabel !== "ListItem") {
    add(`${typeLabel}: ${name}`);
  } else if (name && depth > 0) {
    add(name);
  }

  for (const field of ["genre", "applicationCategory", "operatingSystem"]) {
    const v = obj[field];
    if (typeof v === "string" && v.trim()) add(`${field}: ${v.trim()}`);
    else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === "string" && item.trim()) add(`${field}: ${item.trim()}`);
      }
    }
  }

  for (const nestedKey of ["@graph", "about", "isPartOf", "publisher", "author", "mainEntity", "itemListElement", "item"]) {
    if (nestedKey in obj) {
      collectJsonLdEntities(obj[nestedKey], out, seen, depth + 1);
    }
  }
}

function extractStructuredEntities(doc: Document): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const scripts = safeQueryAll(doc, 'script[type="application/ld+json"]');
  for (const script of scripts.slice(0, 6)) {
    const raw = (script.textContent ?? "").trim();
    if (!raw || raw.length > 60_000) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      collectJsonLdEntities(parsed, out, seen, 0);
    } catch {
      // Ignore malformed JSON-LD blocks
    }
    if (out.length >= 12) break;
  }
  return out;
}

function extractAlternateLocales(doc: Document, baseUrl: string): AlternateLocaleLink[] {
  const out: AlternateLocaleLink[] = [];
  const seen = new Set<string>();

  const candidates = safeQueryAll(doc, 'link[rel~="alternate"][hreflang][href]');
  for (const el of candidates) {
    const hreflang = el.getAttribute("hreflang")?.trim() ?? "";
    const rawHref = el.getAttribute("href")?.trim() ?? "";
    const href = cleanLinkHref(rawHref, baseUrl);
    if (!hreflang || !href) continue;
    const key = `${hreflang.toLowerCase()}::${href}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ hreflang, href });
    if (out.length >= 12) return out;
  }

  // Fallback to explicit <a hreflang="..."> language switcher links if no <link> tags exist
  if (out.length === 0) {
    for (const el of safeQueryAll(doc, "a[hreflang][href]")) {
      const hreflang = el.getAttribute("hreflang")?.trim() ?? "";
      const rawHref = el.getAttribute("href")?.trim() ?? "";
      const href = cleanLinkHref(rawHref, baseUrl);
      if (!hreflang || !href) continue;
      const key = `${hreflang.toLowerCase()}::${href}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ hreflang, href });
      if (out.length >= 8) break;
    }
  }

  return out;
}

function extractKeyLinks(blocks: ExtractedTextBlock[], baseUrl: string, maxLinks = 15): PageLinkHint[] {
  const scored: Array<{ link: PageLinkHint; score: number }> = [];
  const seen = new Set<string>();
  const seenContainers = new Set<Element>();

  let currentPageNormalized = "";
  try {
    if (baseUrl) {
      const u = new URL(baseUrl);
      u.hash = "";
      currentPageNormalized = u.toString();
    }
  } catch {
    // ignore
  }

  for (const block of blocks) {
    if (
      block.role !== "paragraph" &&
      block.role !== "heading" &&
      block.role !== "list-item" &&
      block.role !== "table-cell" &&
      block.role !== "caption"
    ) {
      continue;
    }
    if (seenContainers.has(block.container)) continue;
    seenContainers.add(block.container);

    const anchors: Element[] = [];
    if (block.container.tagName === "A" && block.container.hasAttribute?.("href")) {
      anchors.push(block.container);
    }
    anchors.push(...safeQueryAll(block.container, "a[href]"));

    for (const anchor of anchors) {
      const text = (anchor.textContent ?? "").replace(/\s+/g, " ").trim();
      if (text.length < 2 || text.length > 72) continue;
      const lowerText = text.toLowerCase();
      if (GENERIC_LINK_TEXTS.has(lowerText)) continue;
      if (/^\d+$/.test(text)) continue;

      const rawHref = anchor.getAttribute("href") ?? "";
      const href = cleanLinkHref(rawHref, baseUrl);
      if (!href || href === currentPageNormalized) continue;

      const dedupeKey = `${lowerText}::${href}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      let score = block.role === "heading" ? 3 : 1;
      if (/^[A-Z]/.test(text) || /\b[A-Z][a-zA-Z'’-]{2,}\b/.test(text)) score += 2;
      if (/\/(?:expansion|patch|guide|wiki|spell|item|quest|npc|zone|news|docs|blog|tag|category)\b/i.test(href)) {
        score += 2;
      }
      scored.push({ link: { text, href }, score });
      if (scored.length >= 60) break;
    }
    if (scored.length >= 60) break;
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxLinks).map((item) => item.link);
}

const NAV_GENERIC_LABELS = new Set([
  ...GENERIC_LINK_TEXTS,
  "news",
  "guide",
  "guides",
  "database",
  "tools",
  "tool",
  "forums",
  "forum",
  "community",
  "shop",
  "store",
  "support",
  "premium",
  "account",
  "profile",
  "settings",
  "docs",
  "documentation",
  "blog",
  "careers",
  "pricing",
  "download",
  "downloads",
  "all",
  "featured",
  "latest",
  "overview",
  "feedback",
  "contribute",
  "discord",
  "twitter",
  "youtube",
  "reddit",
  "twitch",
  "facebook",
  "instagram",
  "patreon",
  "status",
  "changelog",
  "faq",
  "blue tracker",
  "search",
  "notifications",
  "subscribe"
]);

function extractNavLinks(doc: Document, baseUrl: string, maxLinks = 16): PageLinkHint[] {
  const scored: Array<{ link: PageLinkHint; score: number }> = [];
  const seen = new Set<string>();
  const seenTexts = new Set<string>();

  let baseHost = "";
  try {
    baseHost = baseUrl ? new URL(baseUrl).hostname.toLowerCase() : "";
  } catch {
    // ignore
  }

  const anchors = safeQueryAll(
    doc,
    'header a[href], nav a[href], [role="banner"] a[href], [role="tablist"] a[href], [role="navigation"] a[href]'
  );

  for (const anchor of anchors) {
    if (anchor.closest?.('nav[aria-label*="breadcrumb" i], .breadcrumb, .breadcrumbs')) continue;
    if (anchor.getAttribute?.("hidden") !== null) continue;
    if (isElementVisuallyHidden(anchor, { treatZeroOpacityAsHidden: false })) continue;

    const text = (anchor.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text.length < 2 || text.length > 32) continue;
    const lowerText = text.toLowerCase();
    if (NAV_GENERIC_LABELS.has(lowerText)) continue;
    if (/^\d+(?:\.\d+)*$/.test(text)) continue;

    const wordCount = text.split(/\s+/).length;
    if (wordCount > 3) continue;

    const looksLikeProperLabel =
      /^[A-Z]/.test(text) || /[\u30a0-\u30ff\u4e00-\u9fff\uac00-\ud7af]/.test(text);
    if (!looksLikeProperLabel) continue;

    const rawHref = anchor.getAttribute("href") ?? "";
    const href = cleanLinkHref(rawHref, baseUrl);
    if (!href) continue;

    const dedupeKey = `${lowerText}::${href}`;
    if (seen.has(dedupeKey) || seenTexts.has(lowerText)) continue;
    seen.add(dedupeKey);
    seenTexts.add(lowerText);

    let score = wordCount <= 2 ? 3 : 1;
    try {
      const parsed = new URL(href);
      const pathDepth = parsed.pathname.split("/").filter(Boolean).length;
      if (baseHost && parsed.hostname.toLowerCase() === baseHost) score += 2;
      if (pathDepth >= 1 && pathDepth <= 2) score += 2;
    } catch {
      // ignore
    }

    scored.push({ link: { text, href }, score });
    if (scored.length >= 40) break;
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxLinks).map((item) => item.link);
}

export function extractPageDigest(
  doc: Document,
  blocks: ExtractedTextBlock[]
): PageDigest {
  const getMeta = (selector: string): string =>
    doc.querySelector?.(selector)?.getAttribute("content")?.trim() ?? "";

  const headings: string[] = [];
  const sampleParts: string[] = [];
  let sampleChars = 0;

  for (const block of blocks) {
    if (block.role === "heading" && headings.length < 20) {
      headings.push(block.plainText.slice(0, 120));
    }
    if (
      sampleChars < 3500 &&
      (block.role === "paragraph" ||
        block.role === "heading" ||
        block.role === "list-item" ||
        block.plainText.length >= 40)
    ) {
      sampleParts.push(block.plainText);
      sampleChars += block.plainText.length + 1;
    }
  }

  // Fallback if page consists mostly of short blocks
  if (sampleChars < 600) {
    for (const block of blocks) {
      if (sampleChars >= 2500) break;
      sampleParts.push(block.plainText);
      sampleChars += block.plainText.length + 1;
    }
  }

  const url = doc.location?.href || "";
  const title = doc.title?.trim() || getMeta('meta[property="og:title"]');
  const breadcrumbs = extractBreadcrumbs(doc);
  const tags = extractTags(doc);
  const structuredEntities = extractStructuredEntities(doc);
  const alternateLocales = extractAlternateLocales(doc, url);
  const keyLinks = extractKeyLinks(blocks, url);
  const navLinks = extractNavLinks(doc, url);

  return {
    url,
    title,
    lang: doc.documentElement?.lang?.trim() || "",
    siteName: getMeta('meta[property="og:site_name"]'),
    description:
      getMeta('meta[name="description"]') || getMeta('meta[property="og:description"]'),
    headings,
    sampleText: sampleParts.join("\n").slice(0, 3600),
    candidateTerms: extractCandidateTerms(blocks, 30, title),
    ...(breadcrumbs.length > 0 ? { breadcrumbs } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(keyLinks.length > 0 ? { keyLinks } : {}),
    ...(navLinks.length > 0 ? { navLinks } : {}),
    ...(alternateLocales.length > 0 ? { alternateLocales } : {}),
    ...(structuredEntities.length > 0 ? { structuredEntities } : {})
  };
}
