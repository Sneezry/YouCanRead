export interface RectBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface VisibilityCheckOptions {
  /**
   * When true (overlay rendering), treat any `opacity: 0` element as hidden.
   * When false (DOM extraction), keep plain `opacity: 0` elements (such as pure-CSS
   * `:hover { opacity: 1 }` controls) unless paired with `pointer-events: none` or
   * `aria-hidden="true"`.
   */
  treatZeroOpacityAsHidden?: boolean;
}

const MAX_COMPOSED_HOPS = 40;

export function toRectBox(rect: {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}): RectBox {
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height
  };
}

export function clipRect(rect: RectBox, clip: RectBox): RectBox | null {
  const left = Math.max(rect.left, clip.left);
  const top = Math.max(rect.top, clip.top);
  const right = Math.min(rect.right, clip.right);
  const bottom = Math.min(rect.bottom, clip.bottom);
  const width = right - left;
  const height = bottom - top;
  if (width < 1 || height < 1) return null;
  return { left, top, right, bottom, width, height };
}

export function safeComputedStyle(el: Element): CSSStyleDeclaration | null {
  try {
    const view = el.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
    return view?.getComputedStyle?.(el) ?? null;
  } catch {
    return null;
  }
}

export function parseCssPx(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "auto" || trimmed === "none") return null;
  if (trimmed === "0") return 0;
  const match = /^(-?\d+(?:\.\d+)?)px$/i.exec(trimmed);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Returns true if `node` is a direct light-DOM child of an element hosting an open
 * ShadowRoot without being assigned to any `<slot>`. Per Shadow DOM v1, such nodes
 * are excluded from the composed/flat tree and never painted by the browser.
 */
export function isUnslottedInShadowHost(node: Node): boolean {
  const parentEl = (node as Node & { parentElement?: Element | null }).parentElement ?? null;
  if (!parentEl) return false;
  const hostShadow = (parentEl as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot ?? null;
  if (!hostShadow) return false;
  const slot = (node as Element | Text).assignedSlot ?? null;
  return slot === null;
}

/**
 * Returns the visual parent in the composed (flat) DOM tree, crossing `<slot>`
 * assignments and ShadowRoot host boundaries.
 */
export function getComposedParent(node: Node): Element | null {
  const slot = (node as Element | Text).assignedSlot ?? null;
  if (slot) return slot;

  const parentEl = (node as Node & { parentElement?: Element | null }).parentElement ?? null;
  if (parentEl) {
    // Direct light-DOM child of an open shadow host with no assignedSlot is unrendered
    if ((parentEl as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot) {
      return null;
    }
    return parentEl;
  }

  const parentNode = node.parentNode;
  if (parentNode && parentNode.nodeType === 11 && "host" in parentNode) {
    return (parentNode as ShadowRoot).host;
  }
  return null;
}

function isBrowserLayoutActive(el: Element): boolean {
  try {
    const docEl = el.ownerDocument?.documentElement;
    if (!docEl || typeof docEl.getBoundingClientRect !== "function") return false;
    const r = docEl.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  } catch {
    return false;
  }
}

/**
 * Detects legacy `clip: rect(top, right, bottom, left)` values that collapse visible area
 * to <= 1px (classic `.sr-only` / `.visually-hidden` pattern).
 */
export function isZeroAreaClip(clipValue: string | null | undefined): boolean {
  if (!clipValue || clipValue === "auto" || clipValue === "none") return false;
  const match = /^rect\(\s*([^)]+)\s*\)$/i.exec(clipValue.trim());
  if (!match) return false;
  const parts = match[1]!.split(/[,\s]+/).filter(Boolean);
  if (parts.length !== 4) return false;
  const top = parseCssPx(parts[0]);
  const right = parseCssPx(parts[1]);
  const bottom = parseCssPx(parts[2]);
  const left = parseCssPx(parts[3]);
  if (right !== null && left !== null && right - left <= 1) return true;
  if (bottom !== null && top !== null && bottom - top <= 1) return true;
  return false;
}

function parseLengthOrPercent(token: string, refSize: number | null): number | null {
  const trimmed = token.trim();
  if (trimmed === "0") return 0;
  const px = parseCssPx(trimmed);
  if (px !== null) return px;
  const pct = /^(-?\d+(?:\.\d+)?)%$/.exec(trimmed);
  if (pct && refSize !== null) {
    return (Number(pct[1]) / 100) * refSize;
  }
  return null;
}

function parsePercentOnly(token: string): number | null {
  const trimmed = token.trim();
  if (trimmed === "0") return 0;
  const pct = /^(-?\d+(?:\.\d+)?)%$/.exec(trimmed);
  return pct ? Number(pct[1]) : null;
}

/**
 * Detects modern CSS `clip-path` values that hide content completely
 * (e.g., `inset(50%)`, `inset(100%)`, `circle(0px)`, `ellipse(0px 0px)`, collapsed `polygon`).
 */
export function isZeroAreaClipPath(
  clipPathValue: string | null | undefined,
  box?: { width: number; height: number } | null
): boolean {
  if (!clipPathValue) return false;
  const raw = clipPathValue.trim();
  if (!raw || raw === "none") return false;

  const insetMatch = /^inset\(\s*([^)]+)\s*\)/i.exec(raw);
  if (insetMatch) {
    // Strip optional `round ...` border-radius suffix
    const argsPart = insetMatch[1]!.split(/\bround\b/i)[0]!.trim();
    const tokens = argsPart.split(/\s+/).filter(Boolean);
    if (tokens.length >= 1 && tokens.length <= 4) {
      const topTok = tokens[0]!;
      const rightTok = tokens[1] ?? topTok;
      const bottomTok = tokens[2] ?? topTok;
      const leftTok = tokens[3] ?? rightTok;

      // Percentage-only fast path (works even without layout geometry: e.g. `inset(50%)`)
      const tPct = parsePercentOnly(topTok);
      const bPct = parsePercentOnly(bottomTok);
      const lPct = parsePercentOnly(leftTok);
      const rPct = parsePercentOnly(rightTok);
      if (tPct !== null && bPct !== null && tPct + bPct >= 99.5) return true;
      if (lPct !== null && rPct !== null && lPct + rPct >= 99.5) return true;

      if (box && box.width > 0 && box.height > 0) {
        const tPx = parseLengthOrPercent(topTok, box.height);
        const bPx = parseLengthOrPercent(bottomTok, box.height);
        const lPx = parseLengthOrPercent(leftTok, box.width);
        const rPx = parseLengthOrPercent(rightTok, box.width);
        if (tPx !== null && bPx !== null && tPx + bPx >= box.height - 1) return true;
        if (lPx !== null && rPx !== null && lPx + rPx >= box.width - 1) return true;
      }
    }
    return false;
  }

  const circleMatch = /^circle\(\s*([^\s)]+)/i.exec(raw);
  if (circleMatch) {
    const rTok = circleMatch[1]!;
    const rPx = parseCssPx(rTok);
    const rPct = parsePercentOnly(rTok);
    if ((rPx !== null && rPx <= 0.5) || (rPct !== null && rPct <= 0.05)) return true;
    return false;
  }

  const ellipseMatch = /^ellipse\(\s*([^\s)]+)\s+([^\s)]+)/i.exec(raw);
  if (ellipseMatch) {
    for (const tok of [ellipseMatch[1]!, ellipseMatch[2]!]) {
      const px = parseCssPx(tok);
      const pct = parsePercentOnly(tok);
      if ((px !== null && px <= 0.5) || (pct !== null && pct <= 0.05)) return true;
    }
    return false;
  }

  const polyMatch = /^polygon\(\s*([^)]+)\s*\)/i.exec(raw);
  if (polyMatch) {
    const pts = polyMatch[1]!
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p && !/^(?:nonzero|evenodd)$/i.test(p));
    if (pts.length > 0 && pts.length < 3) return true;
    if (pts.length >= 3) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let allNumeric = true;
      for (const pt of pts) {
        const coords = pt.split(/\s+/);
        if (coords.length < 2) {
          allNumeric = false;
          break;
        }
        const x = parseLengthOrPercent(coords[0]!, box?.width ?? 100);
        const y = parseLengthOrPercent(coords[1]!, box?.height ?? 100);
        if (x === null || y === null) {
          allNumeric = false;
          break;
        }
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      if (allNumeric && (maxX - minX <= 1 || maxY - minY <= 1)) return true;
    }
  }

  const xywhMatch = /^xywh\(\s*([^)]+)\s*\)/i.exec(raw);
  if (xywhMatch) {
    const argsPart = xywhMatch[1]!.split(/\bround\b/i)[0]!.trim();
    const tokens = argsPart.split(/\s+/).filter(Boolean);
    if (tokens.length >= 4) {
      const wPx = parseLengthOrPercent(tokens[2]!, box?.width ?? 100);
      const hPx = parseLengthOrPercent(tokens[3]!, box?.height ?? 100);
      if ((wPx !== null && wPx <= 1) || (hPx !== null && hPx <= 1)) return true;
    }
  }

  return false;
}

/**
 * Computes the viewport-coordinate clip box for a non-zero `clip: rect(t, r, b, l)`
 * on a positioned element.
 */
export function parseClipRectBox(clipValue: string, elRect: RectBox): RectBox | null {
  const match = /^rect\(\s*([^)]+)\s*\)$/i.exec(clipValue.trim());
  if (!match) return null;
  const parts = match[1]!.split(/[,\s]+/).filter(Boolean);
  if (parts.length !== 4) return null;
  const topOff = parseCssPx(parts[0]);
  const rightOff = parseCssPx(parts[1]);
  const bottomOff = parseCssPx(parts[2]);
  const leftOff = parseCssPx(parts[3]);
  const left = leftOff !== null ? elRect.left + leftOff : elRect.left;
  const top = topOff !== null ? elRect.top + topOff : elRect.top;
  const right = rightOff !== null ? elRect.left + rightOff : elRect.right;
  const bottom = bottomOff !== null ? elRect.top + bottomOff : elRect.bottom;
  return {
    left,
    top,
    right,
    bottom,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top)
  };
}

/**
 * Computes the viewport-coordinate clip box for `clip-path: inset(...)`.
 */
export function parseInsetClipPathBox(clipPathValue: string, elRect: RectBox): RectBox | null {
  const match = /^inset\(\s*([^)]+)\s*\)/i.exec(clipPathValue.trim());
  if (!match) return null;
  const argsPart = match[1]!.split(/\bround\b/i)[0]!.trim();
  const tokens = argsPart.split(/\s+/).filter(Boolean);
  if (tokens.length < 1 || tokens.length > 4) return null;
  const topTok = tokens[0]!;
  const rightTok = tokens[1] ?? topTok;
  const bottomTok = tokens[2] ?? topTok;
  const leftTok = tokens[3] ?? rightTok;
  const t = parseLengthOrPercent(topTok, elRect.height);
  const r = parseLengthOrPercent(rightTok, elRect.width);
  const b = parseLengthOrPercent(bottomTok, elRect.height);
  const l = parseLengthOrPercent(leftTok, elRect.width);
  if (t === null || r === null || b === null || l === null) return null;
  const left = elRect.left + l;
  const top = elRect.top + t;
  const right = elRect.right - r;
  const bottom = elRect.bottom - b;
  return {
    left,
    top,
    right,
    bottom,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top)
  };
}

function isClosedDetailsNonSummary(el: Element): boolean {
  const parent = el.parentElement;
  if (!parent || parent.tagName?.toUpperCase() !== "DETAILS") return false;
  if (parent.hasAttribute?.("open")) return false;
  return el.tagName?.toUpperCase() !== "SUMMARY";
}

function isClippingOverflow(val: string | undefined): boolean {
  return val === "hidden" || val === "clip";
}

function isOverlayClippingOverflow(val: string | undefined): boolean {
  return val === "hidden" || val === "clip" || val === "scroll" || val === "auto";
}

function isPaintContained(contain: string | undefined): boolean {
  return Boolean(contain && /\b(?:paint|strict|content)\b/.test(contain));
}

function createsFixedContainingBlock(style: CSSStyleDeclaration): boolean {
  if (style.transform && style.transform !== "none") return true;
  if (style.filter && style.filter !== "none") return true;
  if (style.perspective && style.perspective !== "none") return true;
  const backdrop = (style as unknown as { backdropFilter?: string }).backdropFilter;
  if (backdrop && backdrop !== "none") return true;
  if (style.contain && /\b(?:paint|layout|strict|content)\b/.test(style.contain)) return true;
  return false;
}

function isZeroScaleTransform(transform: string | undefined): boolean {
  if (!transform || transform === "none") return false;
  const trimmed = transform.trim();
  const m2d = /^matrix\(\s*([^)]+)\s*\)$/i.exec(trimmed);
  if (m2d) {
    const nums = m2d[1]!.split(/[,\s]+/).filter(Boolean).map(Number);
    if (nums.length === 6 && nums.every(Number.isFinite)) {
      const det = nums[0]! * nums[3]! - nums[1]! * nums[2]!;
      return Math.abs(det) < 1e-6;
    }
  }
  const scaleMatch = /^scale(?:X|Y|3d)?\(\s*([^)]+)\s*\)$/i.exec(trimmed);
  if (scaleMatch) {
    const nums = scaleMatch[1]!.split(/[,\s]+/).filter(Boolean).map(Number);
    if (nums.length > 0 && nums.every(Number.isFinite) && nums.some((n) => Math.abs(n) < 1e-6)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks only `el`'s own box/attributes/styles (non-recursive).
 */
function isElementOwnBoxHidden(
  el: Element,
  options: VisibilityCheckOptions = {}
): boolean {
  if (el.hasAttribute?.("hidden")) return true;
  if (isClosedDetailsNonSummary(el)) return true;
  if (isUnslottedInShadowHost(el)) return true;

  const style = safeComputedStyle(el);
  if (style) {
    const display = style.display;
    if (display === "none") return true;
    if (style.visibility === "hidden" || style.visibility === "collapse") return true;

    const contentVisibility = (style as unknown as { contentVisibility?: string })
      .contentVisibility;
    if (contentVisibility === "hidden") return true;

    const opacity = style.opacity !== "" && style.opacity !== undefined ? Number(style.opacity) : 1;
    if (Number.isFinite(opacity) && opacity <= 0) {
      const zIndexNum = style.zIndex !== "" && style.zIndex !== undefined ? Number(style.zIndex) : NaN;
      if (
        options.treatZeroOpacityAsHidden ||
        style.pointerEvents === "none" ||
        el.getAttribute?.("aria-hidden") === "true" ||
        (Number.isFinite(zIndexNum) && zIndexNum < 0)
      ) {
        return true;
      }
    }

    if (isZeroScaleTransform(style.transform)) {
      return true;
    }

    const pos = style.position;
    const isPositioned = pos === "absolute" || pos === "fixed";

    if (isPositioned && isZeroAreaClip(style.clip)) {
      return true;
    }

    // Off-screen positioning (legacy `.sr-only` technique: `left: -9999px`)
    if (isPositioned) {
      const leftPx = parseCssPx(style.left);
      const rightPx = parseCssPx(style.right);
      const topPx = parseCssPx(style.top);
      if (
        (leftPx !== null && leftPx <= -5000) ||
        (rightPx !== null && rightPx <= -5000) ||
        (topPx !== null && topPx <= -5000)
      ) {
        return true;
      }
    }

    let rect: RectBox | null = null;
    const readRect = (): RectBox | null => {
      if (rect !== null) return rect;
      if (typeof el.getBoundingClientRect !== "function") return null;
      try {
        rect = toRectBox(el.getBoundingClientRect());
        return rect;
      } catch {
        return null;
      }
    };

    // Fixed element positioned wholly above the top edge or left of the left edge
    // (e.g. off-screen skip-links or closed left drawers that scrolling cannot reveal)
    if (pos === "fixed") {
      const fixedRect = readRect();
      if (
        fixedRect &&
        fixedRect.width > 0 &&
        fixedRect.height > 0 &&
        (fixedRect.bottom <= 0 || fixedRect.right <= 0)
      ) {
        return true;
      }
    }

    if (style.clipPath && style.clipPath !== "none") {
      if (isZeroAreaClipPath(style.clipPath, readRect())) {
        return true;
      }
    }

    const clipsX = isClippingOverflow(style.overflowX);
    const clipsY = isClippingOverflow(style.overflowY);
    const clipsPaint = isPaintContained(style.contain);

    // Off-screen Phark text-indent hiding (e.g. `text-indent: -9999px; overflow: hidden`)
    const textIndentPx = parseCssPx(style.textIndent);
    if (
      textIndentPx !== null &&
      Math.abs(textIndentPx) >= 1000 &&
      (clipsX || style.whiteSpace === "nowrap")
    ) {
      return true;
    }

    // Overflow/paint clipping only applies to non-inline, non-contents boxes, and clips at
    // the padding box (so `height: 0; padding-bottom: 56.25%` aspect-ratio boxes stay visible).
    if (display !== "inline" && display !== "contents" && (clipsX || clipsY || clipsPaint)) {
      const measured = readRect();
      const hasRealLayout =
        measured !== null &&
        (measured.width > 0 || measured.height > 0 || isBrowserLayoutActive(el));

      if (hasRealLayout && measured) {
        if ((clipsX || clipsPaint) && (clipsY || clipsPaint) && measured.width <= 2 && measured.height <= 2) {
          return true;
        }
        if ((clipsX || clipsPaint) && measured.width <= 1) {
          return true;
        }
        if ((clipsY || clipsPaint) && measured.height <= 1) {
          return true;
        }
      } else {
        const wPx = parseCssPx(style.width);
        const hPx = parseCssPx(style.height);
        const maxWPx = parseCssPx(style.maxWidth);
        const maxHPx = parseCssPx(style.maxHeight);
        const padX =
          (parseCssPx(style.paddingLeft) ?? 0) + (parseCssPx(style.paddingRight) ?? 0);
        const padY =
          (parseCssPx(style.paddingTop) ?? 0) + (parseCssPx(style.paddingBottom) ?? 0);
        const isBorderBox = style.boxSizing === "border-box";
        const effectiveW = wPx !== null ? (isBorderBox ? wPx : wPx + padX) : null;
        const effectiveH = hPx !== null ? (isBorderBox ? hPx : hPx + padY) : null;
        const effectiveMaxW = maxWPx !== null ? (isBorderBox ? maxWPx : maxWPx + padX) : null;
        const effectiveMaxH = maxHPx !== null ? (isBorderBox ? maxHPx : maxHPx + padY) : null;

        if (
          (clipsX || clipsPaint) &&
          ((effectiveW !== null && effectiveW <= 1) ||
            (effectiveMaxW !== null && effectiveMaxW <= 1))
        ) {
          return true;
        }
        if (
          (clipsY || clipsPaint) &&
          ((effectiveH !== null && effectiveH <= 1) ||
            (effectiveMaxH !== null && effectiveMaxH <= 1))
        ) {
          return true;
        }
      }
    }

    // Native CSSOM-View checkVisibility() (Chrome 105+) handles closed <details>,
    // content-visibility: hidden, and Shadow DOM slotting accurately; skip for
    // `display: contents` which generates no box of its own.
    const checkVis = (
      el as Element & {
        checkVisibility?: (opts?: {
          opacityProperty?: boolean;
          visibilityProperty?: boolean;
          contentVisibilityAuto?: boolean;
        }) => boolean;
      }
    ).checkVisibility;
    if (typeof checkVis === "function" && display !== "contents") {
      try {
        if (
          !checkVis.call(el, {
            visibilityProperty: true,
            opacityProperty: Boolean(options.treatZeroOpacityAsHidden),
            contentVisibilityAuto: false
          })
        ) {
          return true;
        }
      } catch {
        // Ignore non-standard implementations
      }
    }
  }

  return false;
}

/**
 * Determines whether an element is visually hidden via HTML attributes, Shadow DOM
 * slotting (including hidden `<slot>` wrappers inside a ShadowRoot like Reddit's
 * `<faceplate-screen-reader-content>`), or CSS techniques (`.sr-only`, `clip: rect(0,0,0,0)`,
 * `clip-path: inset(50%)`, 1px/0px `overflow: hidden`, off-screen `left: -9999px` /
 * `text-indent: -9999px`, `content-visibility: hidden`, closed `<details>`, or zero opacity).
 */
export function isElementVisuallyHidden(
  el: Element,
  options: VisibilityCheckOptions = {}
): boolean {
  if (isElementOwnBoxHidden(el, options)) return true;

  // If `el` is projected into a ShadowRoot `<slot>`, check whether any wrapper
  // inside that ShadowRoot (between `assignedSlot` and the light-DOM host) hides it.
  const slot = (el as Element & { assignedSlot?: HTMLSlotElement | null }).assignedSlot ?? null;
  if (slot) {
    const lightParent = el.parentElement;
    let cur: Element | null = slot;
    let hops = 0;
    while (cur && cur !== lightParent && hops < MAX_COMPOSED_HOPS) {
      hops++;
      const tag = cur.tagName?.toUpperCase();
      if (tag === "HTML" || tag === "BODY") break;
      if (isElementOwnBoxHidden(cur, options)) return true;
      cur = getComposedParent(cur);
    }
  }

  return false;
}

/**
 * Checks whether any composed-tree ancestor of `el` (above `el` itself) hides it.
 * Used when dynamically extracting a mutated descendant root or verifying slotted content.
 */
export function hasHiddenComposedAncestor(
  el: Element,
  options: VisibilityCheckOptions = {}
): boolean {
  let cur = getComposedParent(el);
  let hops = 0;
  while (cur && hops < MAX_COMPOSED_HOPS) {
    hops++;
    const tag = cur.tagName?.toUpperCase();
    if (tag === "HTML" || tag === "BODY") {
      const style = safeComputedStyle(cur);
      if (style && (style.display === "none" || style.visibility === "hidden")) {
        return true;
      }
      break;
    }
    if (isElementOwnBoxHidden(cur, options)) {
      return true;
    }
    cur = getComposedParent(cur);
  }
  return false;
}

/**
 * Checks whether a Text node is hidden via its immediate parent style (`font-size: 0`,
 * inherited `visibility: hidden/collapse`), Shadow DOM unslotted status, or a hidden
 * Shadow DOM `<slot>` wrapper (e.g. `<faceplate-screen-reader-content>`).
 */
export function isTextNodeVisuallyHidden(
  node: Text,
  options: VisibilityCheckOptions & { checkAllAncestors?: boolean } = {}
): boolean {
  if (isUnslottedInShadowHost(node)) return true;

  const parentEl = node.parentElement;
  if (parentEl) {
    const parentStyle = safeComputedStyle(parentEl);
    if (parentStyle) {
      if (parentStyle.visibility === "hidden" || parentStyle.visibility === "collapse") {
        return true;
      }
      const fontSizePx = parseCssPx(parentStyle.fontSize);
      if (fontSizePx !== null && fontSizePx <= 0) {
        return true;
      }
    }
  }

  // If the text node is slotted into a ShadowRoot (e.g. `<faceplate-screen-reader-content>`
  // wrapping `<slot>` in `<span class="sr-only">`), walk up through the shadow tree until
  // reaching the light-DOM host so hidden slot wrappers are detected during normal walks.
  const slot = (node as Text & { assignedSlot?: HTMLSlotElement | null }).assignedSlot ?? null;
  if (slot || options.checkAllAncestors) {
    let cur: Element | null = slot ?? parentEl;
    let hops = 0;
    while (cur && hops < MAX_COMPOSED_HOPS) {
      hops++;
      if (!options.checkAllAncestors && cur === parentEl) {
        break;
      }
      const tag = cur.tagName?.toUpperCase();
      if (tag === "HTML" || tag === "BODY") break;
      if (isElementOwnBoxHidden(cur, options)) {
        return true;
      }
      cur = getComposedParent(cur);
    }
  }

  return false;
}

/**
 * Computes the effective visible viewport clip box for a Text node by walking the
 * composed (flat) tree starting from the node's own composed parent (including its
 * Shadow DOM `<slot>` wrappers and its immediate `parentElement` / container itself).
 *
 * Returns `null` if the node or any composed ancestor is visually hidden or clips
 * the visible area to < 1px.
 */
export function computeComposedNodeClipBounds(
  node: Text,
  viewportWidth: number,
  viewportHeight: number
): RectBox | null {
  if (!node.isConnected) return null;
  if (isUnslottedInShadowHost(node)) return null;

  const parentEl = node.parentElement;
  if (parentEl) {
    const pStyle = safeComputedStyle(parentEl);
    if (pStyle) {
      if (pStyle.visibility === "hidden" || pStyle.visibility === "collapse") return null;
      const fontSizePx = parseCssPx(pStyle.fontSize);
      if (fontSizePx !== null && fontSizePx <= 0) return null;
    }
  }

  let clip: RectBox = {
    left: 0,
    top: 0,
    right: viewportWidth,
    bottom: viewportHeight,
    width: viewportWidth,
    height: viewportHeight
  };

  let cur: Element | null = getComposedParent(node);
  let hops = 0;
  let needAbsContainingBlock = false;
  let needFixedContainingBlock = false;

  while (cur && hops < MAX_COMPOSED_HOPS) {
    hops++;
    const tag = cur.tagName?.toUpperCase();
    if (tag === "HTML" || tag === "BODY") {
      const rootStyle = safeComputedStyle(cur);
      if (rootStyle && (rootStyle.display === "none" || Number(rootStyle.opacity) === 0)) {
        return null;
      }
      break;
    }

    if (isElementOwnBoxHidden(cur, { treatZeroOpacityAsHidden: true })) {
      return null;
    }

    const style = safeComputedStyle(cur);
    if (style) {
      let appliesClip = true;
      if (needFixedContainingBlock) {
        if (createsFixedContainingBlock(style)) {
          needFixedContainingBlock = false;
        } else {
          appliesClip = false;
        }
      } else if (needAbsContainingBlock) {
        if (style.position !== "static" || createsFixedContainingBlock(style)) {
          needAbsContainingBlock = false;
        } else {
          appliesClip = false;
        }
      }

      if (appliesClip && style.display !== "inline" && style.display !== "contents") {
        const clipsX = isOverlayClippingOverflow(style.overflowX);
        const clipsY = isOverlayClippingOverflow(style.overflowY);
        const clipsPaint = isPaintContained(style.contain);
        const hasCssClip =
          (style.position === "absolute" || style.position === "fixed") &&
          Boolean(style.clip && style.clip !== "auto" && style.clip !== "none");
        const hasInsetClipPath = Boolean(
          style.clipPath && /^inset\(/i.test(style.clipPath.trim())
        );

        if (clipsX || clipsY || clipsPaint || hasCssClip || hasInsetClipPath) {
          try {
            const rect = toRectBox(cur.getBoundingClientRect());
            if (clipsX || clipsY || clipsPaint) {
              const nextLeft = clipsX || clipsPaint ? Math.max(clip.left, rect.left) : clip.left;
              const nextRight =
                clipsX || clipsPaint ? Math.min(clip.right, rect.right) : clip.right;
              const nextTop = clipsY || clipsPaint ? Math.max(clip.top, rect.top) : clip.top;
              const nextBottom =
                clipsY || clipsPaint ? Math.min(clip.bottom, rect.bottom) : clip.bottom;
              clip = {
                left: nextLeft,
                top: nextTop,
                right: nextRight,
                bottom: nextBottom,
                width: Math.max(0, nextRight - nextLeft),
                height: Math.max(0, nextBottom - nextTop)
              };
              if (clip.width < 1 || clip.height < 1) return null;
            }

            if (hasCssClip && style.clip) {
              const cssClipBox = parseClipRectBox(style.clip, rect);
              if (cssClipBox) {
                const narrowed = clipRect(clip, cssClipBox);
                if (!narrowed) return null;
                clip = narrowed;
              }
            }

            if (hasInsetClipPath && style.clipPath) {
              const insetBox = parseInsetClipPathBox(style.clipPath, rect);
              if (insetBox) {
                const narrowed = clipRect(clip, insetBox);
                if (!narrowed) return null;
                clip = narrowed;
              }
            }
          } catch {
            // Ignore detached layout reads
          }
        }
      }

      if (style.position === "fixed") {
        needFixedContainingBlock = true;
        needAbsContainingBlock = false;
      } else if (style.position === "absolute" && !needFixedContainingBlock) {
        needAbsContainingBlock = true;
      }
    }

    cur = getComposedParent(cur);
  }

  return clip.width >= 1 && clip.height >= 1 ? clip : null;
}
