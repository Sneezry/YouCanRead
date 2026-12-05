import type { PageDigest, TextBlockRole, TranslationUnit } from "../shared/types.js";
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
      serializedText: trimmed,
      plainText: trimmed,
      role: block.role,
      hasSlots: false,
      slotCount: 1
    });
  });
  return singles;
}

export function extractCandidateTerms(blocks: ExtractedTextBlock[], maxTerms = 30): string[] {
  const counts = new Map<string, number>();

  // Multi-word Title Case proper noun phrases (e.g. "Hollow Knight", "Blade of Miquella", "Elden Ring")
  const titleCasePhrase =
    /\b[A-Z][a-zA-Z0-9'’-]+(?:\s+(?:of|the|and|in|for|to|de|la|du)\s+[A-Z][a-zA-Z0-9'’-]+|\s+[A-Z][a-zA-Z0-9'’-]+){1,4}\b/g;
  // Mid-sentence capitalized words (proper nouns / game items / characters)
  const midSentenceCap = /(?<=[a-z,;:]\s+)[A-Z][a-zA-Z'’-]{2,}\b/g;
  // Japanese Katakana terms (often loanwords, character/skill/game names)
  const katakanaTerm = /[\u30a0-\u30ffー]{3,}/g;

  const stopWords = new Set([
    "The",
    "This",
    "That",
    "These",
    "Those",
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
    "Cookie"
  ]);

  const bump = (term: string, weight: number) => {
    const cleaned = term.trim();
    if (cleaned.length < 3 || cleaned.length > 48) return;
    if (stopWords.has(cleaned)) return;
    counts.set(cleaned, (counts.get(cleaned) ?? 0) + weight);
  };

  const allCapWords = new Map<string, number>();
  const singleCapWord = /\b[A-Z][a-zA-Z'’-]{2,}\b/g;

  for (const block of blocks) {
    const text = block.plainText;
    const headingBonus = block.role === "heading" ? 2 : 1;

    for (const match of text.matchAll(titleCasePhrase)) {
      bump(match[0], 2 * headingBonus);
    }
    for (const match of text.matchAll(midSentenceCap)) {
      bump(match[0], headingBonus);
    }
    for (const match of text.matchAll(katakanaTerm)) {
      bump(match[0], 2 * headingBonus);
    }
    for (const match of text.matchAll(singleCapWord)) {
      const w = match[0];
      if (!stopWords.has(w)) {
        allCapWords.set(w, (allCapWords.get(w) ?? 0) + 1);
      }
    }
  }

  // Promote single capitalized proper nouns that appear mid-sentence AND repeat elsewhere (e.g. sentence-start)
  for (const [word, totalCount] of allCapWords) {
    if (counts.has(word) && totalCount >= 2) {
      bump(word, totalCount - 1);
    }
  }

  return Array.from(counts.entries())
    .filter(([, score]) => score >= 2)
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, maxTerms)
    .map(([term]) => term);
}

export function extractPageDigest(
  doc: Document,
  blocks: ExtractedTextBlock[]
): PageDigest {
  const getMeta = (selector: string): string =>
    doc.querySelector(selector)?.getAttribute("content")?.trim() ?? "";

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

  return {
    url: doc.location?.href || "",
    title: doc.title?.trim() || getMeta('meta[property="og:title"]'),
    lang: doc.documentElement?.lang?.trim() || "",
    siteName: getMeta('meta[property="og:site_name"]'),
    description:
      getMeta('meta[name="description"]') || getMeta('meta[property="og:description"]'),
    headings,
    sampleText: sampleParts.join("\n").slice(0, 3600),
    candidateTerms: extractCandidateTerms(blocks)
  };
}
