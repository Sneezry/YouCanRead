import type { ContextProgressStage } from "../shared/types.js";
import type { ExtractedTextBlock } from "./domExtractor.js";
import {
  clipRect,
  computeComposedNodeClipBounds,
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
}

interface HighlightRegistryLike {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

const DONE_FLASH_MS = 420;
const COMPLETE_TEARDOWN_MS = 560;
const MAX_FONT_METRICS_CACHE = 256;
const HIGHLIGHT_NAMES = [
  "ycr-analyzing",
  "ycr-queued",
  "ycr-translating",
  "ycr-failed"
] as const;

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

export function measureBlockLineRects(
  block: ExtractedTextBlock,
  viewportWidth: number,
  viewportHeight: number,
  measureCtx?: CanvasRenderingContext2D | null
): RectBox[] {
  if (!block.container.isConnected) return [];

  const rawRects: RectBox[] = [];
  // Memoize clip bounds per (parentElement, assignedSlot) and font metrics per parentElement
  // within a block so multi-node paragraphs share lookups while respecting inline styling.
  const clipCache = new Map<Element | null, Map<Element | null, RectBox | null>>();
  const fontCache = new Map<Element | null, FontLineMetrics | null>();

  for (const node of block.nodes) {
    if (!node.isConnected || !node.nodeValue || !node.nodeValue.trim()) continue;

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
        const aligned = metrics ? alignRectToCapBaseline(rawBox, metrics, hasCjk) : rawBox;
        const clipped = clipRect(aligned, clip);
        if (clipped && clipped.width >= 2 && clipped.height >= 2) {
          rawRects.push(clipped);
        }
      }
    } catch {
      // Ignore detached or cross-document range errors
    }
  }

  return mergeLineRects(rawRects);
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

function fillRoundedRect(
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
  ctx.fill();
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
 * Textual progress status is reported via Chrome's native progress notifications instead
 * of injecting progress banners or chips into the page.
 */
export class TranslationOverlay {
  private tracked = new Map<string, TrackedBlock>();
  private containerToIds = new Map<Element, Set<string>>();
  private visibleContainers = new Set<Element>();
  private observer: IntersectionObserver | null = null;

  private host: HTMLDivElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private highlightStyleEl: HTMLStyleElement | null = null;

  private rafId: number | null = null;
  private finishTimer: ReturnType<typeof setTimeout> | null = null;
  private highlightsDirty = false;
  private highlightSyncScheduled = false;
  private isDark = false;
  private useNativeHighlights = false;

  private stageKind: ContextProgressStage | "translating" = "analyzing";

  private readonly onViewportChange = () => {
    this.scheduleFrame();
  };

  startSession(blocks: ExtractedTextBlock[]): void {
    this.clearFinishTimer();
    clearFontMetricsCache();
    this.isDark = detectDarkPage();
    this.useNativeHighlights = getCssHighlightRegistry() !== null;
    this.stageKind = "analyzing";

    this.ensureMounted();
    this.addBlocks(blocks, "analyzing");
    this.scheduleFrame();
  }

  addBlocks(blocks: ExtractedTextBlock[], initialState: OverlayBlockState): void {
    if (blocks.length === 0) return;
    this.clearFinishTimer();
    this.isDark = detectDarkPage();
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
        inShadowDom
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
  }

  setStage(kind: ContextProgressStage | "translating"): void {
    this.stageKind = kind;
    this.scheduleFrame();
  }

  complete(): void {
    this.clearFinishTimer();
    this.flushNativeHighlightsNow();
    this.scheduleFrame();

    this.finishTimer = setTimeout(() => {
      this.finishTimer = null;
      // Sweep any done-flash blocks that expired while rAF was paused (e.g. background tab)
      for (const [id, entry] of Array.from(this.tracked.entries())) {
        if (entry.state === "done-flash") {
          this.removeBlock(id);
        }
      }
      // Keep failed highlights visible (if any), otherwise tear down cleanly
      if (!this.hasFailedBlocks()) {
        this.destroy();
      } else {
        this.flushNativeHighlightsNow();
        this.stopAnimationLoopIfIdle();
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

    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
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
  }

  private hasFailedBlocks(): boolean {
    for (const entry of this.tracked.values()) {
      if (entry.state === "failed") return true;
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
          ::highlight(ycr-analyzing) { background-color: rgba(96, 165, 250, 0.10); }
          ::highlight(ycr-queued) { background-color: rgba(96, 165, 250, 0.08); }
          ::highlight(ycr-translating) { background-color: rgba(129, 140, 248, 0.14); }
          ::highlight(ycr-failed) { text-decoration: underline dotted rgba(248, 113, 113, 0.72); }
        `
        : `
          ::highlight(ycr-analyzing) { background-color: rgba(37, 99, 235, 0.07); }
          ::highlight(ycr-queued) { background-color: rgba(37, 99, 235, 0.06); }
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
      "all: initial; position: fixed; inset: 0; width: 100vw; height: 100vh; pointer-events: none; z-index: 2147483646; contain: layout style;";

    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      .layer {
        position: fixed;
        inset: 0;
        width: 100vw;
        height: 100vh;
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
      if (entry.state === "failed") {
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

  private stopAnimationLoopIfIdle(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private renderFrame(now: number): void {
    if (this.highlightsDirty) {
      this.highlightsDirty = false;
      this.syncNativeHighlights();
    }

    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 900;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    if (this.canvas && this.ctx) {
      const targetW = Math.max(1, Math.round(vw * dpr));
      const targetH = Math.max(1, Math.round(vh * dpr));
      if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
        this.canvas.width = targetW;
        this.canvas.height = targetH;
      }
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.ctx.clearRect(0, 0, vw, vh);
    }

    let needsContinuousAnim = false;
    const expiredDoneIds: string[] = [];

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

        if (entry.state === "translating" || entry.state === "analyzing") {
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
              ? "rgba(96, 165, 250, 0.105)"
              : "rgba(37, 99, 235, 0.075)";
            for (const r of rects) {
              const box = getHighlighterBox(r);
              fillRoundedRect(this.ctx, box.x, box.y, box.w, box.h, box.radius);
            }
          }
          continue;
        }

        if (entry.state === "failed" && (!this.useNativeHighlights || entry.inShadowDom)) {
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
