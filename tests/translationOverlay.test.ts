import { describe, expect, it } from "bun:test";
import { splitBlockIntoSingleNodeBlocks, type ExtractedTextBlock } from "../src/content/domExtractor.js";
import {
  alignRectToCapBaseline,
  clipRect,
  computeBlockBounds,
  computeBlockSweepIntensity,
  computeCanvasViewportMetrics,
  computeRadarLightBand,
  computeRadarScanState,
  createRadarLightBandBrushes,
  DEFAULT_FONT_LINE_METRICS,
  findTermOccurrencesInText,
  measureFontLineMetrics,
  mergeLineRects,
  paintAnalyzedBlockOutline,
  paintRadarScanLine,
  paintScanningLineRects,
  paintTermHighlightRects,
  type RectBox
} from "../src/content/translationOverlay.js";

function rect(left: number, top: number, width: number, height: number): RectBox {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

describe("translationOverlay geometry & fallback decomposition", () => {
  it("merges inline client rects on the same line and keeps distinct lines separate", () => {
    const line1PartA = rect(20, 100, 80, 20);
    const line1Bold = rect(102, 99, 60, 22);
    const line1PartB = rect(164, 100, 90, 20);
    const line2 = rect(20, 126, 210, 20);

    const merged = mergeLineRects([line1PartB, line2, line1PartA, line1Bold]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual({
      left: 20,
      top: 99,
      right: 254,
      bottom: 121,
      width: 234,
      height: 22
    });
    expect(merged[1]).toEqual(line2);
  });

  it("clips line rects against ancestor overflow containers and culls out-of-bounds rects", () => {
    const clip = rect(50, 80, 300, 200);
    const partial = clipRect(rect(30, 90, 100, 20), clip);
    expect(partial).toEqual({
      left: 50,
      top: 90,
      right: 130,
      bottom: 110,
      width: 80,
      height: 20
    });

    expect(clipRect(rect(30, 10, 100, 20), clip)).toBeNull();
  });

  it("decomposes a slot-failed inline block into safe single-node fallback blocks", () => {
    const n0 = { nodeValue: "Defeat " } as unknown as Text;
    const n1 = { nodeValue: "Malenia" } as unknown as Text;
    const n2 = { nodeValue: " 123 " } as unknown as Text;
    const n3 = { nodeValue: " before phase two." } as unknown as Text;

    const multiBlock: ExtractedTextBlock = {
      id: "init_5",
      container: {} as Element,
      nodes: [n0, n1, n2, n3],
      serializedText: "<t0>Defeat </t0><t1>Malenia</t1><t2> 123 </t2><t3> before phase two.</t3>",
      plainText: "Defeat Malenia 123 before phase two.",
      role: "paragraph",
      hasSlots: true,
      slotCount: 4
    };

    const singles = splitBlockIntoSingleNodeBlocks(multiBlock, "zh-CN");
    // Pure number node "123" is automatically filtered out
    expect(singles.map((s) => s.serializedText)).toEqual([
      "Defeat",
      "Malenia",
      "before phase two."
    ]);
    expect(singles.every((s) => !s.hasSlots && s.slotCount === 1)).toBe(true);
  });

  it("renders translating lines with a blue-purple AI gradient and no left vertical bar", () => {
    for (const isDark of [false, true]) {
      const gradients: Array<{ x0: number; x1: number; stops: Array<[number, string]> }> = [];
      const filledPaths: Array<{ minX: number; maxX: number; style: unknown }> = [];
      let currentXs: number[] = [];
      let currentStyle: unknown = null;

      const ctx = {
        get fillStyle() {
          return currentStyle;
        },
        set fillStyle(val: unknown) {
          currentStyle = val;
        },
        createLinearGradient(x0: number, _y0: number, x1: number, _y1: number) {
          const entry = { x0, x1, stops: [] as Array<[number, string]> };
          gradients.push(entry);
          return {
            addColorStop(offset: number, color: string) {
              entry.stops.push([offset, color]);
            }
          };
        },
        beginPath() {
          currentXs = [];
        },
        moveTo(x: number) {
          currentXs.push(x);
        },
        arcTo(x1: number, _y1: number, x2: number) {
          currentXs.push(x1, x2);
        },
        closePath() {},
        fill() {
          filledPaths.push({
            minX: Math.min(...currentXs),
            maxX: Math.max(...currentXs),
            style: currentStyle
          });
        }
      } as unknown as CanvasRenderingContext2D;

      const line = rect(40, 100, 200, 20);
      paintScanningLineRects(ctx, [line], 320, {
        state: "translating",
        isDark,
        useNativeHighlights: true,
        stageKind: "translating"
      });

      // Exactly 2 fills: full-line blue->indigo->purple gradient base + shimmer sweep (no left tick)
      expect(filledPaths).toHaveLength(2);
      expect(gradients).toHaveLength(2);

      const expectedPadX = Math.max(1.5, Math.min(3.5, line.height * 0.14));
      for (const path of filledPaths) {
        expect(path.minX).toBeCloseTo(line.left - expectedPadX, 4);
        expect(path.maxX).toBeCloseTo(line.right + expectedPadX, 4);
      }

      // Base gradient spans the full padded line and transitions blue -> indigo -> purple
      const baseGrad = gradients[0]!;
      expect(baseGrad.x0).toBeCloseTo(line.left - expectedPadX, 4);
      expect(baseGrad.x1).toBeCloseTo(line.right + expectedPadX, 4);
      expect(baseGrad.stops.map((s) => s[0])).toEqual([0, 0.5, 1]);
      expect(baseGrad.stops[0]![1]).toContain(isDark ? "96, 165, 250" : "59, 130, 246");
      expect(baseGrad.stops[1]![1]).toContain(isDark ? "129, 140, 248" : "99, 102, 241");
      expect(baseGrad.stops[2]![1]).toContain(isDark ? "192, 132, 252" : "147, 51, 234");

      // Shimmer sweep transitions blue -> violet -> purple
      const sweepGrad = gradients[1]!;
      expect(sweepGrad.stops[1]![1]).toContain(isDark ? "96, 165, 250" : "59, 130, 246");
      expect(sweepGrad.stops[2]![1]).toContain(isDark ? "167, 139, 250" : "124, 58, 237");
      expect(sweepGrad.stops[3]![1]).toContain(isDark ? "192, 132, 252" : "168, 85, 247");
    }
  });

  it("aligns highlight rects to alphabetic baseline with 1cap height plus balanced highlighter margins", () => {
    // Realistic Windows Segoe UI 16px metrics: ascent 17.2, descent 4.1 (box 21.3), cap 'H' 11.2
    const segoeMetrics = {
      ascentRatio: 17.2 / 21.3,
      capToBoxRatio: 11.2 / 21.3
    };
    const raw = rect(20, 100, 180, 21.3);

    const latin = alignRectToCapBaseline(raw, segoeMetrics, false);
    const baselineY = raw.top + 17.2;
    expect(latin.left).toBe(20);
    expect(latin.right).toBe(200);
    // Top clears 1cap by +0.12cap; bottom extends +0.16cap below baseline
    expect(latin.top).toBeCloseTo(baselineY - 11.2 * 1.12, 3);
    expect(latin.bottom).toBeCloseTo(baselineY + 11.2 * 0.16, 3);
    expect(latin.height).toBeCloseTo(11.2 * 1.28, 3);
    expect(latin.height).toBeLessThan(raw.height);

    // CJK text gets slightly fuller vertical breathing room while staying inside raw bounds
    const cjk = alignRectToCapBaseline(raw, segoeMetrics, true);
    expect(cjk.top).toBeLessThan(latin.top);
    expect(cjk.bottom).toBeGreaterThan(latin.bottom);
    expect(cjk.top).toBeGreaterThanOrEqual(raw.top);
    expect(cjk.bottom).toBeLessThanOrEqual(raw.bottom);
  });

  it("measures real font ascent/cap ratios from Canvas measureText and skips vertical writing modes", () => {
    const prevGetComputedStyle = globalThis.getComputedStyle;
    const styleMap = new WeakMap<object, Record<string, string>>();
    (globalThis as unknown as { getComputedStyle: (el: object) => Record<string, string> }).getComputedStyle =
      (el) => styleMap.get(el) ?? {};

    try {
      const latinEl = {};
      styleMap.set(latinEl, {
        fontStyle: "normal",
        fontWeight: "600",
        fontSize: "16px",
        fontFamily: '"Segoe UI", sans-serif',
        writingMode: "horizontal-tb"
      });

      const verticalEl = {};
      styleMap.set(verticalEl, {
        fontStyle: "normal",
        fontWeight: "400",
        fontSize: "16px",
        fontFamily: "serif",
        writingMode: "vertical-rl"
      });

      let observedFont = "";
      const mockCtx = {
        textBaseline: "alphabetic",
        set font(v: string) {
          observedFont = v;
        },
        get font() {
          return observedFont;
        },
        measureText: (ch: string) => {
          expect(ch).toBe("H");
          return {
            fontBoundingBoxAscent: 17.2,
            fontBoundingBoxDescent: 4.1,
            actualBoundingBoxAscent: 11.2
          };
        }
      } as unknown as CanvasRenderingContext2D;

      const measured = measureFontLineMetrics(latinEl as Element, mockCtx);
      expect(observedFont).toBe('normal 600 16px "Segoe UI", sans-serif');
      expect(measured).not.toBeNull();
      expect(measured!.ascentRatio).toBeCloseTo(17.2 / 21.3, 4);
      expect(measured!.capToBoxRatio).toBeCloseTo(11.2 / 21.3, 4);

      expect(measureFontLineMetrics(verticalEl as Element, mockCtx)).toBeNull();
      expect(measureFontLineMetrics(latinEl as Element, null)).toEqual(DEFAULT_FONT_LINE_METRICS);
    } finally {
      globalThis.getComputedStyle = prevGetComputedStyle;
    }
  });

  it("computes tight chunk bounds from measured text line rects", () => {
    expect(computeBlockBounds([])).toBeNull();

    const bounds = computeBlockBounds([
      rect(40, 120, 300, 18),
      rect(40, 144, 240, 18),
      rect(64, 168, 120, 18)
    ]);
    expect(bounds).toEqual({
      left: 40,
      top: 120,
      right: 340,
      bottom: 186,
      width: 300,
      height: 66
    });
  });

  it("finds non-overlapping proper-noun matches with ASCII word boundaries and CJK support", () => {
    const text = "Protocol notes: Malenia inflicts Scarlet Rot (not rotisserie). マレニアの腐敗。";
    const spans = findTermOccurrencesInText(text, ["Rot", "Scarlet Rot", "malenia", "マレニア"]);

    expect(spans.map((s) => text.slice(s.start, s.end))).toEqual([
      "Malenia",
      "Scarlet Rot",
      "マレニア"
    ]);
    // "Protocol" and "rotisserie" must NOT match "Rot"
    expect(spans.some((s) => text.slice(s.start, s.end).toLowerCase() === "rot")).toBe(false);
  });

  it("illuminates chunks only inside the passing light strip and fades cleanly to zero behind it", () => {
    const vh = 800;
    const block = rect(60, 300, 420, 60);

    // Before light strip reaches block: completely unlit
    const beforeScan = computeRadarScanState(180, vh);
    const beforeBand = computeRadarLightBand(beforeScan, vh);
    expect(beforeBand.bandBottom).toBeLessThan(block.top);
    expect(computeBlockSweepIntensity(block, beforeScan, vh)).toBe(0);

    // While light strip intersects block: peak illumination
    const duringScan = computeRadarScanState(720, vh);
    expect(duringScan.scanY).toBeGreaterThanOrEqual(block.top);
    expect(duringScan.scanY).toBeLessThanOrEqual(block.bottom);
    expect(computeBlockSweepIntensity(block, duringScan, vh)).toBeGreaterThan(0.9);

    // Inside trailing tail just behind beam: partial smooth falloff
    const tailScan = computeRadarScanState(960, vh);
    const tailIntensity = computeBlockSweepIntensity(block, tailScan, vh);
    expect(tailIntensity).toBeGreaterThan(0.05);
    expect(tailIntensity).toBeLessThan(0.8);

    // Once trailing edge clears the block: returns completely to 0
    const passedScan = computeRadarScanState(1450, vh);
    expect(computeBlockSweepIntensity(block, passedScan, vh)).toBe(0);
  });

  it("paints blue-purple radar beam, localized light-strip chunk outlines, and term highlight boxes", () => {
    const createMockCtx = () => {
      const fills: number[] = [];
      const strokes: number[] = [];
      const fillRects: Array<[number, number, number, number]> = [];
      const gradients: Array<{ coords: [number, number, number, number]; stops: Array<[number, string]> }> = [];
      let clipped = 0;

      const ctx = {
        fillStyle: null as unknown,
        strokeStyle: null as unknown,
        lineWidth: 1,
        shadowColor: "",
        shadowBlur: 0,
        save() {},
        restore() {},
        beginPath() {},
        moveTo() {},
        arcTo() {},
        closePath() {},
        clip() {
          clipped++;
        },
        fill() {
          fills.push(1);
        },
        stroke() {
          strokes.push(this.lineWidth);
        },
        fillRect(x: number, y: number, w: number, h: number) {
          fillRects.push([x, y, w, h]);
        },
        createLinearGradient(x0: number, y0: number, x1: number, y1: number) {
          const entry = {
            coords: [x0, y0, x1, y1] as [number, number, number, number],
            stops: [] as Array<[number, string]>
          };
          gradients.push(entry);
          return {
            addColorStop(offset: number, color: string) {
              entry.stops.push([offset, color]);
            }
          };
        }
      } as unknown as CanvasRenderingContext2D;

      return { ctx, fills, strokes, fillRects, gradients, getClipped: () => clipped };
    };

    // 1. Radar beam paints trailing wash + laser line + bright core
    const radarMock = createMockCtx();
    paintRadarScanLine(radarMock.ctx, 1200, 800, 320, 1, false);
    expect(radarMock.fillRects).toHaveLength(3);
    expect(radarMock.gradients[1]!.stops.some(([, c]) => c.includes("59, 130, 246"))).toBe(true);
    expect(radarMock.gradients[1]!.stops.some(([, c]) => c.includes("168, 85, 247"))).toBe(true);

    // 2. Shared light-strip brushes illuminate intersecting chunks locally and cull far chunks
    const lightMock = createMockCtx();
    const band = computeRadarLightBand({ scanY: 260, beamOpacity: 1, cycleIndex: 0 }, 800);
    const brushes = createRadarLightBandBrushes(lightMock.ctx, band, false);
    // Vertical viewport gradients fade to transparent at both ends
    expect(lightMock.gradients).toHaveLength(3);
    expect(lightMock.gradients[1]!.coords[0]).toBe(0);
    expect(lightMock.gradients[1]!.coords[2]).toBe(0);
    expect(lightMock.gradients[1]!.stops[0]![1]).toContain(", 0)");
    expect(lightMock.gradients[1]!.stops.at(-1)![1]).toContain(", 0)");

    // Block far below the light strip is culled completely
    paintAnalyzedBlockOutline(lightMock.ctx, rect(40, 520, 300, 120), brushes, false);
    expect(lightMock.fills).toHaveLength(0);
    expect(lightMock.strokes).toHaveLength(0);

    // Tall block intersected mid-way by scanY=260 paints localized fill + primary & specular strokes
    paintAnalyzedBlockOutline(lightMock.ctx, rect(40, 180, 300, 220), brushes, false);
    expect(lightMock.fills).toHaveLength(1);
    expect(lightMock.strokes).toHaveLength(2);

    // 3. Static reduced-motion fallback paints uniform blue-purple outline
    const outlineMock = createMockCtx();
    paintAnalyzedBlockOutline(outlineMock.ctx, rect(40, 100, 300, 48), 0.42, false);
    expect(outlineMock.fills).toHaveLength(1);
    expect(outlineMock.strokes).toHaveLength(1);
    expect(outlineMock.gradients[1]!.stops[0]![1]).toContain("59, 130, 246");
    expect(outlineMock.gradients[1]!.stops[2]![1]).toContain("147, 51, 234");

    // 3. Term highlight boxes paint fill + clipped sheen + glowing border (and skip sheen in reduced motion)
    const termAnim = createMockCtx();
    paintTermHighlightRects(termAnim.ctx, [rect(100, 200, 74, 18)], 500, false, false);
    expect(termAnim.fills).toHaveLength(1);
    expect(termAnim.strokes).toHaveLength(1);
    expect(termAnim.getClipped()).toBe(1);
    expect(termAnim.fillRects).toHaveLength(1);

    const termReduced = createMockCtx();
    paintTermHighlightRects(termReduced.ctx, [rect(100, 200, 74, 18)], 500, true, true);
    expect(termReduced.fills).toHaveLength(1);
    expect(termReduced.strokes).toHaveLength(1);
    expect(termReduced.getClipped()).toBe(0);
    expect(termReduced.fillRects).toHaveLength(0);
  });

  it("matches canvas backing size and scale to actual CSS rect to avoid scrollbar-gutter drift", () => {
    // Anthropic-style page: window.innerWidth=1574 includes 15px scrollbar, but canvas box is 1559px wide
    const vp = computeCanvasViewportMetrics(
      { left: 0, top: 0, width: 1559, height: 840 },
      1574,
      840,
      1.25
    );
    expect(vp.cssWidth).toBe(1559);
    expect(vp.cssHeight).toBe(840);
    expect(vp.pixelWidth).toBe(1949); // Math.round(1559 * 1.25)
    expect(vp.pixelHeight).toBe(1050);
    // Drawing at x=1350 CSS px must map back to exact CSS x=1350 after canvas scaling
    const drawnPx = (1350 - vp.offsetX) * vp.scaleX;
    const renderedCssX = vp.offsetX + (drawnPx / vp.pixelWidth) * vp.cssWidth;
    expect(renderedCssX).toBeCloseTo(1350, 6);

    // Non-zero canvas offset (e.g. transformed documentElement) preserves 1:1 coordinate alignment
    const offsetVp = computeCanvasViewportMetrics(
      { left: 12, top: 8, width: 1200, height: 700 },
      1280,
      720,
      1.5
    );
    const xOnCanvas = (900 - offsetVp.offsetX) * offsetVp.scaleX;
    expect(offsetVp.offsetX + (xOnCanvas / offsetVp.pixelWidth) * offsetVp.cssWidth).toBeCloseTo(900, 6);

    // Graceful fallback when canvas rect is unavailable or zero-sized
    const fallbackVp = computeCanvasViewportMetrics({ left: 0, top: 0, width: 0, height: 0 }, 1440, 900, 2);
    expect(fallbackVp.cssWidth).toBe(1440);
    expect(fallbackVp.pixelWidth).toBe(2880);
  });
});
