import { describe, expect, it } from "bun:test";
import { splitBlockIntoSingleNodeBlocks, type ExtractedTextBlock } from "../src/content/domExtractor.js";
import {
  alignRectToCapBaseline,
  clipRect,
  DEFAULT_FONT_LINE_METRICS,
  measureFontLineMetrics,
  mergeLineRects,
  paintScanningLineRects,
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
});
