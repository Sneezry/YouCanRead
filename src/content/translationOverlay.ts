import type { ContextProgressStage } from "../shared/types.js";
import type { ExtractedTextBlock } from "./domExtractor.js";
import {
  clipRect,
  computeComposedNodeClipBounds,
  getComposedParent,
  isTextNodeVisuallyHidden,
  toRectBox,
  type RectBox
} from "./domVisibility.js";

export { clipRect, toRectBox, type RectBox };

export type OverlayBlockState =
  | "analyzing"
  | "queued"
  | "translating"
  | "done-flash"
  | "failed";

interface TrackedBlock {
  block: ExtractedTextBlock;
  state: OverlayBlockState;
  stateChangedAt: number;
  inShadowDom: boolean;
  sourceNodeValues: readonly string[];
}

interface HighlightRegistryLike {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

const DONE_FLASH_MS = 420;
const COMPLETE_TEARDOWN_MS = 560;
const RADAR_SWEEP_MS = 1950;
const RADAR_PAUSE_MS = 320;
const RADAR_CYCLE_MS = RADAR_SWEEP_MS + RADAR_PAUSE_MS;
const RADAR_LEAD_PX = 28;
const STAGE_CROSSFADE_MS = 220;
const MAX_TERM_HIGHLIGHT_RECTS = 64;
const MAX_FONT_METRICS_CACHE = 256;
const RETRY_CLICK_EXCLUSIONS =
  "a[href], button, input, select, textarea, label, summary, [onclick], [contenteditable]:not([contenteditable='false']), " +
  "[role='button'], [role='link'], [role='menuitem'], [tabindex]:not([tabindex='-1'])";
const HIGHLIGHT_NAMES = [
  "ycr-analyzing",
  "ycr-queued",
  "ycr-translating",
  "ycr-failed"
] as const;

export interface TermMatchSpan {
  start: number;
  end: number;
  term: string;
}

export interface RadarScanState {
  scanY: number;
  beamOpacity: number;
  cycleIndex: number;
}

export interface RadarLightBand {
  scanY: number;
  bandTop: number;
  bandBottom: number;
  trailPx: number;
  leadPx: number;
  opacity: number;
}

export interface RadarLightBandBrushes {
  lightBand: RadarLightBand;
  fillGrad: CanvasGradient;
  strokeGrad: CanvasGradient;
  coreGrad: CanvasGradient;
  isDark: boolean;
}

export interface CanvasViewportMetrics {
  cssWidth: number;
  cssHeight: number;
  offsetX: number;
  offsetY: number;
  pixelWidth: number;
  pixelHeight: number;
  scaleX: number;
  scaleY: number;
}

/**
 * Computes the Canvas backing-store dimensions and 2D transform directly from the
 * canvas element's rendered CSS box (`getBoundingClientRect()`). Using `window.innerWidth`
 * when a classic scrollbar shrinks the fixed viewport (e.g. `scrollbar-gutter: stable`
 * or `overflow-y: scroll`) compresses the canvas horizontally and causes progressive
 * leftward drift toward the right side of the page; sizing to the actual CSS box keeps
 * canvas coordinates 1:1 with `Range.getClientRects()`.
 */
export function computeCanvasViewportMetrics(
  canvasRect: Pick<DOMRectReadOnly, "left" | "top" | "width" | "height"> | null | undefined,
  fallbackWidth: number,
  fallbackHeight: number,
  devicePixelRatio: number
): CanvasViewportMetrics {
  const dpr = clamp(
    Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1,
    1,
    2
  );
  const hasRect = Boolean(canvasRect && canvasRect.width > 0 && canvasRect.height > 0);
  const cssWidth = hasRect ? canvasRect!.width : Math.max(1, fallbackWidth || 1280);
  const cssHeight = hasRect ? canvasRect!.height : Math.max(1, fallbackHeight || 900);
  const offsetX = hasRect && Number.isFinite(canvasRect!.left) ? canvasRect!.left : 0;
  const offsetY = hasRect && Number.isFinite(canvasRect!.top) ? canvasRect!.top : 0;
  const pixelWidth = Math.max(1, Math.round(cssWidth * dpr));
  const pixelHeight = Math.max(1, Math.round(cssHeight * dpr));
  return {
    cssWidth,
    cssHeight,
    offsetX,
    offsetY,
    pixelWidth,
    pixelHeight,
    scaleX: pixelWidth / cssWidth,
    scaleY: pixelHeight / cssHeight
  };
}

export interface FontLineMetrics {
  /** Fraction of the range font box from top to alphabetic baseline (fontAscent / fontBoxHeight). */
  ascentRatio: number;
  /** Fraction of the range font box occupied by 1cap (capHeight / fontBoxHeight). */
  capToBoxRatio: number;
}

export const DEFAULT_FONT_LINE_METRICS: FontLineMetrics = {
  ascentRatio: 0.8,
  capToBoxRatio: 0.58
};

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const fontMetricsCache = new Map<string, FontLineMetrics>();
let sharedMeasureCtx: CanvasRenderingContext2D | null | undefined;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function getSharedMeasureContext(): CanvasRenderingContext2D | null {
  if (sharedMeasureCtx !== undefined) return sharedMeasureCtx;
  try {
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      const canvas = document.createElement("canvas");
      if (canvas && typeof canvas.getContext === "function") {
        sharedMeasureCtx = canvas.getContext("2d");
        return sharedMeasureCtx;
      }
    }
  } catch {
    // Ignore non-browser environments
  }
  sharedMeasureCtx = null;
  return null;
}

export function clearFontMetricsCache(): void {
  fontMetricsCache.clear();
}

export function measureFontLineMetrics(
  el: Element | null,
  measureCtx?: CanvasRenderingContext2D | null
): FontLineMetrics | null {
  if (!el || typeof getComputedStyle !== "function") {
    return DEFAULT_FONT_LINE_METRICS;
  }

  let style: CSSStyleDeclaration;
  try {
    style = getComputedStyle(el);
  } catch {
    return DEFAULT_FONT_LINE_METRICS;
  }

  const writingMode = style.writingMode || "";
  if (writingMode.startsWith("vertical") || writingMode.startsWith("sideways")) {
    return null;
  }

  const fontSize = Number.parseFloat(style.fontSize);
  if (!Number.isFinite(fontSize) || fontSize <= 0) {
    return DEFAULT_FONT_LINE_METRICS;
  }

  const rawStyle = style.fontStyle || "normal";
  const fontStyle =
    rawStyle === "italic" || rawStyle.startsWith("oblique") ? rawStyle : "normal";
  const weightNum = Number.parseFloat(style.fontWeight);
  const fontWeight = Number.isFinite(weightNum)
    ? String(clamp(Math.round(weightNum), 100, 900))
    : style.fontWeight === "bold"
      ? "700"
      : "400";
  const fontFamily = style.fontFamily || "sans-serif";
  const fontSpec = `${fontStyle} ${fontWeight} ${fontSize}px ${fontFamily}`;

  const ctx = measureCtx !== undefined ? measureCtx : getSharedMeasureContext();
  if (!ctx || typeof ctx.measureText !== "function") {
    return DEFAULT_FONT_LINE_METRICS;
  }

  // Only use the global cache when using the default shared measurement context
  const useCache = measureCtx === undefined;
  if (useCache) {
    const cached = fontMetricsCache.get(fontSpec);
    if (cached) return cached;
  }

  let result = DEFAULT_FONT_LINE_METRICS;
  try {
    ctx.textBaseline = "alphabetic";
    ctx.font = fontSpec;
    const m = ctx.measureText("H");
    const fontAscent = m.fontBoundingBoxAscent;
    const fontDescent = m.fontBoundingBoxDescent;
    const capHeight = m.actualBoundingBoxAscent;
    const fontBoxHeight =
      Number.isFinite(fontAscent) && Number.isFinite(fontDescent)
        ? fontAscent + fontDescent
        : 0;

    if (fontBoxHeight > 0 && Number.isFinite(capHeight) && capHeight > 0) {
      result = {
        ascentRatio: clamp(fontAscent / fontBoxHeight, 0.65, 0.9),
        capToBoxRatio: clamp(capHeight / fontBoxHeight, 0.4, 0.82)
      };
    }
  } catch {
    result = DEFAULT_FONT_LINE_METRICS;
  }

  if (useCache) {
    if (fontMetricsCache.size >= MAX_FONT_METRICS_CACHE) {
      fontMetricsCache.clear();
    }
    fontMetricsCache.set(fontSpec, result);
  }
  return result;
}

/**
 * Refines a browser Range font box into a highlighter-pen band anchored on the
 * alphabetic baseline with height based on 1cap plus balanced breathing margins.
 */
export function alignRectToCapBaseline(
  raw: RectBox,
  metrics: FontLineMetrics,
  hasCjk = false
): RectBox {
  if (raw.height < 4) return raw;

  const baselineY = raw.top + raw.height * metrics.ascentRatio;
  const capHeight = raw.height * metrics.capToBoxRatio;
  const topMargin = capHeight * (hasCjk ? 0.2 : 0.12);
  const bottomMargin = capHeight * (hasCjk ? 0.2 : 0.16);

  const top = Math.max(raw.top, baselineY - capHeight - topMargin);
  const bottom = Math.min(raw.bottom, baselineY + bottomMargin);
  const height = bottom - top;
  if (height < 2) return raw;

  return {
    left: raw.left,
    top,
    right: raw.right,
    bottom,
    width: raw.width,
    height
  };
}

/**
 * Merges fragmented inline client rects (e.g. text + <a> + <strong> on the same line)
 * into clean per-line highlighter bands similar to Google Books OCR overlays.
 */
export function mergeLineRects(rawRects: RectBox[]): RectBox[] {
  const filtered = rawRects.filter((r) => r.width >= 1 && r.height >= 1);
  if (filtered.length <= 1) return filtered;

  const sorted = [...filtered].sort((a, b) => {
    const aMid = (a.top + a.bottom) / 2;
    const bMid = (b.top + b.bottom) / 2;
    if (Math.abs(aMid - bMid) > Math.min(a.height, b.height) * 0.45) {
      return a.top - b.top;
    }
    return a.left - b.left;
  });

  const merged: RectBox[] = [];
  for (const rect of sorted) {
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push({ ...rect });
      continue;
    }
    const verticalOverlap = Math.min(prev.bottom, rect.bottom) - Math.max(prev.top, rect.top);
    const minHeight = Math.min(prev.height, rect.height);
    const sameLine = verticalOverlap > minHeight * 0.45;
    const horizontalGap = rect.left - prev.right;

    if (sameLine && horizontalGap <= 12 && horizontalGap >= -prev.width) {
      prev.left = Math.min(prev.left, rect.left);
      prev.top = Math.min(prev.top, rect.top);
      prev.right = Math.max(prev.right, rect.right);
      prev.bottom = Math.max(prev.bottom, rect.bottom);
      prev.width = prev.right - prev.left;
      prev.height = prev.bottom - prev.top;
    } else {
      merged.push({ ...rect });
    }
  }

  return merged;
}

function getCssHighlightRegistry(): HighlightRegistryLike | null {
  if (typeof CSS === "undefined") return null;
  const cssObj = CSS as unknown as { highlights?: HighlightRegistryLike };
  if (!cssObj.highlights) return null;
  if (typeof (globalThis as unknown as { Highlight?: unknown }).Highlight !== "function") {
    return null;
  }
  return cssObj.highlights;
}

function createHighlight(ranges: Range[]): unknown {
  const HighlightCtor = (globalThis as unknown as { Highlight: new (...r: Range[]) => unknown })
    .Highlight;
  return new HighlightCtor(...ranges);
}

function parseRgbLuminance(color: string): number | null {
  const match = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
  if (!match) return null;
  const alpha = match[4] !== undefined ? Number(match[4]) : 1;
  if (alpha < 0.2) return null;
  const r = Number(match[1]) / 255;
  const g = Number(match[2]) / 255;
  const b = Number(match[3]) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function detectDarkPage(): boolean {
  try {
    for (const el of [document.body, document.documentElement]) {
      if (!el) continue;
      const lum = parseRgbLuminance(getComputedStyle(el).backgroundColor);
      if (lum !== null) {
        return lum < 0.45;
      }
    }
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  } catch {
    return false;
  }
}

function detectReducedMotion(): boolean {
  try {
    return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  } catch {
    return false;
  }
}

/**
 * Computes the tight union bounding box of a block's real measured text lines.
 * Unlike element.getBoundingClientRect(), this strictly hugs extracted text nodes
 * and excludes surrounding container whitespace, icons, or hidden siblings.
 */
export function computeBlockBounds(rects: RectBox[]): RectBox | null {
  if (rects.length === 0) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const r of rects) {
    if (r.left < left) left = r.left;
    if (r.top < top) top = r.top;
    if (r.right > right) right = r.right;
    if (r.bottom > bottom) bottom = r.bottom;
  }
  if (!Number.isFinite(left) || right <= left || bottom <= top) return null;
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top
  };
}

const ASCII_WORD_CHAR_RE = /^[A-Za-z0-9]$/;

/**
 * Finds non-overlapping occurrences of target terms in a text string.
 * Enforces word boundaries for ASCII/Latin terms so short terms like "Rot" do not
 * match inside unrelated words like "protocol", while supporting direct substring
 * matching for CJK/Katakana/Hangul scripts.
 */
export function findTermOccurrencesInText(text: string, terms: string[]): TermMatchSpan[] {
  if (!text || terms.length === 0) return [];

  const normalizedTerms: Array<{ term: string; lower: string; startsAscii: boolean; endsAscii: boolean }> = [];
  const seen = new Set<string>();
  for (const raw of terms) {
    if (typeof raw !== "string") continue;
    const cleaned = raw.trim();
    if (cleaned.length < 2) continue;
    const lower = cleaned.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    normalizedTerms.push({
      term: cleaned,
      lower,
      startsAscii: ASCII_WORD_CHAR_RE.test(cleaned[0]!),
      endsAscii: ASCII_WORD_CHAR_RE.test(cleaned[cleaned.length - 1]!)
    });
  }
  if (normalizedTerms.length === 0) return [];

  // Longest terms first so compound proper nouns win over shorter sub-terms
  normalizedTerms.sort((a, b) => b.term.length - a.term.length);

  const lowerText = text.toLowerCase();
  const candidates: TermMatchSpan[] = [];

  for (const entry of normalizedTerms) {
    let searchFrom = 0;
    while (searchFrom <= lowerText.length - entry.lower.length) {
      const idx = lowerText.indexOf(entry.lower, searchFrom);
      if (idx === -1) break;
      const end = idx + entry.lower.length;
      const before = idx > 0 ? text[idx - 1]! : "";
      const after = end < text.length ? text[end]! : "";
      const validStart = !entry.startsAscii || !before || !ASCII_WORD_CHAR_RE.test(before);
      const validEnd = !entry.endsAscii || !after || !ASCII_WORD_CHAR_RE.test(after);
      if (validStart && validEnd) {
        candidates.push({ start: idx, end, term: entry.term });
      }
      searchFrom = idx + 1;
    }
  }

  if (candidates.length <= 1) return candidates;

  // Resolve overlaps: prefer longer match, then earlier start
  candidates.sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start);
  const chosen: TermMatchSpan[] = [];
  for (const span of candidates) {
    const overlaps = chosen.some((c) => span.start < c.end && span.end > c.start);
    if (!overlaps) {
      chosen.push(span);
    }
  }

  chosen.sort((a, b) => a.start - b.start);
  return chosen;
}

function computeRadarTrailPx(viewportHeight: number): number {
  return clamp(viewportHeight * 0.22, 130, 210);
}

export function computeRadarScanState(elapsedMs: number, viewportHeight: number): RadarScanState {
  const safeElapsed = Math.max(0, elapsedMs);
  const cycleIndex = Math.floor(safeElapsed / RADAR_CYCLE_MS);
  const cycleOffset = safeElapsed % RADAR_CYCLE_MS;
  const trailPx = computeRadarTrailPx(viewportHeight);
  const startY = -RADAR_LEAD_PX - 12;
  const endY = viewportHeight + trailPx + 16;

  if (cycleOffset > RADAR_SWEEP_MS) {
    return { scanY: endY, beamOpacity: 0, cycleIndex };
  }

  const t = cycleOffset / RADAR_SWEEP_MS;
  const scanY = startY + (endY - startY) * t;
  let beamOpacity = 1;
  if (t < 0.04) {
    beamOpacity = t / 0.04;
  } else if (t > 0.94) {
    beamOpacity = (1 - t) / 0.06;
  }
  return {
    scanY,
    beamOpacity: clamp(beamOpacity, 0, 1),
    cycleIndex
  };
}

export function computeRadarLightBand(
  scan: RadarScanState,
  viewportHeight: number
): RadarLightBand {
  const trailPx = computeRadarTrailPx(viewportHeight);
  return {
    scanY: scan.scanY,
    bandTop: scan.scanY - trailPx,
    bandBottom: scan.scanY + RADAR_LEAD_PX,
    trailPx,
    leadPx: RADAR_LEAD_PX,
    opacity: clamp(scan.beamOpacity, 0, 1)
  };
}

/**
 * Computes the peak local light-strip illumination (0..1) reaching a block's vertical
 * span. Blocks outside the moving light band return 0 and fade completely back out
 * once the light strip glides past them.
 */
export function computeBlockSweepIntensity(
  bounds: RectBox,
  scan: RadarScanState,
  viewportHeight: number
): number {
  const band = computeRadarLightBand(scan, viewportHeight);
  if (band.opacity <= 0.001) return 0;

  const top = bounds.top - 4;
  const bottom = bounds.bottom + 4;
  if (bottom < band.bandTop || top > band.bandBottom) {
    return 0;
  }

  const closestY = clamp(band.scanY, top, bottom);
  if (closestY <= band.scanY) {
    const t = clamp(1 - (band.scanY - closestY) / band.trailPx, 0, 1);
    return clamp(t * t * band.opacity, 0, 1);
  }
  const t = clamp(1 - (closestY - band.scanY) / band.leadPx, 0, 1);
  return clamp(t * t * band.opacity, 0, 1);
}

export function measureBlockLineRects(
  block: ExtractedTextBlock,
  viewportWidth: number,
  viewportHeight: number,
  measureCtx?: CanvasRenderingContext2D | null,
  retryTarget?: Element
): RectBox[] {
  if (!block.container.isConnected) return [];

  const rawRects: RectBox[] = [];
  // Memoize clip bounds per (parentElement, assignedSlot) and font metrics per parentElement
  // within a block so multi-node paragraphs share lookups while respecting inline styling.
  const clipCache = new Map<Element | null, Map<Element | null, RectBox | null>>();
  const fontCache = new Map<Element | null, FontLineMetrics | null>();

  for (const node of block.nodes) {
    if (!node.isConnected || !node.nodeValue || !node.nodeValue.trim()) continue;
    if (retryTarget) {
      // Do not hit through another element covering this text, including under a shadow host.
      let parent = getComposedParent(node);
      while (parent && parent !== retryTarget) parent = getComposedParent(parent);
      if (!parent) continue;
    }

    const parentKey = node.parentElement ?? null;
    const slotKey = (node as Text & { assignedSlot?: HTMLSlotElement | null }).assignedSlot ?? null;
    let slotMap = clipCache.get(parentKey);
    if (!slotMap) {
      slotMap = new Map();
      clipCache.set(parentKey, slotMap);
    }

    let clip: RectBox | null;
    if (slotMap.has(slotKey)) {
      clip = slotMap.get(slotKey) ?? null;
    } else {
      clip = computeComposedNodeClipBounds(node, viewportWidth, viewportHeight);
      slotMap.set(slotKey, clip);
    }
    if (!clip) continue;

    let metrics: FontLineMetrics | null;
    if (fontCache.has(parentKey)) {
      metrics = fontCache.get(parentKey) ?? null;
    } else {
      metrics = measureFontLineMetrics(parentKey, measureCtx);
      fontCache.set(parentKey, metrics);
    }
    const hasCjk = CJK_CHAR_RE.test(node.nodeValue);

    try {
      const range = document.createRange();
      range.selectNodeContents(node);
      const clientRects = range.getClientRects();
      for (let i = 0; i < clientRects.length; i++) {
        const r = clientRects[i]!;
        if (r.width < 1 || r.height < 1) continue;
        const rawBox = toRectBox(r);
        let aligned = metrics ? alignRectToCapBaseline(rawBox, metrics, hasCjk) : rawBox;
        if (retryTarget) {
          const top = Math.max(aligned.top, aligned.bottom - 8);
          const bottom = Math.min(rawBox.bottom, aligned.bottom + 5);
          aligned = { ...aligned, top, bottom, height: bottom - top };
        }
        const clipped = clipRect(aligned, clip);
        if (clipped && clipped.width >= 2 && clipped.height >= 2) {
          rawRects.push(clipped);
        }
      }
    } catch {
      // Ignore detached or cross-document range errors
    }
  }

  return retryTarget ? rawRects : mergeLineRects(rawRects);
}

function getHighlighterBox(r: RectBox): {
  x: number;
  y: number;
  w: number;
  h: number;
  radius: number;
} {
  const padX = clamp(r.height * 0.14, 1.5, 3.5);
  const h = r.height;
  return {
    x: r.left - padX,
    y: r.top,
    w: r.width + padX * 2,
    h,
    radius: clamp(h * 0.22, 2, 4.5)
  };
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number
): void {
  const r = Math.min(radius, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function fillRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number
): void {
  traceRoundedRect(ctx, x, y, w, h, radius);
  ctx.fill();
}

/**
 * Paints a luminous top-to-bottom blue-purple radar scanning beam across the viewport.
 */
export function paintRadarScanLine(
  ctx: CanvasRenderingContext2D,
  viewportWidth: number,
  viewportHeight: number,
  scanY: number,
  opacity: number,
  isDark: boolean
): void {
  const trailHeight = Math.min(86, Math.max(48, viewportHeight * 0.095));
  if (opacity <= 0.01 || scanY < -60 || scanY > viewportHeight + trailHeight + 24) return;

  ctx.save();

  // Soft trailing luminous wash above the beam
  const washGrad = ctx.createLinearGradient(0, scanY - trailHeight, 0, scanY);
  washGrad.addColorStop(0, "rgba(99, 102, 241, 0)");
  washGrad.addColorStop(
    0.62,
    isDark
      ? `rgba(129, 140, 248, ${(0.06 * opacity).toFixed(3)})`
      : `rgba(99, 102, 241, ${(0.045 * opacity).toFixed(3)})`
  );
  washGrad.addColorStop(
    1,
    isDark
      ? `rgba(168, 85, 247, ${(0.18 * opacity).toFixed(3)})`
      : `rgba(139, 92, 246, ${(0.12 * opacity).toFixed(3)})`
  );
  ctx.fillStyle = washGrad;
  ctx.fillRect(0, scanY - trailHeight, viewportWidth, trailHeight);

  // Crisp luminous blue -> indigo -> purple scanning beam
  const beamGrad = ctx.createLinearGradient(0, scanY, viewportWidth, scanY);
  beamGrad.addColorStop(0, "rgba(59, 130, 246, 0)");
  beamGrad.addColorStop(
    0.05,
    isDark
      ? `rgba(96, 165, 250, ${(0.88 * opacity).toFixed(3)})`
      : `rgba(59, 130, 246, ${(0.85 * opacity).toFixed(3)})`
  );
  beamGrad.addColorStop(
    0.34,
    isDark
      ? `rgba(129, 140, 248, ${(0.98 * opacity).toFixed(3)})`
      : `rgba(99, 102, 241, ${(0.95 * opacity).toFixed(3)})`
  );
  beamGrad.addColorStop(
    0.58,
    isDark
      ? `rgba(192, 132, 252, ${(1.0 * opacity).toFixed(3)})`
      : `rgba(168, 85, 247, ${(0.98 * opacity).toFixed(3)})`
  );
  beamGrad.addColorStop(
    0.84,
    isDark
      ? `rgba(167, 139, 250, ${(0.94 * opacity).toFixed(3)})`
      : `rgba(124, 58, 237, ${(0.9 * opacity).toFixed(3)})`
  );
  beamGrad.addColorStop(
    0.95,
    isDark
      ? `rgba(96, 165, 250, ${(0.86 * opacity).toFixed(3)})`
      : `rgba(59, 130, 246, ${(0.82 * opacity).toFixed(3)})`
  );
  beamGrad.addColorStop(1, "rgba(192, 132, 252, 0)");

  ctx.shadowColor = `rgba(139, 92, 246, ${(0.72 * opacity).toFixed(3)})`;
  ctx.shadowBlur = 12;
  ctx.fillStyle = beamGrad;
  ctx.fillRect(0, scanY - 1, viewportWidth, 2);

  // Subtle white-violet core highlight for luminous sharpness
  const coreGrad = ctx.createLinearGradient(0, scanY, viewportWidth, scanY);
  coreGrad.addColorStop(0, "rgba(255, 255, 255, 0)");
  coreGrad.addColorStop(0.15, `rgba(243, 232, 255, ${(0.7 * opacity).toFixed(3)})`);
  coreGrad.addColorStop(0.5, `rgba(255, 255, 255, ${(0.85 * opacity).toFixed(3)})`);
  coreGrad.addColorStop(0.85, `rgba(243, 232, 255, ${(0.7 * opacity).toFixed(3)})`);
  coreGrad.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.shadowBlur = 0;
  ctx.fillStyle = coreGrad;
  ctx.fillRect(0, scanY - 0.5, viewportWidth, 1);

  ctx.restore();
}

/**
 * Builds viewport-space vertical light-strip gradients once per animation frame so
 * every text chunk border is illuminated strictly where the passing light strip touches it.
 */
export function createRadarLightBandBrushes(
  ctx: CanvasRenderingContext2D,
  lightBand: RadarLightBand,
  isDark: boolean
): RadarLightBandBrushes {
  const { scanY, bandTop, bandBottom, opacity } = lightBand;
  const span = Math.max(1, bandBottom - bandTop);
  const peak = clamp((scanY - bandTop) / span, 0.1, 0.95);
  const behind = (frac: number) => clamp(peak * (1 - frac), 0, 1);
  const ahead = (frac: number) => clamp(peak + (1 - peak) * frac, 0, 1);

  const fillPeak = (isDark ? 0.125 : 0.08) * opacity;
  const fillGrad = ctx.createLinearGradient(0, bandTop, 0, bandBottom);
  fillGrad.addColorStop(0, "rgba(59, 130, 246, 0)");
  fillGrad.addColorStop(
    behind(0.68),
    isDark
      ? `rgba(96, 165, 250, ${(0.08 * fillPeak).toFixed(4)})`
      : `rgba(59, 130, 246, ${(0.08 * fillPeak).toFixed(4)})`
  );
  fillGrad.addColorStop(
    behind(0.32),
    isDark
      ? `rgba(129, 140, 248, ${(0.42 * fillPeak).toFixed(4)})`
      : `rgba(99, 102, 241, ${(0.42 * fillPeak).toFixed(4)})`
  );
  fillGrad.addColorStop(
    peak,
    isDark
      ? `rgba(192, 132, 252, ${fillPeak.toFixed(4)})`
      : `rgba(147, 51, 234, ${fillPeak.toFixed(4)})`
  );
  fillGrad.addColorStop(
    ahead(0.45),
    isDark
      ? `rgba(129, 140, 248, ${(0.3 * fillPeak).toFixed(4)})`
      : `rgba(99, 102, 241, ${(0.3 * fillPeak).toFixed(4)})`
  );
  fillGrad.addColorStop(1, "rgba(99, 102, 241, 0)");

  const strokePeak = (isDark ? 0.96 : 0.9) * opacity;
  const strokeGrad = ctx.createLinearGradient(0, bandTop, 0, bandBottom);
  strokeGrad.addColorStop(0, "rgba(59, 130, 246, 0)");
  strokeGrad.addColorStop(
    behind(0.75),
    isDark
      ? `rgba(96, 165, 250, ${(0.08 * strokePeak).toFixed(4)})`
      : `rgba(59, 130, 246, ${(0.08 * strokePeak).toFixed(4)})`
  );
  strokeGrad.addColorStop(
    behind(0.48),
    isDark
      ? `rgba(110, 152, 249, ${(0.28 * strokePeak).toFixed(4)})`
      : `rgba(79, 116, 244, ${(0.28 * strokePeak).toFixed(4)})`
  );
  strokeGrad.addColorStop(
    behind(0.24),
    isDark
      ? `rgba(129, 140, 248, ${(0.6 * strokePeak).toFixed(4)})`
      : `rgba(99, 102, 241, ${(0.6 * strokePeak).toFixed(4)})`
  );
  strokeGrad.addColorStop(
    behind(0.08),
    isDark
      ? `rgba(167, 139, 250, ${(0.88 * strokePeak).toFixed(4)})`
      : `rgba(139, 92, 246, ${(0.88 * strokePeak).toFixed(4)})`
  );
  strokeGrad.addColorStop(
    peak,
    isDark
      ? `rgba(192, 132, 252, ${strokePeak.toFixed(4)})`
      : `rgba(147, 51, 234, ${strokePeak.toFixed(4)})`
  );
  strokeGrad.addColorStop(
    ahead(0.35),
    isDark
      ? `rgba(167, 139, 250, ${(0.45 * strokePeak).toFixed(4)})`
      : `rgba(124, 58, 237, ${(0.45 * strokePeak).toFixed(4)})`
  );
  strokeGrad.addColorStop(
    ahead(0.7),
    isDark
      ? `rgba(129, 140, 248, ${(0.12 * strokePeak).toFixed(4)})`
      : `rgba(99, 102, 241, ${(0.12 * strokePeak).toFixed(4)})`
  );
  strokeGrad.addColorStop(1, "rgba(99, 102, 241, 0)");

  const coreTop = scanY - 34;
  const coreBottom = scanY + 12;
  const coreGrad = ctx.createLinearGradient(0, coreTop, 0, coreBottom);
  coreGrad.addColorStop(0, "rgba(168, 85, 247, 0)");
  coreGrad.addColorStop(
    0.52,
    isDark
      ? `rgba(216, 180, 254, ${(0.42 * opacity).toFixed(4)})`
      : `rgba(192, 132, 252, ${(0.38 * opacity).toFixed(4)})`
  );
  coreGrad.addColorStop(
    0.74,
    isDark
      ? `rgba(255, 255, 255, ${(0.86 * opacity).toFixed(4)})`
      : `rgba(243, 232, 255, ${(0.72 * opacity).toFixed(4)})`
  );
  coreGrad.addColorStop(
    0.88,
    isDark
      ? `rgba(196, 181, 253, ${(0.3 * opacity).toFixed(4)})`
      : `rgba(167, 139, 250, ${(0.24 * opacity).toFixed(4)})`
  );
  coreGrad.addColorStop(1, "rgba(129, 140, 248, 0)");

  return { lightBand, fillGrad, strokeGrad, coreGrad, isDark };
}

/**
 * Paints a luminous blue-purple border around a real extracted text chunk.
 * When given `RadarLightBandBrushes`, illuminates only the local portion intersected
 * by the passing light strip; when given a scalar intensity, paints a calm static outline
 * (used for prefers-reduced-motion).
 */
export function paintAnalyzedBlockOutline(
  ctx: CanvasRenderingContext2D,
  bounds: RectBox,
  intensityOrBrushes: number | RadarLightBandBrushes,
  isDark: boolean
): void {
  const padX = clamp(bounds.height * 0.12, 3, 4.5);
  const padY = clamp(bounds.height * 0.08, 2, 3);
  const x = bounds.left - padX;
  const y = bounds.top - padY;
  const w = bounds.width + padX * 2;
  const h = bounds.height + padY * 2;
  const radius = clamp(Math.min(w, h) * 0.22, 4, 7);

  if (typeof intensityOrBrushes !== "number") {
    const { lightBand, fillGrad, strokeGrad, coreGrad } = intensityOrBrushes;
    if (lightBand.opacity <= 0.01 || y + h < lightBand.bandTop || y > lightBand.bandBottom) {
      return;
    }

    ctx.save();
    ctx.fillStyle = fillGrad;
    fillRoundedRect(ctx, x, y, w, h, radius);

    ctx.shadowColor = `rgba(139, 92, 246, ${(lightBand.opacity * (isDark ? 0.62 : 0.44)).toFixed(3)})`;
    ctx.shadowBlur = 7 * lightBand.opacity;
    ctx.strokeStyle = strokeGrad;
    ctx.lineWidth = 1.55;
    traceRoundedRect(ctx, x, y, w, h, radius);
    ctx.stroke();

    // Specular hot-core gleam where the horizontal light strip physically crosses the border
    ctx.shadowBlur = 0;
    ctx.strokeStyle = coreGrad;
    ctx.lineWidth = isDark ? 1.15 : 0.95;
    ctx.stroke();

    ctx.restore();
    return;
  }

  const intensity = intensityOrBrushes;
  if (intensity <= 0.01) return;

  ctx.save();

  // Whisper-soft static blue-purple fill for reduced-motion mode
  const fillAlpha = (isDark ? 0.115 : 0.075) * intensity;
  if (fillAlpha > 0.008) {
    const fillGrad = ctx.createLinearGradient(x, y, x + w, y + h);
    if (isDark) {
      fillGrad.addColorStop(0, `rgba(96, 165, 250, ${fillAlpha.toFixed(3)})`);
      fillGrad.addColorStop(0.5, `rgba(129, 140, 248, ${fillAlpha.toFixed(3)})`);
      fillGrad.addColorStop(1, `rgba(192, 132, 252, ${fillAlpha.toFixed(3)})`);
    } else {
      fillGrad.addColorStop(0, `rgba(59, 130, 246, ${fillAlpha.toFixed(3)})`);
      fillGrad.addColorStop(0.5, `rgba(99, 102, 241, ${fillAlpha.toFixed(3)})`);
      fillGrad.addColorStop(1, `rgba(147, 51, 234, ${fillAlpha.toFixed(3)})`);
    }
    ctx.fillStyle = fillGrad;
    fillRoundedRect(ctx, x, y, w, h, radius);
  }

  const strokeAlpha = (isDark ? 0.92 : 0.84) * intensity;
  const strokeGrad = ctx.createLinearGradient(x, y, x + w, y + h);
  if (isDark) {
    strokeGrad.addColorStop(0, `rgba(96, 165, 250, ${strokeAlpha.toFixed(3)})`);
    strokeGrad.addColorStop(0.42, `rgba(129, 140, 248, ${strokeAlpha.toFixed(3)})`);
    strokeGrad.addColorStop(0.76, `rgba(192, 132, 252, ${strokeAlpha.toFixed(3)})`);
    strokeGrad.addColorStop(1, `rgba(232, 121, 249, ${strokeAlpha.toFixed(3)})`);
  } else {
    strokeGrad.addColorStop(0, `rgba(59, 130, 246, ${strokeAlpha.toFixed(3)})`);
    strokeGrad.addColorStop(0.42, `rgba(99, 102, 241, ${strokeAlpha.toFixed(3)})`);
    strokeGrad.addColorStop(0.76, `rgba(147, 51, 234, ${strokeAlpha.toFixed(3)})`);
    strokeGrad.addColorStop(1, `rgba(192, 132, 252, ${strokeAlpha.toFixed(3)})`);
  }

  if (intensity > 0.32) {
    ctx.shadowColor = `rgba(139, 92, 246, ${(intensity * (isDark ? 0.62 : 0.45)).toFixed(3)})`;
    ctx.shadowBlur = 7 * intensity;
  }
  ctx.strokeStyle = strokeGrad;
  ctx.lineWidth = intensity > 0.45 ? 1.5 : 1.1;
  traceRoundedRect(ctx, x, y, w, h, radius);
  ctx.stroke();

  ctx.restore();
}

/**
 * Paints luminous blue-purple rounded highlight boxes directly over matched proper nouns
 * during the terminology verification (`searching`) stage.
 */
export function paintTermHighlightRects(
  ctx: CanvasRenderingContext2D,
  rects: RectBox[],
  now: number,
  isDark: boolean,
  reducedMotion = false
): void {
  if (rects.length === 0) return;

  const pulse = reducedMotion ? 0.65 : 0.5 + 0.5 * Math.sin((now / 420) * Math.PI);
  const phase = (now % 1350) / 1350;

  for (const r of rects) {
    const padX = clamp(r.height * 0.22, 3, 5);
    const padY = clamp(r.height * 0.1, 1.5, 2.5);
    const x = r.left - padX;
    const y = r.top - padY;
    const w = r.width + padX * 2;
    const h = r.height + padY * 2;
    const radius = clamp(h * 0.26, 3.5, 6);

    ctx.save();

    // Soft luminous blue-purple translucent capsule fill
    const fillAlpha = isDark ? 0.17 + pulse * 0.07 : 0.13 + pulse * 0.06;
    const fillGrad = ctx.createLinearGradient(x, y, x + w, y);
    if (isDark) {
      fillGrad.addColorStop(0, `rgba(96, 165, 250, ${fillAlpha.toFixed(3)})`);
      fillGrad.addColorStop(0.5, `rgba(129, 140, 248, ${(fillAlpha + 0.02).toFixed(3)})`);
      fillGrad.addColorStop(1, `rgba(192, 132, 252, ${(fillAlpha + 0.03).toFixed(3)})`);
    } else {
      fillGrad.addColorStop(0, `rgba(59, 130, 246, ${fillAlpha.toFixed(3)})`);
      fillGrad.addColorStop(0.5, `rgba(99, 102, 241, ${(fillAlpha + 0.02).toFixed(3)})`);
      fillGrad.addColorStop(1, `rgba(168, 85, 247, ${(fillAlpha + 0.03).toFixed(3)})`);
    }
    ctx.fillStyle = fillGrad;
    fillRoundedRect(ctx, x, y, w, h, radius);

    // Subtle traveling light sheen inside the term box
    if (!reducedMotion) {
      ctx.save();
      traceRoundedRect(ctx, x, y, w, h, radius);
      ctx.clip();
      const sheenW = Math.max(24, w * 0.55);
      const sheenCenter = x - sheenW * 0.5 + (w + sheenW) * phase;
      const sheenGrad = ctx.createLinearGradient(
        sheenCenter - sheenW * 0.5,
        y,
        sheenCenter + sheenW * 0.5,
        y
      );
      const sheenPeak = isDark ? 0.26 : 0.2;
      sheenGrad.addColorStop(0, "rgba(255, 255, 255, 0)");
      sheenGrad.addColorStop(0.5, `rgba(233, 213, 255, ${sheenPeak.toFixed(3)})`);
      sheenGrad.addColorStop(1, "rgba(255, 255, 255, 0)");
      ctx.fillStyle = sheenGrad;
      ctx.fillRect(x, y, w, h);
      ctx.restore();
    }

    // Crisp luminous blue-purple gradient border + breathing halo
    const strokeAlpha = 0.78 + pulse * 0.22;
    const strokeGrad = ctx.createLinearGradient(x, y, x + w, y + h);
    if (isDark) {
      strokeGrad.addColorStop(0, `rgba(96, 165, 250, ${strokeAlpha.toFixed(3)})`);
      strokeGrad.addColorStop(0.48, `rgba(167, 139, 250, ${strokeAlpha.toFixed(3)})`);
      strokeGrad.addColorStop(1, `rgba(232, 121, 249, ${strokeAlpha.toFixed(3)})`);
    } else {
      strokeGrad.addColorStop(0, `rgba(59, 130, 246, ${strokeAlpha.toFixed(3)})`);
      strokeGrad.addColorStop(0.48, `rgba(124, 58, 237, ${strokeAlpha.toFixed(3)})`);
      strokeGrad.addColorStop(1, `rgba(192, 132, 252, ${strokeAlpha.toFixed(3)})`);
    }

    ctx.shadowColor = `rgba(139, 92, 246, ${((isDark ? 0.54 : 0.36) + pulse * 0.16).toFixed(3)})`;
    ctx.shadowBlur = 5 + pulse * 3;
    ctx.strokeStyle = strokeGrad;
    ctx.lineWidth = 1.4;
    traceRoundedRect(ctx, x, y, w, h, radius);
    ctx.stroke();

    ctx.restore();
  }
}

export function measureTermHighlightRects(
  blocks: ExtractedTextBlock[],
  terms: string[],
  viewportWidth: number,
  viewportHeight: number,
  measureCtx?: CanvasRenderingContext2D | null
): RectBox[] {
  if (blocks.length === 0 || terms.length === 0) return [];

  const results: RectBox[] = [];

  for (const block of blocks) {
    if (!block.container.isConnected) continue;
    const clipCache = new Map<Element | null, Map<Element | null, RectBox | null>>();
    const fontCache = new Map<Element | null, FontLineMetrics | null>();

    for (const node of block.nodes) {
      if (results.length >= MAX_TERM_HIGHLIGHT_RECTS) return results;
      const text = node.nodeValue;
      if (!node.isConnected || !text || !text.trim()) continue;

      const spans = findTermOccurrencesInText(text, terms);
      if (spans.length === 0) continue;

      const parentKey = node.parentElement ?? null;
      const slotKey = (node as Text & { assignedSlot?: HTMLSlotElement | null }).assignedSlot ?? null;
      let slotMap = clipCache.get(parentKey);
      if (!slotMap) {
        slotMap = new Map();
        clipCache.set(parentKey, slotMap);
      }

      let clip: RectBox | null;
      if (slotMap.has(slotKey)) {
        clip = slotMap.get(slotKey) ?? null;
      } else {
        clip = computeComposedNodeClipBounds(node, viewportWidth, viewportHeight);
        slotMap.set(slotKey, clip);
      }
      if (!clip) continue;

      let metrics: FontLineMetrics | null;
      if (fontCache.has(parentKey)) {
        metrics = fontCache.get(parentKey) ?? null;
      } else {
        metrics = measureFontLineMetrics(parentKey, measureCtx);
        fontCache.set(parentKey, metrics);
      }

      for (const span of spans) {
        if (results.length >= MAX_TERM_HIGHLIGHT_RECTS) return results;
        const hasCjk = CJK_CHAR_RE.test(text.slice(span.start, span.end));
        try {
          const range = document.createRange();
          range.setStart(node, span.start);
          range.setEnd(node, span.end);
          const clientRects = range.getClientRects();
          const spanRects: RectBox[] = [];
          for (let i = 0; i < clientRects.length; i++) {
            const r = clientRects[i]!;
            if (r.width < 1 || r.height < 1) continue;
            const rawBox = toRectBox(r);
            const aligned = metrics ? alignRectToCapBaseline(rawBox, metrics, hasCjk) : rawBox;
            const clipped = clipRect(aligned, clip);
            if (clipped && clipped.width >= 2 && clipped.height >= 2) {
              spanRects.push(clipped);
            }
          }
          for (const merged of mergeLineRects(spanRects)) {
            results.push(merged);
            if (results.length >= MAX_TERM_HIGHLIGHT_RECTS) return results;
          }
        } catch {
          // Ignore detached or cross-document range errors
        }
      }
    }
  }

  return results;
}

export function paintScanningLineRects(
  ctx: CanvasRenderingContext2D,
  rects: RectBox[],
  now: number,
  options: {
    state: "analyzing" | "translating";
    isDark: boolean;
    useNativeHighlights: boolean;
    stageKind: ContextProgressStage | "translating";
  }
): void {
  const isTranslating = options.state === "translating";
  const cycleMs = isTranslating ? 1500 : 2400;
  const phase = (now % cycleMs) / cycleMs;
  const pulse = 0.5 + 0.5 * Math.sin((now / (isTranslating ? 320 : 520)) * Math.PI);

  for (const r of rects) {
    const { x, y, w, h, radius } = getHighlighterBox(r);

    if (isTranslating) {
      // Full-line AI blue -> indigo -> purple gradient base
      const baseAlpha = options.isDark ? 0.14 + pulse * 0.04 : 0.11 + pulse * 0.03;
      const baseGrad = ctx.createLinearGradient(x, y, x + w, y);
      if (options.isDark) {
        baseGrad.addColorStop(0, `rgba(96, 165, 250, ${baseAlpha.toFixed(3)})`);
        baseGrad.addColorStop(0.5, `rgba(129, 140, 248, ${baseAlpha.toFixed(3)})`);
        baseGrad.addColorStop(1, `rgba(192, 132, 252, ${baseAlpha.toFixed(3)})`);
      } else {
        baseGrad.addColorStop(0, `rgba(59, 130, 246, ${baseAlpha.toFixed(3)})`);
        baseGrad.addColorStop(0.5, `rgba(99, 102, 241, ${baseAlpha.toFixed(3)})`);
        baseGrad.addColorStop(1, `rgba(147, 51, 234, ${baseAlpha.toFixed(3)})`);
      }
      ctx.fillStyle = baseGrad;
      fillRoundedRect(ctx, x, y, w, h, radius);

      // Luminous blue-violet-purple shimmer sweep across the line
      const beamWidth = Math.max(84, w * 0.48);
      const beamCenter = x - beamWidth * 0.5 + (w + beamWidth) * phase;
      const sweepGrad = ctx.createLinearGradient(
        beamCenter - beamWidth * 0.5,
        y,
        beamCenter + beamWidth * 0.5,
        y
      );
      const peakAlpha = options.isDark ? 0.19 + pulse * 0.06 : 0.15 + pulse * 0.05;
      const edgeAlpha = peakAlpha * 0.75;
      if (options.isDark) {
        sweepGrad.addColorStop(0, "rgba(96, 165, 250, 0)");
        sweepGrad.addColorStop(0.3, `rgba(96, 165, 250, ${edgeAlpha.toFixed(3)})`);
        sweepGrad.addColorStop(0.55, `rgba(167, 139, 250, ${peakAlpha.toFixed(3)})`);
        sweepGrad.addColorStop(0.8, `rgba(192, 132, 252, ${edgeAlpha.toFixed(3)})`);
        sweepGrad.addColorStop(1, "rgba(192, 132, 252, 0)");
      } else {
        sweepGrad.addColorStop(0, "rgba(59, 130, 246, 0)");
        sweepGrad.addColorStop(0.3, `rgba(59, 130, 246, ${edgeAlpha.toFixed(3)})`);
        sweepGrad.addColorStop(0.55, `rgba(124, 58, 237, ${peakAlpha.toFixed(3)})`);
        sweepGrad.addColorStop(0.8, `rgba(168, 85, 247, ${edgeAlpha.toFixed(3)})`);
        sweepGrad.addColorStop(1, "rgba(168, 85, 247, 0)");
      }
      ctx.fillStyle = sweepGrad;
      fillRoundedRect(ctx, x, y, w, h, radius);
      continue;
    }

    // Base translucent band for analyzing when native highlights are not painting a base
    if (!options.useNativeHighlights) {
      const baseAlpha = options.isDark ? 0.105 : 0.075;
      ctx.fillStyle = options.isDark
        ? `rgba(96, 165, 250, ${baseAlpha})`
        : `rgba(37, 99, 235, ${baseAlpha})`;
      fillRoundedRect(ctx, x, y, w, h, radius);
    }

    // Soft horizontal light sweep across each text line
    const beamWidth = Math.max(70, w * 0.42);
    const beamCenter = x - beamWidth * 0.5 + (w + beamWidth) * phase;
    const grad = ctx.createLinearGradient(
      beamCenter - beamWidth * 0.5,
      y,
      beamCenter + beamWidth * 0.5,
      y
    );

    const peakAlpha = options.isDark ? 0.14 + pulse * 0.05 : 0.12 + pulse * 0.04;
    const rgb = options.stageKind === "searching" ? "139, 92, 246" : "59, 130, 246";

    grad.addColorStop(0, `rgba(${rgb}, 0)`);
    grad.addColorStop(0.5, `rgba(${rgb}, ${peakAlpha.toFixed(3)})`);
    grad.addColorStop(1, `rgba(${rgb}, 0)`);

    ctx.fillStyle = grad;
    fillRoundedRect(ctx, x, y, w, h, radius);
  }
}

/**
 * Non-intrusive, Google-Books-style reading overlay:
 * 1. Native CSS Custom Highlight API (`CSS.highlights`) tracks queued & failed text ranges
 *    inside Blink with zero layout mutation and zero scroll drift.
 * 2. A closed Shadow DOM full-viewport `<canvas>` renders silky line-by-line shimmer &
 *    completion fades for visible active text (including open Shadow DOM text).
 * Textual progress status is reported via non-intrusive tab-bound indicators (top 2px hairline
 * bar, dynamic Tab Favicon ring, and per-tab toolbar badge/popup) instead of intrusive banners.
 */
export class TranslationOverlay {
  private tracked = new Map<string, TrackedBlock>();
  private containerToIds = new Map<Element, Set<string>>();
  private visibleContainers = new Set<Element>();
  private observer: IntersectionObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;

  private host: HTMLDivElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private highlightStyleEl: HTMLStyleElement | null = null;

  private rafId: number | null = null;
  private finishTimer: ReturnType<typeof setTimeout> | null = null;
  private highlightsDirty = false;
  private highlightSyncScheduled = false;
  private retryClickAttached = false;
  private isDark = false;
  private isReducedMotion = false;
  private useNativeHighlights = false;

  private stageKind: ContextProgressStage | "translating" = "analyzing";
  private radarStartTime = 0;
  private lastRadarScan: RadarScanState | null = null;
  private highlightedTerms: string[] = [];
  private termStageEnteredAt = 0;

  private readonly onViewportChange = () => {
    this.scheduleFrame();
  };

  constructor(
    private readonly onRetryBlock?: (block: ExtractedTextBlock, isCurrent: () => boolean) => void
  ) {}

  private isCurrentSource({ block, sourceNodeValues }: TrackedBlock): boolean {
    return block.container.isConnected &&
      block.nodes.every((node, index) =>
        block.container.contains(node) && node.nodeValue === sourceNodeValues[index]
      );
  }

  private readonly onRetryClick = (event: MouseEvent): void => {
    if (
      !this.onRetryBlock ||
      !event.isTrusted ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.detail !== 1 ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
    ) {
      return;
    }

    const selection = document.getSelection();
    if (selection && !selection.isCollapsed) return;

    const elements = event.composedPath().filter((target): target is Element => target instanceof Element);
    const target = elements[0];
    if (!target || elements.some((el) => el.matches(RETRY_CLICK_EXCLUSIONS))) return;

    // Hit-test the underline without adding a DOM layer that captures pointer or selection events.
    let viewport: CanvasViewportMetrics | undefined;
    for (const element of elements) {
      const ids = this.containerToIds.get(element);
      if (!ids) continue;

      for (const id of ids) {
        const entry = this.tracked.get(id);
        if (entry?.state !== "failed") continue;
        if (!this.ctx && (!this.useNativeHighlights || entry.inShadowDom)) continue;
        if (!this.isCurrentSource(entry)) {
          this.removeBlock(id);
          continue;
        }

        viewport ??= this.getViewportMetrics();
        const rects = measureBlockLineRects(
          entry.block, viewport.cssWidth, viewport.cssHeight, undefined, target
        );
        if (rects.some((line) =>
          event.clientX >= line.left && event.clientX <= line.right &&
          event.clientY >= line.top && event.clientY <= line.bottom
        )) {
          this.onRetryBlock(entry.block, () => this.isCurrentSource(entry));
          return;
        }
      }
    }
  };

  private enableRetryClicks(): void {
    if (!this.onRetryBlock || this.retryClickAttached) return;
    window.addEventListener("click", this.onRetryClick);
    this.retryClickAttached = true;
  }

  startSession(blocks: ExtractedTextBlock[]): void {
    this.clearFinishTimer();
    clearFontMetricsCache();
    this.isDark = detectDarkPage();
    this.isReducedMotion = detectReducedMotion();
    this.useNativeHighlights = getCssHighlightRegistry() !== null;
    this.stageKind = "analyzing";
    this.radarStartTime = performance.now();
    this.lastRadarScan = null;
    this.highlightedTerms = [];
    this.termStageEnteredAt = 0;

    this.ensureMounted();
    this.addBlocks(blocks, "analyzing");
    this.scheduleFrame();
  }

  addBlocks(blocks: ExtractedTextBlock[], initialState: OverlayBlockState): void {
    if (blocks.length === 0) return;
    this.clearFinishTimer();
    this.isDark = detectDarkPage();
    this.isReducedMotion = detectReducedMotion();
    this.useNativeHighlights = getCssHighlightRegistry() !== null;
    this.ensureMounted();

    const now = performance.now();
    const vh = window.innerHeight || 900;

    for (const block of blocks) {
      const inShadowDom = block.nodes.some((n) => n.getRootNode() !== document);
      this.tracked.set(block.id, {
        block,
        state: initialState,
        stateChangedAt: now,
        inShadowDom,
        sourceNodeValues: block.sourceNodeValues ?? block.nodes.map((node) => node.nodeValue ?? "")
      });

      let idSet = this.containerToIds.get(block.container);
      if (!idSet) {
        idSet = new Set();
        this.containerToIds.set(block.container, idSet);
        this.observer?.observe(block.container);
        // Seed immediate visibility before the first async IntersectionObserver callback
        try {
          const rect = block.container.getBoundingClientRect();
          if (rect.bottom >= -120 && rect.top <= vh + 120) {
            this.visibleContainers.add(block.container);
          }
        } catch {
          // Ignore
        }
      }
      idSet.add(block.id);
    }

    if (initialState === "failed") this.enableRetryClicks();
    this.markHighlightsDirty();
    this.scheduleFrame();
  }

  transitionAll(fromState: OverlayBlockState, toState: OverlayBlockState): void {
    const now = performance.now();
    let changed = false;
    for (const entry of this.tracked.values()) {
      if (entry.state === fromState) {
        entry.state = toState;
        entry.stateChangedAt = now;
        changed = true;
      }
    }
    if (changed) {
      this.markHighlightsDirty();
      this.scheduleFrame();
    }
  }

  setBlocksState(blockIds: string[], nextState: OverlayBlockState): void {
    const now = performance.now();
    let changed = false;
    for (const id of blockIds) {
      const entry = this.tracked.get(id);
      if (!entry) continue;
      if (entry.state !== nextState) {
        entry.state = nextState;
        entry.stateChangedAt = now;
        changed = true;
      }
    }
    if (changed) {
      this.markHighlightsDirty();
      this.scheduleFrame();
    }
  }

  markBlockDone(blockId: string): void {
    const entry = this.tracked.get(blockId);
    if (!entry) return;
    entry.state = "done-flash";
    entry.stateChangedAt = performance.now();
    this.markHighlightsDirty();
    this.scheduleFrame();
  }

  markBlockFailed(blockId: string): void {
    const entry = this.tracked.get(blockId);
    if (!entry) return;
    entry.state = "failed";
    entry.stateChangedAt = performance.now();
    this.enableRetryClicks();
    this.markHighlightsDirty();
    this.scheduleFrame();
  }

  removeBlock(blockId: string): void {
    const entry = this.tracked.get(blockId);
    if (!entry) return;
    this.tracked.delete(blockId);
    const idSet = this.containerToIds.get(entry.block.container);
    if (idSet) {
      idSet.delete(blockId);
      if (idSet.size === 0) {
        this.containerToIds.delete(entry.block.container);
        this.visibleContainers.delete(entry.block.container);
        this.observer?.unobserve(entry.block.container);
      }
    }
    this.markHighlightsDirty();
    this.scheduleFrame();
  }

  setStage(kind: ContextProgressStage | "translating", terms?: string[]): void {
    const prevStage = this.stageKind;
    this.stageKind = kind;

    if (kind === "analyzing") {
      this.highlightedTerms = [];
      this.termStageEnteredAt = 0;
      if (prevStage !== "analyzing") {
        this.radarStartTime = performance.now();
      }
    } else if (kind === "searching") {
      if (terms && terms.length > 0) {
        const deduped: string[] = [];
        const seen = new Set<string>();
        for (const raw of terms) {
          if (typeof raw !== "string") continue;
          const cleaned = raw.trim();
          if (cleaned.length < 2) continue;
          const key = cleaned.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          deduped.push(cleaned);
        }
        this.highlightedTerms = deduped;
      }
      if (prevStage === "analyzing" && this.highlightedTerms.length > 0) {
        this.termStageEnteredAt = performance.now();
      }
    } else if (kind === "refining") {
      if (terms && terms.length > 0) {
        this.highlightedTerms = terms.map((t) => t.trim()).filter((t) => t.length >= 2);
      }
    } else if (kind === "translating") {
      this.highlightedTerms = [];
      this.termStageEnteredAt = 0;
    }

    this.scheduleFrame();
  }

  complete(): void {
    this.clearFinishTimer();
    this.flushNativeHighlightsNow();
    this.scheduleFrame();

    this.finishTimer = setTimeout(() => {
      this.finishTimer = null;
      // Sweep finished blocks even if rAF was paused in a background tab.
      for (const [id, entry] of this.tracked) {
        if (entry.state === "done-flash" || (entry.state === "failed" && !this.isCurrentSource(entry))) {
          this.removeBlock(id);
        }
      }
      // Failed marks and work started by another pass must survive this teardown.
      if (this.tracked.size === 0) {
        this.destroy();
      } else {
        this.scheduleFrame();
      }
    }, COMPLETE_TEARDOWN_MS);
  }

  destroy(): void {
    this.clearFinishTimer();
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    window.removeEventListener("scroll", this.onViewportChange, true);
    window.removeEventListener("resize", this.onViewportChange);
    if (this.retryClickAttached) {
      window.removeEventListener("click", this.onRetryClick);
      this.retryClickAttached = false;
    }

    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }

    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }

    const registry = getCssHighlightRegistry();
    if (registry) {
      for (const name of HIGHLIGHT_NAMES) {
        registry.delete(name);
      }
    }

    this.highlightStyleEl?.remove();
    this.highlightStyleEl = null;

    this.host?.remove();
    this.host = null;
    this.canvas = null;
    this.ctx = null;

    this.tracked.clear();
    this.containerToIds.clear();
    this.visibleContainers.clear();
    this.highlightsDirty = false;
    this.highlightedTerms = [];
    this.radarStartTime = 0;
    this.lastRadarScan = null;
    this.termStageEnteredAt = 0;
  }

  hasFailedBlocks(): boolean {
    for (const entry of this.tracked.values()) {
      if (entry.state === "failed" && this.isCurrentSource(entry)) return true;
    }
    return false;
  }

  private clearFinishTimer(): void {
    if (this.finishTimer) {
      clearTimeout(this.finishTimer);
      this.finishTimer = null;
    }
  }

  private ensureMounted(): void {
    if (this.useNativeHighlights && (!this.highlightStyleEl || !this.highlightStyleEl.isConnected)) {
      const style = document.createElement("style");
      style.setAttribute("data-youcanread-ui", "true");
      style.textContent = this.isDark
        ? `
          ::highlight(ycr-analyzing) { background-color: rgba(129, 140, 248, 0.10); }
          ::highlight(ycr-queued) { background-color: rgba(129, 140, 248, 0.08); }
          ::highlight(ycr-translating) { background-color: rgba(129, 140, 248, 0.14); }
          ::highlight(ycr-failed) { text-decoration: underline dotted rgba(248, 113, 113, 0.72); }
        `
        : `
          ::highlight(ycr-analyzing) { background-color: rgba(99, 102, 241, 0.07); }
          ::highlight(ycr-queued) { background-color: rgba(99, 102, 241, 0.06); }
          ::highlight(ycr-translating) { background-color: rgba(99, 102, 241, 0.11); }
          ::highlight(ycr-failed) { text-decoration: underline dotted rgba(220, 38, 38, 0.65); }
        `;
      (document.head || document.documentElement)?.appendChild(style);
      this.highlightStyleEl = style;
    }

    if (!this.observer && typeof IntersectionObserver !== "undefined") {
      this.observer = new IntersectionObserver(
        (entries) => {
          let changed = false;
          for (const entry of entries) {
            if (entry.isIntersecting) {
              if (!this.visibleContainers.has(entry.target)) {
                this.visibleContainers.add(entry.target);
                changed = true;
              }
            } else if (this.visibleContainers.delete(entry.target)) {
              changed = true;
            }
          }
          if (changed) {
            this.scheduleFrame();
          }
        },
        { rootMargin: "200px 0px" }
      );
    }

    if (this.host && this.host.isConnected) return;

    const host = document.createElement("div");
    host.setAttribute("data-youcanread-ui", "true");
    host.style.cssText =
      "all: initial; position: fixed; inset: 0; pointer-events: none; z-index: 2147483646; contain: layout style;";

    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      .layer {
        position: fixed;
        inset: 0;
        width: 100%;
        height: 100%;
        pointer-events: none;
        display: block;
      }
    `;

    const canvas = document.createElement("canvas");
    canvas.className = "layer";

    shadow.append(style, canvas);
    (document.documentElement || document.body)?.appendChild(host);

    this.host = host;
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");

    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(this.onViewportChange);
      this.resizeObserver.observe(canvas);
    }

    window.addEventListener("scroll", this.onViewportChange, { capture: true, passive: true });
    window.addEventListener("resize", this.onViewportChange, { passive: true });
  }

  private markHighlightsDirty(): void {
    this.highlightsDirty = true;
    if (this.highlightSyncScheduled) return;
    this.highlightSyncScheduled = true;
    queueMicrotask(() => {
      this.highlightSyncScheduled = false;
      if (!this.highlightsDirty) return;
      this.highlightsDirty = false;
      this.syncNativeHighlights();
    });
  }

  private flushNativeHighlightsNow(): void {
    this.highlightsDirty = false;
    this.syncNativeHighlights();
  }

  private syncNativeHighlights(): void {
    const registry = getCssHighlightRegistry();
    if (!registry) return;

    const buckets: Record<(typeof HIGHLIGHT_NAMES)[number], Range[]> = {
      "ycr-analyzing": [],
      "ycr-queued": [],
      "ycr-translating": [],
      "ycr-failed": []
    };

    for (const entry of this.tracked.values()) {
      if (entry.inShadowDom) continue;
      let bucketName: (typeof HIGHLIGHT_NAMES)[number] | null = null;
      // CSS ::highlight() always paints the full font ascent+descent box and cannot
      // trim to 1cap + baseline or draw gradients. When Canvas 2D is active, let the
      // canvas render analyzing/queued/translating uniformly and keep CSS highlights
      // for failed underlines (and as a fallback if Canvas 2D is unavailable).
      if (entry.state === "failed" && this.isCurrentSource(entry)) {
        bucketName = "ycr-failed";
      } else if (!this.ctx) {
        if (entry.state === "analyzing") bucketName = "ycr-analyzing";
        else if (entry.state === "queued") bucketName = "ycr-queued";
        else if (entry.state === "translating") bucketName = "ycr-translating";
      }
      if (!bucketName) continue;

      for (const node of entry.block.nodes) {
        if (!node.isConnected || !node.nodeValue || !node.nodeValue.trim()) continue;
        if (
          isTextNodeVisuallyHidden(node, {
            treatZeroOpacityAsHidden: true,
            checkAllAncestors: true
          })
        ) {
          continue;
        }
        try {
          const range = document.createRange();
          range.selectNodeContents(node);
          buckets[bucketName].push(range);
        } catch {
          // Ignore detached nodes
        }
      }
    }

    for (const name of HIGHLIGHT_NAMES) {
      const ranges = buckets[name];
      if (ranges.length > 0) {
        registry.set(name, createHighlight(ranges));
      } else {
        registry.delete(name);
      }
    }
  }

  private scheduleFrame(): void {
    if (this.rafId !== null) return;
    if (typeof requestAnimationFrame === "undefined") return;
    this.rafId = requestAnimationFrame((now) => {
      this.rafId = null;
      this.renderFrame(now);
    });
  }

  private getViewportMetrics(): CanvasViewportMetrics {
    const fallbackW = document.documentElement?.clientWidth || window.innerWidth || 1280;
    const fallbackH = document.documentElement?.clientHeight || window.innerHeight || 900;
    return computeCanvasViewportMetrics(
      this.canvas?.getBoundingClientRect(),
      fallbackW,
      fallbackH,
      window.devicePixelRatio || 1
    );
  }

  private renderFrame(now: number): void {
    if (this.highlightsDirty) {
      this.highlightsDirty = false;
      this.syncNativeHighlights();
    }

    const vp = this.getViewportMetrics();
    const vw = vp.cssWidth;
    const vh = vp.cssHeight;

    if (this.canvas && this.ctx) {
      if (this.canvas.width !== vp.pixelWidth || this.canvas.height !== vp.pixelHeight) {
        this.canvas.width = vp.pixelWidth;
        this.canvas.height = vp.pixelHeight;
      }
      this.ctx.setTransform(
        vp.scaleX,
        0,
        0,
        vp.scaleY,
        -vp.offsetX * vp.scaleX,
        -vp.offsetY * vp.scaleY
      );
      this.ctx.clearRect(vp.offsetX, vp.offsetY, vw, vh);
    }

    let needsContinuousAnim = false;
    const expiredDoneIds: string[] = [];
    const visibleAnalyzingBlocks: ExtractedTextBlock[] = [];

    for (const container of this.visibleContainers) {
      if (!container.isConnected) continue;
      const ids = this.containerToIds.get(container);
      if (!ids) continue;

      for (const id of ids) {
        const entry = this.tracked.get(id);
        if (!entry) continue;

        if (entry.state === "done-flash") {
          const elapsed = now - entry.stateChangedAt;
          if (elapsed >= DONE_FLASH_MS) {
            expiredDoneIds.push(id);
            continue;
          }
          needsContinuousAnim = true;
          const rects = measureBlockLineRects(entry.block, vw, vh);
          if (this.ctx && rects.length > 0) {
            const progress = elapsed / DONE_FLASH_MS;
            const alpha = (1 - progress) * (1 - progress) * (this.isDark ? 0.24 : 0.2);
            this.ctx.fillStyle = `rgba(34, 197, 94, ${alpha.toFixed(3)})`;
            for (const r of rects) {
              const box = getHighlighterBox(r);
              fillRoundedRect(this.ctx, box.x, box.y, box.w, box.h, box.radius);
            }
          }
          continue;
        }

        if (entry.state === "analyzing") {
          visibleAnalyzingBlocks.push(entry.block);
          continue;
        }

        if (entry.state === "translating") {
          needsContinuousAnim = true;
          const rects = measureBlockLineRects(entry.block, vw, vh);
          if (rects.length === 0) continue;

          if (this.ctx) {
            this.drawScanningLines(this.ctx, rects, now, entry.state);
          }
          continue;
        }

        if (entry.state === "queued") {
          if (this.ctx) {
            const rects = measureBlockLineRects(entry.block, vw, vh);
            if (rects.length === 0) continue;
            this.ctx.fillStyle = this.isDark
              ? "rgba(129, 140, 248, 0.095)"
              : "rgba(99, 102, 241, 0.065)";
            for (const r of rects) {
              const box = getHighlighterBox(r);
              fillRoundedRect(this.ctx, box.x, box.y, box.w, box.h, box.radius);
            }
          }
          continue;
        }

        if (
          entry.state === "failed" &&
          (!this.useNativeHighlights || entry.inShadowDom) &&
          this.isCurrentSource(entry)
        ) {
          const rects = measureBlockLineRects(entry.block, vw, vh);
          if (this.ctx && rects.length > 0) {
            this.ctx.save();
            this.ctx.strokeStyle = this.isDark
              ? "rgba(248, 113, 113, 0.72)"
              : "rgba(220, 38, 38, 0.65)";
            this.ctx.lineWidth = 1.5;
            this.ctx.setLineDash([2, 3]);
            for (const r of rects) {
              this.ctx.beginPath();
              this.ctx.moveTo(r.left, r.bottom - 1);
              this.ctx.lineTo(r.right, r.bottom - 1);
              this.ctx.stroke();
            }
            this.ctx.restore();
          }
        }
      }
    }

    // Stage 1 (radar scan + swept real-chunk borders) & Stage 2 (proper-noun highlight boxes)
    if (visibleAnalyzingBlocks.length > 0 && this.ctx) {
      const wantsTermBoxes =
        (this.stageKind === "searching" || this.stageKind === "refining") &&
        this.highlightedTerms.length > 0;
      const termRects = wantsTermBoxes
        ? measureTermHighlightRects(visibleAnalyzingBlocks, this.highlightedTerms, vw, vh, this.ctx)
        : [];

      if (termRects.length > 0) {
        // Brief cross-fade of the last light-strip frame when transitioning into term verification
        if (this.termStageEnteredAt > 0 && this.lastRadarScan && !this.isReducedMotion) {
          const fadeElapsed = now - this.termStageEnteredAt;
          if (fadeElapsed >= 0 && fadeElapsed < STAGE_CROSSFADE_MS) {
            const fadeFactor = 1 - fadeElapsed / STAGE_CROSSFADE_MS;
            const fadingScan: RadarScanState = {
              ...this.lastRadarScan,
              beamOpacity: this.lastRadarScan.beamOpacity * fadeFactor
            };
            this.paintRadarLightStrip(this.ctx, visibleAnalyzingBlocks, fadingScan, vw, vh);
          }
        }

        paintTermHighlightRects(this.ctx, termRects, now, this.isDark, this.isReducedMotion);
        if (!this.isReducedMotion) {
          needsContinuousAnim = true;
        }
      } else if (this.isReducedMotion) {
        for (const block of visibleAnalyzingBlocks) {
          const bounds = computeBlockBounds(measureBlockLineRects(block, vw, vh));
          if (bounds) {
            paintAnalyzedBlockOutline(this.ctx, bounds, 0.42, this.isDark);
          }
        }
      } else {
        needsContinuousAnim = true;
        const scan = computeRadarScanState(now - this.radarStartTime, vh);
        this.lastRadarScan = scan;
        this.paintRadarLightStrip(this.ctx, visibleAnalyzingBlocks, scan, vw, vh);
      }
    }

    for (const [id, entry] of this.tracked.entries()) {
      if (entry.state === "done-flash" && now - entry.stateChangedAt >= DONE_FLASH_MS) {
        expiredDoneIds.push(id);
      }
    }

    for (const id of expiredDoneIds) {
      this.removeBlock(id);
    }

    if (needsContinuousAnim) {
      this.scheduleFrame();
    }
  }

  private paintRadarLightStrip(
    ctx: CanvasRenderingContext2D,
    blocks: ExtractedTextBlock[],
    scan: RadarScanState,
    vw: number,
    vh: number
  ): void {
    const lightBand = computeRadarLightBand(scan, vh);
    if (lightBand.opacity > 0.01) {
      const brushes = createRadarLightBandBrushes(ctx, lightBand, this.isDark);
      for (const block of blocks) {
        // Coarse container pre-cull avoids Range creation for chunks outside the light band
        // (skipping display:contents or 0-sized wrappers so their text children are still measured).
        try {
          const cr = block.container.getBoundingClientRect();
          if (
            cr.width > 0 &&
            cr.height > 0 &&
            (cr.bottom + 12 < lightBand.bandTop || cr.top - 12 > lightBand.bandBottom)
          ) {
            continue;
          }
        } catch {
          // Ignore and measure normally
        }

        const bounds = computeBlockBounds(measureBlockLineRects(block, vw, vh));
        if (!bounds) continue;
        paintAnalyzedBlockOutline(ctx, bounds, brushes, this.isDark);
      }
    }
    paintRadarScanLine(ctx, vw, vh, scan.scanY, scan.beamOpacity, this.isDark);
  }

  private drawScanningLines(
    ctx: CanvasRenderingContext2D,
    rects: RectBox[],
    now: number,
    state: "analyzing" | "translating"
  ): void {
    paintScanningLineRects(ctx, rects, now, {
      state,
      isDark: this.isDark,
      useNativeHighlights: false,
      stageKind: this.stageKind
    });
  }
}
