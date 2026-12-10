import {
  compileTermMatcher,
  isCachedBlockStaleAtReadTime,
  isCachedBlockStaleForTerms,
  type CompiledTermMatcher
} from "../shared/termMatch.js";
import type {
  SerializedIdentityCacheEntry,
  TextBlockRole
} from "../shared/types.js";
import type { ExtractedPlaceholder, ExtractedTextBlock } from "./domExtractor.js";

const EPHEMERAL_ID_PREFIX =
  /^(?:radix|headlessui|mui|rc-|tippy|popper|floating|aria|react-aria|downshift|reach|el-id|ant-|v-|ng-|cdk-|mat-|chakra-|mantine-|nextui-|popover|tooltip|dropdown|menu-id|panel-id|tab-id|dialog-id|uid|guid)[-_:\d«]/i;

const REACT_USE_ID_PATTERN = /^:[a-z0-9_-]+:$/i;
const UUID_PATTERN =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const TRAILING_RANDOM_PATTERN = /(?:[-_:][a-f0-9]{6,}|[-_:]\d{4,}|:r[a-z0-9]+:?|«r[a-z0-9]+»)$/i;

const TRANSIENT_CLASS_EXACT = new Set([
  "open",
  "opened",
  "close",
  "closed",
  "show",
  "shown",
  "showing",
  "hide",
  "hidden",
  "visible",
  "invisible",
  "active",
  "inactive",
  "hover",
  "hovered",
  "focus",
  "focused",
  "focus-visible",
  "selected",
  "unselected",
  "checked",
  "unchecked",
  "expanded",
  "collapsed",
  "entering",
  "entered",
  "exiting",
  "exited",
  "leaving",
  "left",
  "animating",
  "highlighted",
  "pressed",
  "disabled",
  "enabled",
  "loading",
  "loaded",
  "mounted",
  "unmounted",
  "fade",
  "in",
  "out",
  "block",
  "inline",
  "inline-block",
  "flex",
  "inline-flex",
  "grid",
  "none"
]);

const TRANSIENT_CLASS_PREFIX =
  /^(?:is-|has-|js-|css-|sc-|jsx-|svelte-|v-|ng-|cdk-|emotion-|animate-|transition-|duration-|delay-|ease-|opacity-|translate-|scale-|rotate-|top-|left-|right-|bottom-|inset-|z-|w-|h-|min-w-|max-w-|min-h-|max-h-|p-|px-|py-|pt-|pr-|pb-|pl-|m-|mx-|my-|mt-|mr-|mb-|ml-|gap-|space-|text-|bg-|border-|rounded-|shadow-|ring-|outline-|cursor-|pointer-events-|select-|overflow-|sr-only)/i;

const STABLE_SEMANTIC_ATTRS = [
  "data-testid",
  "data-test-id",
  "data-cy",
  "data-qa",
  "data-slot",
  "data-action",
  "data-command",
  "data-menu-item",
  "data-item",
  "data-key",
  "data-value",
  "data-name",
  "data-target",
  "name",
  "type"
] as const;

const LANDMARK_TAGS = new Set([
  "NAV",
  "HEADER",
  "FOOTER",
  "ASIDE",
  "MAIN",
  "ARTICLE",
  "SECTION",
  "DIALOG",
  "MENU",
  "DETAILS",
  "SUMMARY",
  "FORM",
  "FIELDSET",
  "TABLE",
  "THEAD",
  "TBODY",
  "TFOOT",
  "TR",
  "UL",
  "OL",
  "DL",
  "FIGURE",
  "SELECT",
  "OPTGROUP"
]);

const SEMANTIC_ARIA_ROLES = new Set([
  "menu",
  "menubar",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "listbox",
  "option",
  "dialog",
  "alertdialog",
  "tooltip",
  "tablist",
  "tab",
  "tabpanel",
  "toolbar",
  "tree",
  "treeitem",
  "grid",
  "navigation",
  "banner",
  "main",
  "complementary",
  "contentinfo",
  "region",
  "group",
  "radiogroup",
  "search",
  "status",
  "alert"
]);

const EXPLICIT_GROUP_TAGS = new Set(["MENU", "NAV", "FIELDSET", "DIALOG"]);
const EXPLICIT_GROUP_ROLES = new Set([
  "menu",
  "menubar",
  "listbox",
  "tablist",
  "toolbar",
  "radiogroup",
  "tree",
  "group",
  "dialog",
  "alertdialog",
  "tooltip"
]);

const GROUP_BOUNDARY_TAGS = new Set([
  "BODY",
  "HTML",
  "MAIN",
  "ARTICLE",
  "TABLE",
  "TBODY",
  "THEAD",
  "TFOOT",
  "TR"
]);

const REUSABLE_UI_LANDMARK_SELECTOR =
  "nav, header, footer, menu, [role='menu'], [role='menubar'], [role='navigation'], [role='tooltip'], [role='listbox'], [role='tablist'], [role='toolbar']";

const MAX_IN_MEMORY_SOURCE_CHARS = 4000;
const MAX_PERSIST_ROUTE_SOURCE_CHARS = 2400;
const MAX_PERSIST_ROUTE_TRANSLATED_CHARS = 3600;
const MAX_PERSIST_UI_SOURCE_CHARS = 240;
const MAX_PERSIST_UI_TRANSLATED_CHARS = 480;
const MAX_CANDIDATES_PER_BUCKET = 6;
const MAX_SIBLING_TOKENS = 16;
const MAX_SIBLING_TOKEN_LEN = 60;
const MAX_ANCESTOR_STEPS = 6;
const MAX_ANCESTOR_HOPS = 16;

export interface BlockIdentity {
  /** Tier 1: content + element + semantic ancestors + sibling group hash */
  exactId: string;
  /** Tier 2: content + element + semantic ancestors (tolerant of sibling edits) */
  structuralId: string;
  /** Tier 3: content + role + slot shape (tolerant of reparenting / responsive moves) */
  contentId: string;
  /** Normalized serializedText used for exact collision-free verification */
  normalizedSource: string;
  plainText: string;
  role: TextBlockRole;
  hasSlots: boolean;
  slotCount: number;
  ariaRole: string;
  /** Normalized sibling source texts in the nearest menu/widget container (excluding self) */
  siblingTokens: string[];
  /** Whether this block represents reusable site-chrome/menu/tooltip/placeholder UI */
  isReusableUi: boolean;
}

export interface IdentityCacheScope {
  routeScopeKey: string;
  originUiScopeKey: string;
}

export type IdentityMatchTier = "exact" | "structural" | "content";

export interface IdentityLookupResult {
  translated: string;
  tier: IdentityMatchTier;
  fromOriginUi: boolean;
  fromFallback?: boolean;
}

export interface IdentityCacheStats {
  exactHits: number;
  structuralHits: number;
  contentHits: number;
  misses: number;
}

interface InternalCacheEntry {
  exactId: string;
  structuralId: string;
  contentId: string;
  source: string;
  translated: string;
  role: TextBlockRole;
  hasSlots: boolean;
  slotCount: number;
  ariaRole: string;
  siblingTokens: string[];
  updatedAt: number;
}

/**
 * Fast, synchronous, deterministic 64-bit hex fingerprint (dual 32-bit FNV-1a / Murmur mix).
 */
export function fingerprint64(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch;
    h2 = Math.imul(h2, 0x85ebca6b);
    h2 ^= h2 >>> 13;
  }
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h2 ^= h2 >>> 16;
  h2 = Math.imul(h2, 0xc2b2ae35);
  h2 ^= h2 >>> 16;

  const hex1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const hex2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `${hex1}${hex2}`;
}

function safeGetAttribute(el: Element, name: string): string | null {
  if (
    typeof Element !== "undefined" &&
    el instanceof Element &&
    typeof Element.prototype.getAttribute === "function"
  ) {
    return Element.prototype.getAttribute.call(el, name);
  }
  return typeof el.getAttribute === "function" ? el.getAttribute(name) : null;
}

function safeGetElementId(el: Element): string {
  const attr = safeGetAttribute(el, "id");
  if (typeof attr === "string") return attr;
  return typeof el.id === "string" ? el.id : "";
}

function safeGetTagName(el: Element): string {
  if (typeof el.tagName === "string") return el.tagName;
  if (typeof Element !== "undefined" && el instanceof Element) {
    const getter = Object.getOwnPropertyDescriptor(Element.prototype, "tagName")?.get;
    if (getter) {
      return String(getter.call(el));
    }
  }
  return "";
}

export function isStableIdentifier(raw: string | null | undefined): boolean {
  if (typeof raw !== "string" || !raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (/^\d+$/.test(trimmed)) return false;
  if (REACT_USE_ID_PATTERN.test(trimmed)) return false;
  if (EPHEMERAL_ID_PREFIX.test(trimmed)) return false;
  if (UUID_PATTERN.test(trimmed)) return false;
  if (TRAILING_RANDOM_PATTERN.test(trimmed)) return false;
  if (trimmed.includes(":r") || trimmed.includes(":R") || trimmed.includes("«r")) return false;
  return true;
}

export function extractSemanticClasses(el: Element): string[] {
  const attrClass = safeGetAttribute(el, "class");
  const rawClass =
    typeof attrClass === "string"
      ? attrClass
      : typeof el.className === "string"
        ? el.className
        : "";
  if (!rawClass.trim()) return [];

  const tokens: string[] = [];
  for (const part of rawClass.split(/\s+/)) {
    if (!part || part.length < 3 || part.length > 48) continue;
    // Skip Tailwind variants / arbitrary values / CSS-in-JS symbols
    if (part.includes(":") || part.includes("[") || part.includes("]") || part.includes("/")) {
      continue;
    }
    // Normalize CSS module hash suffixes like Menu_item__3xK9z -> Menu_item
    // or Vite/Webpack [name]_[local]_[hash] like nav_list_x9f8a1b2 -> nav_list
    let stripped = part.replace(/__[A-Za-z0-9_-]{5,}$/, "");
    stripped = stripped.replace(/_(?=[A-Za-z0-9]{5,}$)(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9]+$/, "");
    const lower = stripped.toLowerCase();
    if (!stripped || stripped.length < 3) continue;
    if (TRANSIENT_CLASS_EXACT.has(lower)) continue;
    if (TRANSIENT_CLASS_PREFIX.test(lower)) continue;
    if (/^[0-9_-]+$/.test(stripped)) continue;
    if (!tokens.includes(stripped)) {
      tokens.push(stripped);
    }
  }

  tokens.sort();
  return tokens.slice(0, 2);
}

export function normalizeHrefPath(rawHref: string | null | undefined, baseUrl?: string): string {
  if (typeof rawHref !== "string" || !rawHref) return "";
  const trimmed = rawHref.trim();
  if (
    !trimmed ||
    trimmed === "#" ||
    trimmed.startsWith("#") ||
    /^javascript:/i.test(trimmed) ||
    /^mailto:/i.test(trimmed) ||
    /^tel:/i.test(trimmed)
  ) {
    return "";
  }
  try {
    const parsed = new URL(trimmed, baseUrl || "https://local.invalid");
    const segments = parsed.pathname
      .replace(/\/+$/, "")
      .split("/")
      .map((seg) => {
        if (!seg) return "";
        if (/^\d+$/.test(seg) || UUID_PATTERN.test(seg) || /^[a-f0-9]{16,}$/i.test(seg)) {
          return ":id";
        }
        return seg;
      });
    const normalized = segments.join("/") || "/";
    return normalized.slice(0, 80);
  } catch {
    return "";
  }
}

export function normalizeSourceText(serializedText: string, hasSlots: boolean): string {
  if (!hasSlots) {
    return serializedText.replace(/\s+/g, " ").trim();
  }
  return serializedText.replace(/\s+/g, " ").trim();
}

/**
 * Normalize sibling context labels by collapsing digits to `#`, so a live badge counter
 * like "Inbox (3)" -> "Inbox (4)" doesn't invalidate the sibling fingerprint of "Settings".
 */
export function normalizeSiblingToken(text: string): string {
  return text
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SIBLING_TOKEN_LEN);
}

export function isAmbiguousShortIdentity(
  plainText: string,
  hasSlots: boolean
): boolean {
  if (hasSlots) return false;
  const trimmed = plainText.trim();
  if (trimmed.length >= 20) return false;

  const hasCjk = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(trimmed);
  if (hasCjk) {
    return trimmed.length <= 6;
  }

  const words = trimmed.split(/\s+/).filter(Boolean);
  return words.length <= 2;
}

function getElementOriginalText(
  el: Element,
  getOriginalText?: (node: Text) => string | undefined,
  maxChars = 120
): string {
  const parts: string[] = [];
  let length = 0;

  const walk = (node: Node): void => {
    if (length >= maxChars) return;
    if (node.nodeType === 3) {
      const textNode = node as Text;
      const val = getOriginalText?.(textNode) ?? textNode.nodeValue ?? "";
      if (val) {
        parts.push(val);
        length += val.length;
      }
      return;
    }
    if (node.nodeType === 1) {
      const childEl = node as Element;
      const tag = safeGetTagName(childEl);
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "SVG" || tag === "NOSCRIPT") return;
      if (safeGetAttribute(childEl, "data-youcanread-ui") === "true") return;
      for (let c = childEl.firstChild; c; c = c.nextSibling) {
        walk(c);
        if (length >= maxChars) return;
      }
    }
  };

  walk(el);
  return parts.join("").replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function resolveAriaLabelledByToken(
  el: Element,
  getOriginalText?: (node: Text) => string | undefined
): string {
  const raw = safeGetAttribute(el, "aria-labelledby")?.trim();
  if (!raw) return "";
  const doc = el.ownerDocument;
  if (!doc || typeof doc.getElementById !== "function") return "";
  const ids = raw.split(/\s+/).slice(0, 2);
  const resolved: string[] = [];
  for (const id of ids) {
    if (!id) continue;
    if (isStableIdentifier(id)) {
      resolved.push(`#${id}`);
      continue;
    }
    // Ephemeral ID (e.g. radix-:r1:): resolve referenced trigger's original text or aria-label
    const target = doc.getElementById(id);
    if (!target) continue;
    const origText = getElementOriginalText(target, getOriginalText, 48);
    if (origText) {
      resolved.push(normalizeSiblingToken(origText));
      continue;
    }
    const ariaLabel = safeGetAttribute(target, "aria-label")?.trim();
    if (ariaLabel) {
      resolved.push(normalizeSiblingToken(ariaLabel.slice(0, 48)));
    }
  }
  return resolved.length > 0 ? `by=${resolved.join("+")}` : "";
}

function computeInlineSlotProfile(block: ExtractedTextBlock): string {
  if (!block.hasSlots) return "plain";
  const slotTags: string[] = [];
  for (const node of block.nodes) {
    const chain: string[] = [];
    let cur: Element | null = node.parentElement;
    let depth = 0;
    while (cur && cur !== block.container && depth < 4) {
      chain.push(safeGetTagName(cur).toLowerCase());
      cur = cur.parentElement;
      depth++;
    }
    slotTags.push(chain.length > 0 ? chain.reverse().join(">") : "#");
  }
  return slotTags.join("|");
}

function computeElementSignature(
  el: Element,
  role: TextBlockRole,
  plainText: string,
  slotProfile: string,
  baseUrl?: string
): { signature: string; ariaRole: string } {
  const tag = safeGetTagName(el).toLowerCase();
  const ariaRole = safeGetAttribute(el, "role")?.trim().toLowerCase() ?? "";
  const parts: string[] = [`t=${tag}`, `r=${role}`, `sp=${slotProfile}`];

  if (ariaRole) {
    parts.push(`ar=${ariaRole}`);
  }

  let hasStrongAttr = false;
  const elementId = safeGetElementId(el);
  if (isStableIdentifier(elementId)) {
    parts.push(`id=${elementId.trim()}`);
    hasStrongAttr = true;
  }

  for (const attrName of STABLE_SEMANTIC_ATTRS) {
    const val = safeGetAttribute(el, attrName)?.trim();
    if (!val || val.length > 64) continue;
    if (attrName !== "type" && !isStableIdentifier(val)) continue;
    parts.push(`${attrName}=${val}`);
    if (attrName.startsWith("data-")) {
      hasStrongAttr = true;
    }
  }

  const ariaLabel = safeGetAttribute(el, "aria-label")?.trim();
  if (ariaLabel && ariaLabel.toLowerCase() !== plainText.trim().toLowerCase()) {
    parts.push(`al=${normalizeSiblingToken(ariaLabel.slice(0, 60))}`);
    hasStrongAttr = true;
  }

  const linkEl = tag === "a" ? el : typeof el.closest === "function" ? el.closest("a[href]") : null;
  if (linkEl && (linkEl === el || plainText.length <= 120)) {
    const href = normalizeHrefPath(safeGetAttribute(linkEl, "href"), baseUrl);
    if (href) {
      parts.push(`href=${href}`);
    }
  }

  if (!hasStrongAttr) {
    const classes = extractSemanticClasses(el);
    if (classes.length > 0) {
      parts.push(`c=${classes.join(".")}`);
    }
  }

  return { signature: parts.join(";"), ariaRole };
}

function describeAncestorNode(
  el: Element,
  isImmediateParent: boolean,
  getOriginalText?: (node: Text) => string | undefined
): string | null {
  const tag = safeGetTagName(el);
  const lowerTag = tag.toLowerCase();
  const ariaRole = safeGetAttribute(el, "role")?.trim().toLowerCase() ?? "";
  const elementId = safeGetElementId(el);
  const stableId = isStableIdentifier(elementId) ? elementId.trim() : "";

  const testId =
    safeGetAttribute(el, "data-testid")?.trim() ||
    safeGetAttribute(el, "data-test-id")?.trim() ||
    safeGetAttribute(el, "data-slot")?.trim() ||
    safeGetAttribute(el, "data-menu")?.trim() ||
    safeGetAttribute(el, "data-popover")?.trim() ||
    safeGetAttribute(el, "data-dropdown")?.trim() ||
    "";
  const stableTestId = isStableIdentifier(testId) ? testId : "";
  const ariaLabel = safeGetAttribute(el, "aria-label")?.trim() ?? "";
  const labelledBy = resolveAriaLabelledByToken(el, getOriginalText);
  const isCustomEl = lowerTag.includes("-");
  const isLandmark = LANDMARK_TAGS.has(tag) || SEMANTIC_ARIA_ROLES.has(ariaRole);

  const semanticClasses = !stableId && !stableTestId ? extractSemanticClasses(el) : [];

  const meaningful =
    isLandmark ||
    Boolean(stableId) ||
    Boolean(stableTestId) ||
    Boolean(ariaLabel) ||
    Boolean(labelledBy) ||
    isCustomEl ||
    (isImmediateParent && semanticClasses.length > 0);

  if (!meaningful) return null;

  const parts: string[] = [lowerTag];
  if (ariaRole) parts.push(`role=${ariaRole}`);
  if (stableId) parts.push(`#${stableId}`);
  if (stableTestId) parts.push(`dt=${stableTestId}`);
  if (ariaLabel) parts.push(`al=${normalizeSiblingToken(ariaLabel.slice(0, 48))}`);
  if (labelledBy) parts.push(labelledBy);
  if (semanticClasses.length > 0 && !stableId && !stableTestId) {
    parts.push(`.${semanticClasses.join(".")}`);
  }
  return parts.join("|");
}

function computeAncestorSignature(
  el: Element,
  getOriginalText?: (node: Text) => string | undefined
): string {
  const segments: string[] = [];
  let current: Node | null = el.parentNode;
  let hops = 0;
  let isImmediate = true;

  while (current && hops < MAX_ANCESTOR_HOPS && segments.length < MAX_ANCESTOR_STEPS) {
    if (current.nodeType === 11 && "host" in current && (current as ShadowRoot).host) {
      const host = (current as ShadowRoot).host;
      const hostDesc =
        describeAncestorNode(host, false, getOriginalText) ?? safeGetTagName(host).toLowerCase();
      segments.push(`shadow(${hostDesc})`);
      current = host.parentNode;
      isImmediate = false;
      hops++;
      continue;
    }

    if (current.nodeType !== 1) break;
    const curEl = current as Element;
    const curTag = safeGetTagName(curEl);
    if (curTag === "BODY" || curTag === "HTML") break;

    const desc = describeAncestorNode(curEl, isImmediate, getOriginalText);
    if (desc) {
      segments.push(desc);
    }

    isImmediate = false;
    current = curEl.parentNode;
    hops++;
  }

  return segments.join("<");
}

function findGroupContainer(container: Element, role: TextBlockRole, plainTextLen: number): Element | null {
  // Long paragraphs and table cells don't need menu sibling disambiguation
  if (role === "paragraph" || role === "table-cell" || plainTextLen > 80) {
    return null;
  }

  let cur: Element | null = container.parentElement;
  let hops = 0;
  let fallbackList: Element | null = null;

  while (cur && hops < 4) {
    const tag = safeGetTagName(cur);
    if (GROUP_BOUNDARY_TAGS.has(tag)) break;

    const ariaRole = safeGetAttribute(cur, "role")?.trim().toLowerCase() ?? "";
    if (EXPLICIT_GROUP_TAGS.has(tag) || EXPLICIT_GROUP_ROLES.has(ariaRole)) {
      return cur;
    }
    if ((tag === "UL" || tag === "OL" || tag === "DL") && !fallbackList) {
      fallbackList = cur;
    }

    cur = cur.parentElement;
    hops++;
  }

  if (fallbackList) return fallbackList;

  // For UI buttons/links in an action bar without explicit role/ul, use direct parent if bounded
  const parent = container.parentElement;
  if (
    role === "ui" &&
    parent &&
    !GROUP_BOUNDARY_TAGS.has(safeGetTagName(parent)) &&
    typeof parent.children?.length === "number" &&
    parent.children.length >= 2 &&
    parent.children.length <= 16
  ) {
    return parent;
  }

  return null;
}

function collectDomFallbackSiblingTokens(
  groupContainer: Element,
  selfContainer: Element,
  selfToken: string,
  getOriginalText?: (node: Text) => string | undefined
): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  let inspected = 0;

  for (let child = groupContainer.firstElementChild; child && inspected < 20; child = child.nextElementSibling) {
    inspected++;
    if (child === selfContainer || (typeof child.contains === "function" && child.contains(selfContainer))) {
      continue;
    }
    if (safeGetAttribute(child, "data-youcanread-ui") === "true") continue;
    const raw = getElementOriginalText(child, getOriginalText, MAX_SIBLING_TOKEN_LEN + 20);
    if (!raw || raw.length > 80) continue;
    const norm = normalizeSiblingToken(raw);
    if (!norm || norm === selfToken || seen.has(norm)) continue;
    seen.add(norm);
    tokens.push(norm);
    if (tokens.length >= MAX_SIBLING_TOKENS) break;
  }

  tokens.sort();
  return tokens;
}

function isElementInReusableUiLandmark(el: Element, role: TextBlockRole): boolean {
  if (role === "ui" || role === "placeholder") return true;
  try {
    return typeof el.closest === "function" && Boolean(el.closest(REUSABLE_UI_LANDMARK_SELECTOR));
  } catch {
    return false;
  }
}

export interface ComputeIdentityOptions {
  baseUrl?: string;
  getOriginalText?: (node: Text) => string | undefined;
}

/**
 * Computes deterministic 3-tier identities for an array of extracted blocks in O(N),
 * sharing sibling group indexing across all blocks in the same extraction pass.
 */
export function computeBlockIdentities(
  blocks: ExtractedTextBlock[],
  options: ComputeIdentityOptions = {}
): Map<ExtractedTextBlock, BlockIdentity> {
  const result = new Map<ExtractedTextBlock, BlockIdentity>();
  if (blocks.length === 0) return result;

  const blockGroups = new Map<ExtractedTextBlock, Element | null>();
  const groupMembers = new Map<Element, Array<{ block: ExtractedTextBlock; token: string }>>();

  for (const block of blocks) {
    const groupEl = findGroupContainer(block.container, block.role, block.plainText.length);
    blockGroups.set(block, groupEl);
    if (groupEl && block.plainText.length <= 80) {
      const token = normalizeSiblingToken(block.plainText);
      if (token) {
        let list = groupMembers.get(groupEl);
        if (!list) {
          list = [];
          groupMembers.set(groupEl, list);
        }
        list.push({ block, token });
      }
    }
  }

  for (const block of blocks) {
    const normalizedSource = normalizeSourceText(block.serializedText, block.hasSlots);
    const slotProfile = computeInlineSlotProfile(block);
    const { signature: elementSig, ariaRole } = computeElementSignature(
      block.container,
      block.role,
      block.plainText,
      slotProfile,
      options.baseUrl
    );
    const ancestorSig = computeAncestorSignature(block.container, options.getOriginalText);

    const groupEl = blockGroups.get(block) ?? null;
    const selfToken = normalizeSiblingToken(block.plainText);
    let siblingTokens: string[] = [];

    if (groupEl) {
      const members = groupMembers.get(groupEl) ?? [];
      const seen = new Set<string>();
      for (const m of members) {
        if (m.block === block) continue;
        if (!m.token || m.token === selfToken || seen.has(m.token)) continue;
        seen.add(m.token);
        siblingTokens.push(m.token);
        if (siblingTokens.length >= MAX_SIBLING_TOKENS) break;
      }
      // Partial DOM update inside an already-translated menu: merge DOM fallback siblings
      // so newly mounted/untranslated items share the exact same sibling set as the initial pass.
      if (
        siblingTokens.length < MAX_SIBLING_TOKENS &&
        typeof groupEl.children?.length === "number" &&
        groupEl.children.length > members.length
      ) {
        const domTokens = collectDomFallbackSiblingTokens(
          groupEl,
          block.container,
          selfToken,
          options.getOriginalText
        );
        for (const t of domTokens) {
          if (seen.has(t)) continue;
          seen.add(t);
          siblingTokens.push(t);
          if (siblingTokens.length >= MAX_SIBLING_TOKENS) break;
        }
      }
      siblingTokens.sort();
    }

    const contentKey = `c1|${block.role}|${block.hasSlots ? 1 : 0}|${block.slotCount}|${normalizedSource}`;
    const contentId = fingerprint64(contentKey);
    const structuralId = fingerprint64(`${contentId}|${elementSig}|${ancestorSig}`);
    const groupKey = siblingTokens.length > 0 ? siblingTokens.join("\u001f") : "";
    const exactId = fingerprint64(`${structuralId}|${groupKey}`);

    const isReusableUi =
      normalizedSource.length <= MAX_PERSIST_UI_SOURCE_CHARS &&
      isElementInReusableUiLandmark(block.container, block.role);

    result.set(block, {
      exactId,
      structuralId,
      contentId,
      normalizedSource,
      plainText: block.plainText,
      role: block.role,
      hasSlots: block.hasSlots,
      slotCount: block.slotCount,
      ariaRole,
      siblingTokens,
      isReusableUi
    });
  }

  return result;
}

export function computePlaceholderIdentity(
  ph: ExtractedPlaceholder,
  options: ComputeIdentityOptions = {}
): BlockIdentity {
  const normalizedSource = normalizeSourceText(ph.originalText, false);
  const { signature: elementSig, ariaRole } = computeElementSignature(
    ph.element,
    "placeholder",
    ph.originalText,
    "plain",
    options.baseUrl
  );
  const ancestorSig = computeAncestorSignature(ph.element, options.getOriginalText);

  const contentId = fingerprint64(`c1|placeholder|0|1|${normalizedSource}`);
  const structuralId = fingerprint64(`${contentId}|${elementSig}|${ancestorSig}`);
  const exactId = fingerprint64(`${structuralId}|`);

  return {
    exactId,
    structuralId,
    contentId,
    normalizedSource,
    plainText: normalizedSource,
    role: "placeholder",
    hasSlots: false,
    slotCount: 1,
    ariaRole,
    siblingTokens: [],
    isReusableUi: normalizedSource.length <= MAX_PERSIST_UI_SOURCE_CHARS
  };
}

export function computeDocumentTitleIdentity(title: string): BlockIdentity {
  const normalizedSource = normalizeSourceText(title, false);
  const contentId = fingerprint64(`c1|title|0|1|${normalizedSource}`);
  const structuralId = fingerprint64(`${contentId}|t=title;r=title`);
  const exactId = fingerprint64(`${structuralId}|`);

  return {
    exactId,
    structuralId,
    contentId,
    normalizedSource,
    plainText: normalizedSource,
    role: "title",
    hasSlots: false,
    slotCount: 1,
    ariaRole: "",
    siblingTokens: [],
    isReusableUi: false
  };
}

/**
 * Key for deduplicating cache-miss blocks within a single translation pass before sending to LLM.
 * Keeps ambiguous short labels from different sibling groups separate while deduplicating identical
 * repeated controls/cards cleanly.
 */
export function computeBatchDedupeKey(identity: BlockIdentity): string {
  const ambiguous = isAmbiguousShortIdentity(identity.plainText, identity.hasSlots);
  if (ambiguous) {
    return identity.siblingTokens.length > 0
      ? `ex:${identity.exactId}`
      : `st:${identity.structuralId}`;
  }
  if (identity.hasSlots || identity.normalizedSource.length > 80) {
    return `ex:${identity.exactId}`;
  }
  if (identity.siblingTokens.length === 0) {
    return `ct:${identity.contentId}`;
  }
  return `st:${identity.structuralId}`;
}

function jaccardOverlap(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  let intersection = 0;
  for (const item of b) {
    if (setA.has(item)) intersection++;
  }
  if (intersection === 0) return 0;
  const union = setA.size + b.length - intersection;
  return union > 0 ? intersection / union : 0;
}

class ScopedIdentityBucket {
  private readonly exactMap = new Map<string, InternalCacheEntry>();
  private readonly structuralMap = new Map<string, InternalCacheEntry[]>();
  private readonly contentMap = new Map<string, InternalCacheEntry[]>();

  constructor(private readonly maxEntries: number) {}

  get size(): number {
    return this.exactMap.size;
  }

  set(entry: InternalCacheEntry, onlyIfNewer = false): void {
    const existing = this.exactMap.get(entry.exactId);
    if (existing) {
      if (onlyIfNewer && existing.updatedAt >= entry.updatedAt) {
        return;
      }
      this.exactMap.delete(entry.exactId);
      existing.translated = entry.translated;
      existing.updatedAt = entry.updatedAt;
      existing.siblingTokens = entry.siblingTokens;
      existing.ariaRole = entry.ariaRole;
      this.exactMap.set(entry.exactId, existing);
      return;
    }

    this.exactMap.set(entry.exactId, entry);
    this.addToMultiIndex(this.structuralMap, entry.structuralId, entry);
    this.addToMultiIndex(this.contentMap, entry.contentId, entry);

    while (this.exactMap.size > this.maxEntries) {
      const oldestKey = this.exactMap.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.exactMap.get(oldestKey);
      this.exactMap.delete(oldestKey);
      if (oldest) {
        this.removeFromMultiIndex(this.structuralMap, oldest.structuralId, oldest.exactId);
        this.removeFromMultiIndex(this.contentMap, oldest.contentId, oldest.exactId);
      }
    }
  }

  pruneMatchingTerms(matchers: CompiledTermMatcher[]): number {
    if (matchers.length === 0 || this.exactMap.size === 0) return 0;
    let removed = 0;
    for (const [exactId, entry] of Array.from(this.exactMap.entries())) {
      if (isCachedBlockStaleForTerms(entry.source, entry.translated, matchers)) {
        this.exactMap.delete(exactId);
        this.removeFromMultiIndex(this.structuralMap, entry.structuralId, exactId);
        this.removeFromMultiIndex(this.contentMap, entry.contentId, exactId);
        removed += 1;
      }
    }
    return removed;
  }

  pruneStaleForRead(matchers: CompiledTermMatcher[]): number {
    if (matchers.length === 0 || this.exactMap.size === 0) return 0;
    let removed = 0;
    for (const [exactId, entry] of Array.from(this.exactMap.entries())) {
      if (isCachedBlockStaleAtReadTime(entry.source, entry.translated, matchers, entry.updatedAt)) {
        this.exactMap.delete(exactId);
        this.removeFromMultiIndex(this.structuralMap, entry.structuralId, exactId);
        this.removeFromMultiIndex(this.contentMap, entry.contentId, exactId);
        removed += 1;
      }
    }
    return removed;
  }

  private addToMultiIndex(
    map: Map<string, InternalCacheEntry[]>,
    key: string,
    entry: InternalCacheEntry
  ): void {
    let list = map.get(key);
    if (!list) {
      list = [entry];
      map.set(key, list);
      return;
    }
    const existingIdx = list.findIndex((item) => item.exactId === entry.exactId);
    if (existingIdx >= 0) {
      list[existingIdx] = entry;
      return;
    }
    list.push(entry);
    if (list.length > MAX_CANDIDATES_PER_BUCKET) {
      list.shift();
    }
  }

  private removeFromMultiIndex(
    map: Map<string, InternalCacheEntry[]>,
    key: string,
    exactId: string
  ): void {
    const list = map.get(key);
    if (!list) return;
    const filtered = list.filter((item) => item.exactId !== exactId);
    if (filtered.length === 0) {
      map.delete(key);
    } else {
      map.set(key, filtered);
    }
  }

  private touch(entry: InternalCacheEntry): void {
    if (this.exactMap.has(entry.exactId)) {
      this.exactMap.delete(entry.exactId);
      this.exactMap.set(entry.exactId, entry);
    }
  }

  private matchesExactSourceShape(entry: InternalCacheEntry, identity: BlockIdentity): boolean {
    return (
      entry.source === identity.normalizedSource &&
      entry.hasSlots === identity.hasSlots &&
      entry.slotCount === identity.slotCount
    );
  }

  lookupExact(identity: BlockIdentity): InternalCacheEntry | null {
    const entry = this.exactMap.get(identity.exactId);
    if (!entry || !this.matchesExactSourceShape(entry, identity)) return null;
    this.touch(entry);
    return entry;
  }

  lookupStructural(identity: BlockIdentity): InternalCacheEntry | null {
    const rawList = this.structuralMap.get(identity.structuralId);
    if (!rawList || rawList.length === 0) return null;

    const candidates = rawList.filter((e) => this.matchesExactSourceShape(e, identity));
    if (candidates.length === 0) return null;

    const ambiguous = isAmbiguousShortIdentity(identity.plainText, identity.hasSlots);
    const uniqueTranslations = new Set(candidates.map((c) => c.translated));

    if (uniqueTranslations.size === 1) {
      const candidate = candidates[candidates.length - 1]!;
      // Protect short polysemous menu labels (e.g. "Open") across completely disjoint sibling groups
      if (ambiguous && identity.siblingTokens.length > 0) {
        const hasAnySiblingInfo = candidates.some((c) => c.siblingTokens.length > 0);
        if (hasAnySiblingInfo) {
          const bestOverlap = Math.max(
            ...candidates.map((c) =>
              c.siblingTokens.length > 0 ? jaccardOverlap(identity.siblingTokens, c.siblingTokens) : 0
            )
          );
          if (bestOverlap < 0.25) {
            return null;
          }
        }
      }
      this.touch(candidate);
      return candidate;
    }

    // Multiple conflicting translations under the same structural path: disambiguate via sibling overlap
    if (identity.siblingTokens.length === 0) {
      return null;
    }

    const scored = candidates
      .map((c) => ({
        entry: c,
        score: jaccardOverlap(identity.siblingTokens, c.siblingTokens)
      }))
      .sort((a, b) => b.score - a.score);

    const best = scored[0]!;
    const bestDifferentTranslation = scored.find(
      (s) => s.entry.translated !== best.entry.translated
    );
    const secondScore = bestDifferentTranslation?.score ?? 0;

    if (best.score >= 0.4 && best.score - secondScore >= 0.2) {
      this.touch(best.entry);
      return best.entry;
    }

    return null;
  }

  lookupContent(identity: BlockIdentity): InternalCacheEntry | null {
    const rawList = this.contentMap.get(identity.contentId);
    if (!rawList || rawList.length === 0) return null;

    const candidates = rawList.filter(
      (e) => this.matchesExactSourceShape(e, identity) && e.role === identity.role
    );
    if (candidates.length === 0) return null;

    const ambiguous = isAmbiguousShortIdentity(identity.plainText, identity.hasSlots);
    const uniqueTranslations = new Set(candidates.map((c) => c.translated));

    // Even when multiple translations exist for the same contentId, a strong sibling-group match
    // cleanly identifies a reparented menu/component (e.g. desktop nav moved to mobile drawer).
    if (uniqueTranslations.size > 1) {
      if (identity.siblingTokens.length === 0) return null;
      const scored = candidates
        .map((c) => ({
          entry: c,
          score: jaccardOverlap(identity.siblingTokens, c.siblingTokens)
        }))
        .sort((a, b) => b.score - a.score);
      const best = scored[0]!;
      const second = scored.find((s) => s.entry.translated !== best.entry.translated);
      if (best.score >= 0.5 && best.score - (second?.score ?? 0) >= 0.25) {
        this.touch(best.entry);
        return best.entry;
      }
      return null;
    }

    const candidate = candidates[candidates.length - 1]!;

    // Long phrases, multi-word sentences, or rich multi-slot blocks are safe to reuse across reparenting
    if (!ambiguous) {
      this.touch(candidate);
      return candidate;
    }

    // Short ambiguous text at Tier 3: enforce strict sibling & ARIA compatibility guards
    const hasSiblingCandidates = candidates.some((c) => c.siblingTokens.length > 0);
    if (identity.siblingTokens.length > 0 && hasSiblingCandidates) {
      const bestOverlap = Math.max(
        ...candidates.map((c) =>
          c.siblingTokens.length > 0 ? jaccardOverlap(identity.siblingTokens, c.siblingTokens) : 0
        )
      );
      if (bestOverlap >= 0.4) {
        this.touch(candidate);
        return candidate;
      }
      return null;
    }

    if (
      identity.ariaRole &&
      candidate.ariaRole &&
      identity.ariaRole !== candidate.ariaRole
    ) {
      return null;
    }

    this.touch(candidate);
    return candidate;
  }
}

export class TranslationIdentityCache {
  private readonly routeBuckets = new Map<string, ScopedIdentityBucket>();
  private readonly originUiBuckets = new Map<string, ScopedIdentityBucket>();
  private readonly fallbackRouteBuckets = new Map<string, ScopedIdentityBucket>();
  private readonly fallbackOriginUiBuckets = new Map<string, ScopedIdentityBucket>();
  private readonly pendingRouteWrites = new Map<string, Map<string, SerializedIdentityCacheEntry>>();
  private readonly pendingOriginUiWrites = new Map<string, Map<string, SerializedIdentityCacheEntry>>();

  private readonly stats: IdentityCacheStats = {
    exactHits: 0,
    structuralHits: 0,
    contentHits: 0,
    misses: 0
  };

  constructor(
    private readonly maxEntriesPerRoute = 2000,
    private readonly maxEntriesPerOriginUi = 500,
    private readonly maxRouteBuckets = 12
  ) {}

  get size(): number {
    let total = 0;
    for (const bucket of this.routeBuckets.values()) total += bucket.size;
    for (const bucket of this.originUiBuckets.values()) total += bucket.size;
    for (const bucket of this.fallbackRouteBuckets.values()) total += bucket.size;
    for (const bucket of this.fallbackOriginUiBuckets.values()) total += bucket.size;
    return total;
  }

  getStats(): IdentityCacheStats {
    return { ...this.stats };
  }

  private getOrCreateRouteBucket(key: string): ScopedIdentityBucket {
    let bucket = this.routeBuckets.get(key);
    if (bucket) {
      this.routeBuckets.delete(key);
      this.routeBuckets.set(key, bucket);
      return bucket;
    }
    bucket = new ScopedIdentityBucket(this.maxEntriesPerRoute);
    this.routeBuckets.set(key, bucket);
    while (this.routeBuckets.size > this.maxRouteBuckets) {
      const oldest = this.routeBuckets.keys().next().value;
      if (oldest) this.routeBuckets.delete(oldest);
    }
    return bucket;
  }

  private getOrCreateOriginUiBucket(key: string): ScopedIdentityBucket {
    let bucket = this.originUiBuckets.get(key);
    if (!bucket) {
      bucket = new ScopedIdentityBucket(this.maxEntriesPerOriginUi);
      this.originUiBuckets.set(key, bucket);
    }
    return bucket;
  }

  private getOrCreateFallbackRouteBucket(key: string): ScopedIdentityBucket {
    let bucket = this.fallbackRouteBuckets.get(key);
    if (bucket) {
      this.fallbackRouteBuckets.delete(key);
      this.fallbackRouteBuckets.set(key, bucket);
      return bucket;
    }
    bucket = new ScopedIdentityBucket(this.maxEntriesPerRoute);
    this.fallbackRouteBuckets.set(key, bucket);
    while (this.fallbackRouteBuckets.size > this.maxRouteBuckets) {
      const oldest = this.fallbackRouteBuckets.keys().next().value;
      if (oldest) this.fallbackRouteBuckets.delete(oldest);
    }
    return bucket;
  }

  private getOrCreateFallbackOriginUiBucket(key: string): ScopedIdentityBucket {
    let bucket = this.fallbackOriginUiBuckets.get(key);
    if (!bucket) {
      bucket = new ScopedIdentityBucket(this.maxEntriesPerOriginUi);
      this.fallbackOriginUiBuckets.set(key, bucket);
    }
    return bucket;
  }

  hydrate(
    scope: IdentityCacheScope,
    data: {
      routeEntries?: SerializedIdentityCacheEntry[];
      originUiEntries?: SerializedIdentityCacheEntry[];
      fallbackRouteEntries?: SerializedIdentityCacheEntry[];
      fallbackOriginUiEntries?: SerializedIdentityCacheEntry[];
    }
  ): void {
    if (data.routeEntries && data.routeEntries.length > 0) {
      const bucket = this.getOrCreateRouteBucket(scope.routeScopeKey);
      for (const raw of data.routeEntries) {
        if (!raw?.exactId || !raw.source || !raw.translated) continue;
        bucket.set(this.toInternalEntry(raw), true);
      }
    }

    if (data.originUiEntries && data.originUiEntries.length > 0) {
      const bucket = this.getOrCreateOriginUiBucket(scope.originUiScopeKey);
      for (const raw of data.originUiEntries) {
        if (!raw?.exactId || !raw.source || !raw.translated) continue;
        bucket.set(this.toInternalEntry(raw), true);
      }
    }

    // Replace fallback buckets on every hydration so toggling styleCacheBehavior from
    // "reuse" -> "update" immediately clears stale cross-style fallback entries.
    if (data.fallbackRouteEntries && data.fallbackRouteEntries.length > 0) {
      const fresh = new ScopedIdentityBucket(this.maxEntriesPerRoute);
      for (const raw of data.fallbackRouteEntries) {
        if (!raw?.exactId || !raw.source || !raw.translated) continue;
        fresh.set(this.toInternalEntry(raw));
      }
      this.fallbackRouteBuckets.delete(scope.routeScopeKey);
      this.fallbackRouteBuckets.set(scope.routeScopeKey, fresh);
      while (this.fallbackRouteBuckets.size > this.maxRouteBuckets) {
        const oldest = this.fallbackRouteBuckets.keys().next().value;
        if (oldest) this.fallbackRouteBuckets.delete(oldest);
      }
    } else {
      this.fallbackRouteBuckets.delete(scope.routeScopeKey);
    }

    if (data.fallbackOriginUiEntries && data.fallbackOriginUiEntries.length > 0) {
      const fresh = new ScopedIdentityBucket(this.maxEntriesPerOriginUi);
      for (const raw of data.fallbackOriginUiEntries) {
        if (!raw?.exactId || !raw.source || !raw.translated) continue;
        fresh.set(this.toInternalEntry(raw));
      }
      this.fallbackOriginUiBuckets.set(scope.originUiScopeKey, fresh);
    } else {
      this.fallbackOriginUiBuckets.delete(scope.originUiScopeKey);
    }
  }

  private toInternalEntry(raw: SerializedIdentityCacheEntry): InternalCacheEntry {
    return {
      exactId: raw.exactId,
      structuralId: raw.structuralId,
      contentId: raw.contentId,
      source: raw.source,
      translated: raw.translated,
      role: raw.role,
      hasSlots: Boolean(raw.hasSlots),
      slotCount: raw.slotCount || 1,
      ariaRole: raw.ariaRole ?? "",
      siblingTokens: Array.isArray(raw.siblingTokens) ? raw.siblingTokens : [],
      updatedAt: raw.updatedAt || Date.now()
    };
  }

  /**
   * Caches a cross-style fallback hit in memory only, without enqueuing any
   * persistent write so the current style's cache remains unpolluted.
   */
  setFallback(scope: IdentityCacheScope, identity: BlockIdentity, translated: string): void {
    if (!translated || !translated.trim()) return;
    if (identity.normalizedSource.length > MAX_IN_MEMORY_SOURCE_CHARS) return;

    const internal: InternalCacheEntry = {
      exactId: identity.exactId,
      structuralId: identity.structuralId,
      contentId: identity.contentId,
      source: identity.normalizedSource,
      translated,
      role: identity.role,
      hasSlots: identity.hasSlots,
      slotCount: identity.slotCount,
      ariaRole: identity.ariaRole,
      siblingTokens: identity.siblingTokens,
      updatedAt: Date.now()
    };

    this.getOrCreateFallbackRouteBucket(scope.routeScopeKey).set(internal);
    if (
      identity.isReusableUi &&
      identity.normalizedSource.length <= MAX_PERSIST_UI_SOURCE_CHARS &&
      translated.length <= MAX_PERSIST_UI_TRANSLATED_CHARS
    ) {
      this.getOrCreateFallbackOriginUiBucket(scope.originUiScopeKey).set(internal);
    }
  }

  set(scope: IdentityCacheScope, identity: BlockIdentity, translated: string): void {
    if (!translated || !translated.trim()) return;
    if (identity.normalizedSource.length > MAX_IN_MEMORY_SOURCE_CHARS) return;

    const now = Date.now();
    const internal: InternalCacheEntry = {
      exactId: identity.exactId,
      structuralId: identity.structuralId,
      contentId: identity.contentId,
      source: identity.normalizedSource,
      translated,
      role: identity.role,
      hasSlots: identity.hasSlots,
      slotCount: identity.slotCount,
      ariaRole: identity.ariaRole,
      siblingTokens: identity.siblingTokens,
      updatedAt: now
    };

    this.getOrCreateRouteBucket(scope.routeScopeKey).set(internal);

    if (
      identity.normalizedSource.length <= MAX_PERSIST_ROUTE_SOURCE_CHARS &&
      translated.length <= MAX_PERSIST_ROUTE_TRANSLATED_CHARS
    ) {
      let pending = this.pendingRouteWrites.get(scope.routeScopeKey);
      if (!pending) {
        pending = new Map();
        this.pendingRouteWrites.set(scope.routeScopeKey, pending);
      }
      pending.set(identity.exactId, this.toSerializedEntry(internal));
    }

    if (
      identity.isReusableUi &&
      identity.normalizedSource.length <= MAX_PERSIST_UI_SOURCE_CHARS &&
      translated.length <= MAX_PERSIST_UI_TRANSLATED_CHARS
    ) {
      this.getOrCreateOriginUiBucket(scope.originUiScopeKey).set(internal);
      let pendingUi = this.pendingOriginUiWrites.get(scope.originUiScopeKey);
      if (!pendingUi) {
        pendingUi = new Map();
        this.pendingOriginUiWrites.set(scope.originUiScopeKey, pendingUi);
      }
      pendingUi.set(identity.exactId, this.toSerializedEntry(internal));
    }
  }

  private toSerializedEntry(entry: InternalCacheEntry): SerializedIdentityCacheEntry {
    const out: SerializedIdentityCacheEntry = {
      exactId: entry.exactId,
      structuralId: entry.structuralId,
      contentId: entry.contentId,
      source: entry.source,
      translated: entry.translated,
      role: entry.role,
      hasSlots: entry.hasSlots,
      slotCount: entry.slotCount,
      updatedAt: entry.updatedAt
    };
    if (entry.siblingTokens.length > 0) {
      out.siblingTokens = entry.siblingTokens;
    }
    if (entry.ariaRole) {
      out.ariaRole = entry.ariaRole;
    }
    return out;
  }

  private lookupInBucketPair(
    routeBucket: ScopedIdentityBucket | undefined,
    originUiBucket: ScopedIdentityBucket | undefined,
    identity: BlockIdentity,
    fromFallback: boolean
  ): IdentityLookupResult | null {
    // Tier 1: Exact identity (content + structure + sibling context)
    if (routeBucket) {
      const hit = routeBucket.lookupExact(identity);
      if (hit) {
        this.stats.exactHits++;
        return { translated: hit.translated, tier: "exact", fromOriginUi: false, fromFallback };
      }
    }
    if (originUiBucket) {
      const hit = originUiBucket.lookupExact(identity);
      if (hit) {
        this.stats.exactHits++;
        return { translated: hit.translated, tier: "exact", fromOriginUi: true, fromFallback };
      }
    }

    // Tier 2: Structural anchor (tolerant of sibling additions/edits, with sibling disambiguation)
    if (routeBucket) {
      const hit = routeBucket.lookupStructural(identity);
      if (hit) {
        this.stats.structuralHits++;
        return { translated: hit.translated, tier: "structural", fromOriginUi: false, fromFallback };
      }
    }
    if (originUiBucket) {
      const hit = originUiBucket.lookupStructural(identity);
      if (hit) {
        this.stats.structuralHits++;
        return { translated: hit.translated, tier: "structural", fromOriginUi: true, fromFallback };
      }
    }

    // Tier 3: Content + role + slot shape (tolerant of reparenting / virtualization / responsive moves)
    if (routeBucket) {
      const hit = routeBucket.lookupContent(identity);
      if (hit) {
        this.stats.contentHits++;
        return { translated: hit.translated, tier: "content", fromOriginUi: false, fromFallback };
      }
    }
    if (originUiBucket) {
      const hit = originUiBucket.lookupContent(identity);
      if (hit) {
        this.stats.contentHits++;
        return { translated: hit.translated, tier: "content", fromOriginUi: true, fromFallback };
      }
    }

    return null;
  }

  lookup(scope: IdentityCacheScope, identity: BlockIdentity): IdentityLookupResult | null {
    const primaryHit = this.lookupInBucketPair(
      this.routeBuckets.get(scope.routeScopeKey),
      identity.isReusableUi ? this.originUiBuckets.get(scope.originUiScopeKey) : undefined,
      identity,
      false
    );
    if (primaryHit) return primaryHit;

    const fallbackHit = this.lookupInBucketPair(
      this.fallbackRouteBuckets.get(scope.routeScopeKey),
      identity.isReusableUi ? this.fallbackOriginUiBuckets.get(scope.originUiScopeKey) : undefined,
      identity,
      true
    );
    if (fallbackHit) return fallbackHit;

    this.stats.misses++;
    return null;
  }

  drainPendingWrites(scope: IdentityCacheScope): {
    routeEntries: SerializedIdentityCacheEntry[];
    originUiEntries: SerializedIdentityCacheEntry[];
  } {
    const routeMap = this.pendingRouteWrites.get(scope.routeScopeKey);
    const routeEntries = routeMap ? Array.from(routeMap.values()) : [];
    if (routeMap) this.pendingRouteWrites.delete(scope.routeScopeKey);

    const originUiMap = this.pendingOriginUiWrites.get(scope.originUiScopeKey);
    const originUiEntries = originUiMap ? Array.from(originUiMap.values()) : [];
    if (originUiMap) this.pendingOriginUiWrites.delete(scope.originUiScopeKey);

    return { routeEntries, originUiEntries };
  }

  pruneMatchingTerms(
    terms: string[],
    expectedTargetsByTerm?: Record<string, string | string[]>
  ): number {
    const normalizedExpected = new Map<string, string | string[]>();
    if (expectedTargetsByTerm) {
      for (const [rawKey, rawVal] of Object.entries(expectedTargetsByTerm)) {
        const key = rawKey.trim().toLowerCase();
        if (!key || !rawVal) continue;
        if (Array.isArray(rawVal)) {
          const vals = rawVal.map((v) => v?.trim()).filter((v): v is string => Boolean(v));
          if (vals.length > 0) normalizedExpected.set(key, vals);
        } else {
          const val = rawVal.trim();
          if (val) normalizedExpected.set(key, val);
        }
      }
    }
    const matchers: CompiledTermMatcher[] = [];
    const seen = new Set<string>();
    for (const rawTerm of terms) {
      const cleaned = rawTerm.trim();
      if (!cleaned) continue;
      const lower = cleaned.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      const compiled = compileTermMatcher(cleaned, {
        expectedTarget: normalizedExpected.get(lower)
      });
      if (compiled) matchers.push(compiled);
    }
    if (matchers.length === 0) return 0;

    let removed = 0;
    const bucketMaps = [
      this.routeBuckets,
      this.originUiBuckets,
      this.fallbackRouteBuckets,
      this.fallbackOriginUiBuckets
    ];
    for (const map of bucketMaps) {
      for (const bucket of map.values()) {
        removed += bucket.pruneMatchingTerms(matchers);
      }
    }

    const pendingMaps = [this.pendingRouteWrites, this.pendingOriginUiWrites];
    for (const map of pendingMaps) {
      for (const [scopeKey, entries] of map.entries()) {
        for (const [exactId, entry] of Array.from(entries.entries())) {
          if (isCachedBlockStaleForTerms(entry.source, entry.translated, matchers)) {
            entries.delete(exactId);
            removed += 1;
          }
        }
        if (entries.size === 0) {
          map.delete(scopeKey);
        }
      }
    }
    return removed;
  }

  pruneStaleForRead(matchers: CompiledTermMatcher[]): number {
    if (matchers.length === 0) return 0;
    let removed = 0;
    const bucketMaps = [
      this.routeBuckets,
      this.originUiBuckets,
      this.fallbackRouteBuckets,
      this.fallbackOriginUiBuckets
    ];
    for (const map of bucketMaps) {
      for (const bucket of map.values()) {
        removed += bucket.pruneStaleForRead(matchers);
      }
    }

    const pendingMaps = [this.pendingRouteWrites, this.pendingOriginUiWrites];
    for (const map of pendingMaps) {
      for (const [scopeKey, entries] of map.entries()) {
        for (const [exactId, entry] of Array.from(entries.entries())) {
          if (
            isCachedBlockStaleAtReadTime(entry.source, entry.translated, matchers, entry.updatedAt)
          ) {
            entries.delete(exactId);
            removed += 1;
          }
        }
        if (entries.size === 0) {
          map.delete(scopeKey);
        }
      }
    }
    return removed;
  }

  clear(): void {
    this.routeBuckets.clear();
    this.originUiBuckets.clear();
    this.fallbackRouteBuckets.clear();
    this.fallbackOriginUiBuckets.clear();
    this.pendingRouteWrites.clear();
    this.pendingOriginUiWrites.clear();
  }
}
