import { describe, expect, it } from "bun:test";
import { extractTranslatableContent, type ExtractedTextBlock } from "../src/content/domExtractor.js";
import {
  computeComposedNodeClipBounds,
  isElementVisuallyHidden,
  isZeroAreaClip,
  isZeroAreaClipPath
} from "../src/content/domVisibility.js";
import { measureBlockLineRects } from "../src/content/translationOverlay.js";

type StylePatch = Partial<
  Record<
    | "display"
    | "visibility"
    | "contentVisibility"
    | "opacity"
    | "pointerEvents"
    | "position"
    | "clip"
    | "clipPath"
    | "overflowX"
    | "overflowY"
    | "contain"
    | "width"
    | "height"
    | "maxWidth"
    | "maxHeight"
    | "paddingLeft"
    | "paddingRight"
    | "paddingTop"
    | "paddingBottom"
    | "boxSizing"
    | "left"
    | "right"
    | "top"
    | "textIndent"
    | "whiteSpace"
    | "fontSize"
    | "fontFamily"
    | "transform"
    | "filter"
    | "perspective"
    | "backdropFilter"
    | "zIndex",
    string
  >
>;

interface MockRect {
  left: number;
  top: number;
  width: number;
  height: number;
  right?: number;
  bottom?: number;
}

interface MockNode {
  nodeType: number;
  parentNode: MockNode | null;
  parentElement: MockElement | null;
  firstChild: MockNode | null;
  nextSibling: MockNode | null;
  readonly firstElementChild?: MockElement | null;
  readonly nextElementSibling?: MockElement | null;
  isConnected: boolean;
  assignedSlot: MockElement | null;
}

interface MockText extends MockNode {
  nodeType: 3;
  nodeValue: string;
}

interface MockShadowRoot extends MockNode {
  nodeType: 11;
  host: MockElement;
}

interface MockElement extends MockNode {
  nodeType: 1;
  tagName: string;
  className: string;
  classList: { contains: (cls: string) => boolean };
  attrs: Record<string, string>;
  style: StylePatch;
  rect: MockRect;
  shadowRoot: MockShadowRoot | null;
  ownerDocument: {
    documentElement: { getBoundingClientRect: () => Required<MockRect> };
    defaultView: { getComputedStyle: (el: MockElement) => CSSStyleDeclaration };
  };
  textContent: string;
  placeholder?: string;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  closest: (selector: string) => MockElement | null;
  getBoundingClientRect: () => Required<MockRect>;
  checkVisibility?: (opts?: {
    opacityProperty?: boolean;
    visibilityProperty?: boolean;
    contentVisibilityAuto?: boolean;
  }) => boolean;
}

function fullRect(r: MockRect): Required<MockRect> {
  return {
    left: r.left,
    top: r.top,
    width: r.width,
    height: r.height,
    right: r.right ?? r.left + r.width,
    bottom: r.bottom ?? r.top + r.height
  };
}

function createMockDoc() {
  const defaultStyle: Record<string, string> = {
    display: "block",
    visibility: "visible",
    contentVisibility: "visible",
    opacity: "1",
    pointerEvents: "auto",
    position: "static",
    clip: "auto",
    clipPath: "none",
    overflowX: "visible",
    overflowY: "visible",
    contain: "none",
    width: "auto",
    height: "auto",
    maxWidth: "none",
    maxHeight: "none",
    paddingLeft: "0px",
    paddingRight: "0px",
    paddingTop: "0px",
    paddingBottom: "0px",
    boxSizing: "content-box",
    left: "auto",
    right: "auto",
    top: "auto",
    textIndent: "0px",
    whiteSpace: "normal",
    fontSize: "16px",
    fontFamily: "sans-serif",
    transform: "none",
    filter: "none",
    perspective: "none",
    backdropFilter: "none",
    zIndex: "auto"
  };

  const doc = {
    documentElement: {
      getBoundingClientRect: () => fullRect({ left: 0, top: 0, width: 1280, height: 900 })
    },
    defaultView: {
      getComputedStyle: (el: MockElement) =>
        ({ ...defaultStyle, ...el.style }) as unknown as CSSStyleDeclaration
    }
  };

  function el(
    tagName: string,
    opts: {
      style?: StylePatch;
      rect?: MockRect;
      attrs?: Record<string, string>;
      className?: string;
      checkVisibility?: MockElement["checkVisibility"];
      placeholder?: string;
    } = {},
    children: Array<MockElement | MockText | string> = []
  ): MockElement {
    const attrs = opts.attrs ?? {};
    const className = opts.className ?? "";
    const classes = new Set(className.split(/\s+/).filter(Boolean));
    const element: MockElement = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      className,
      classList: { contains: (c) => classes.has(c) },
      attrs,
      style: opts.style ?? {},
      rect: opts.rect ?? { left: 0, top: 0, width: 300, height: 24 },
      parentNode: null,
      parentElement: null,
      firstChild: null,
      nextSibling: null,
      get firstElementChild(): MockElement | null {
        for (let c = this.firstChild; c; c = c.nextSibling) {
          if (c.nodeType === 1) return c as MockElement;
        }
        return null;
      },
      get nextElementSibling(): MockElement | null {
        for (let c = this.nextSibling; c; c = c.nextSibling) {
          if (c.nodeType === 1) return c as MockElement;
        }
        return null;
      },
      isConnected: true,
      assignedSlot: null,
      shadowRoot: null,
      ownerDocument: doc,
      textContent: "",
      placeholder: opts.placeholder,
      getAttribute: (name) => (name in attrs ? attrs[name]! : null),
      hasAttribute: (name) => name in attrs,
      closest: () => null,
      getBoundingClientRect: () => fullRect(element.rect),
      checkVisibility: opts.checkVisibility
    };

    appendChildren(element, children);
    return element;
  }

  function text(value: string, assignedSlot: MockElement | null = null): MockText {
    return {
      nodeType: 3,
      nodeValue: value,
      parentNode: null,
      parentElement: null,
      firstChild: null,
      nextSibling: null,
      isConnected: true,
      assignedSlot
    };
  }

  function appendChildren(parent: MockElement | MockShadowRoot, children: Array<MockElement | MockText | string>) {
    let prev: MockNode | null = parent.firstChild;
    while (prev && prev.nextSibling) prev = prev.nextSibling;

    for (const raw of children) {
      const child: MockNode = typeof raw === "string" ? text(raw) : raw;
      child.parentNode = parent;
      child.parentElement = parent.nodeType === 1 ? (parent as MockElement) : null;
      if (!parent.firstChild) {
        parent.firstChild = child;
      } else if (prev) {
        prev.nextSibling = child;
      }
      prev = child;
    }
    if (parent.nodeType === 1) {
      const elParent = parent as MockElement;
      const parts: string[] = [];
      for (let c = elParent.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) parts.push((c as MockText).nodeValue);
        else if (c.nodeType === 1) parts.push((c as MockElement).textContent);
      }
      elParent.textContent = parts.join("");
    }
  }

  function attachShadow(host: MockElement, children: Array<MockElement | MockText | string>): MockShadowRoot {
    const sr: MockShadowRoot = {
      nodeType: 11,
      host,
      parentNode: null,
      parentElement: null,
      firstChild: null,
      nextSibling: null,
      isConnected: true,
      assignedSlot: null
    };
    appendChildren(sr, children);
    host.shadowRoot = sr;
    return sr;
  }

  return { el, text, appendChildren, attachShadow };
}

describe("domVisibility & invisible content filtering", () => {
  it("detects collapsed clip and clip-path shapes accurately", () => {
    expect(isZeroAreaClip("rect(0px, 0px, 0px, 0px)")).toBe(true);
    expect(isZeroAreaClip("rect(1px 1px 1px 1px)")).toBe(true);
    expect(isZeroAreaClip("rect(0px, auto, 0px, auto)")).toBe(true);
    expect(isZeroAreaClip("rect(0px, 200px, 40px, 0px)")).toBe(false);
    expect(isZeroAreaClip("auto")).toBe(false);

    expect(isZeroAreaClipPath("inset(50%)")).toBe(true);
    expect(isZeroAreaClipPath("inset(100%)")).toBe(true);
    expect(isZeroAreaClipPath("inset(50% 0px)")).toBe(true);
    expect(isZeroAreaClipPath("circle(0px at 50% 50%)")).toBe(true);
    expect(isZeroAreaClipPath("ellipse(0px 50px)")).toBe(true);
    expect(isZeroAreaClipPath("polygon(0px 0px, 0px 0px, 0px 0px)")).toBe(true);
    expect(isZeroAreaClipPath("inset(10px)", { width: 200, height: 40 })).toBe(false);
    expect(isZeroAreaClipPath("inset(20px)", { width: 200, height: 40 })).toBe(true);
  });

  it("skips .sr-only, clip-path: inset(50%), and Reddit <faceplate-screen-reader-content> slotted text", () => {
    const d = createMockDoc();

    const srOnly = d.el(
      "span",
      {
        style: {
          position: "absolute",
          width: "1px",
          height: "1px",
          overflowX: "hidden",
          overflowY: "hidden",
          clip: "rect(0px, 0px, 0px, 0px)",
          whiteSpace: "nowrap"
        },
        rect: { left: 16, top: 20, width: 1, height: 1 }
      },
      ["Go to wallstreetbets"]
    );

    const clipPathHidden = d.el(
      "span",
      {
        style: {
          clipPath: "inset(50%)",
          display: "inline-block"
        },
        rect: { left: 16, top: 40, width: 180, height: 20 }
      },
      ["Hidden via modern clip-path"]
    );

    // Reddit's exact Shadow DOM screen-reader pattern:
    // host is normal inline, ShadowRoot wraps <slot> inside .sr-only
    const slot = d.el("slot", { style: { display: "contents" } });
    const shadowSrWrapper = d.el(
      "span",
      {
        style: {
          position: "absolute",
          width: "1px",
          height: "1px",
          overflowX: "hidden",
          overflowY: "hidden",
          clip: "rect(0px, 0px, 0px, 0px)"
        },
        rect: { left: 10, top: 10, width: 1, height: 1 }
      },
      [slot]
    );
    const slottedHiddenText = d.text("BTC tanks 14 percent duplicate full post link", slot);
    const slottedHiddenSpan = d.el("span", { style: { display: "inline" } }, ["Duplicate aria label"]);
    slottedHiddenSpan.assignedSlot = slot;
    const faceplateSr = d.el(
      "faceplate-screen-reader-content",
      { style: { display: "inline" }, rect: { left: 10, top: 10, width: 0, height: 0 } },
      [slottedHiddenText, slottedHiddenSpan]
    );
    d.attachShadow(faceplateSr, [shadowSrWrapper]);

    // Unslotted light-DOM child of an open shadow host
    const unslottedText = d.text("Unslotted invisible fallback text", null);
    const unslottedHost = d.el("shreddit-card", { style: { display: "block" } }, [unslottedText]);
    d.attachShadow(unslottedHost, [d.el("p", {}, ["Visible shadow content"])]);

    const visibleTitle = d.el("h2", {}, ["BTC tanks 14% on the day"]);
    const body = d.el("body", {}, [
      srOnly,
      clipPathHidden,
      faceplateSr,
      unslottedHost,
      visibleTitle
    ]);

    const extracted = extractTranslatableContent(body as unknown as ParentNode, {
      targetLanguageCode: "zh-CN"
    });
    const texts = extracted.blocks.map((b) => b.plainText);
    expect(texts).toEqual(["Visible shadow content", "BTC tanks 14% on the day"]);

    // Defense in depth: overlay clip bounds also return null for slotted sr-only text
    expect(computeComposedNodeClipBounds(slottedHiddenText as unknown as Text, 1280, 900)).toBeNull();
    expect(computeComposedNodeClipBounds(unslottedText as unknown as Text, 1280, 900)).toBeNull();
  });

  it("handles OpenAI header layout: skips opacity-0 pointer-events-none Skip link while keeping fixed nav under 0-height header and display:contents shell", () => {
    const d = createMockDoc();

    const skipLink = d.el(
      "a",
      {
        style: {
          position: "absolute",
          opacity: "0",
          pointerEvents: "none",
          display: "flex"
        },
        rect: { left: 24, top: 56, width: 150, height: 32 }
      },
      ["Skip to main content"]
    );

    const srOnlyNewWin = d.el(
      "span",
      {
        style: {
          position: "absolute",
          width: "1px",
          height: "1px",
          overflowX: "hidden",
          overflowY: "hidden",
          clip: "rect(0px, 0px, 0px, 0px)"
        },
        rect: { left: 200, top: 20, width: 1, height: 1 }
      },
      ["(opens in a new window)"]
    );

    const researchLink = d.el(
      "a",
      { style: { display: "inline-flex" }, rect: { left: 140, top: 16, width: 80, height: 24 } },
      ["Research"]
    );
    const foundationLink = d.el(
      "a",
      { style: { display: "inline-flex" }, rect: { left: 240, top: 16, width: 90, height: 24 } },
      [d.el("span", { style: { display: "inline" } }, ["Foundation"]), srOnlyNewWin]
    );

    // Fixed header bar is out of normal flow, so <header> has height 0 with overflow: visible
    const fixedBar = d.el(
      "div",
      {
        style: { position: "fixed", display: "flex", height: "56px" },
        rect: { left: 0, top: 0, width: 1280, height: 56 }
      },
      [skipLink, researchLink, foundationLink]
    );

    const header = d.el(
      "header",
      {
        style: { display: "block", overflowX: "visible", overflowY: "visible" },
        rect: { left: 0, top: 0, width: 1280, height: 0 }
      },
      [fixedBar]
    );

    // `display: contents` returns false from native checkVisibility() in Chrome
    const shell = d.el(
      "div",
      {
        style: { display: "contents" },
        rect: { left: 0, top: 0, width: 0, height: 0 },
        checkVisibility: () => false
      },
      [header, d.el("main", {}, [d.el("h1", {}, ["Joint statement on recent advances in cryptography"])])]
    );

    const body = d.el("body", {}, [shell]);
    const extracted = extractTranslatableContent(body as unknown as ParentNode, {
      targetLanguageCode: "zh-CN"
    });
    const texts = extracted.blocks.map((b) => b.plainText);

    expect(texts).not.toContain("Skip to main content");
    expect(texts).not.toContain("(opens in a new window)");
    expect(texts).toContain("Research");
    expect(texts).toContain("Foundation");
    expect(texts).toContain("Joint statement on recent advances in cryptography");

    // Verify Research link gets a valid clip box even through height-0 header & contents shell
    const researchText = researchLink.firstChild as MockText;
    const researchClip = computeComposedNodeClipBounds(researchText as unknown as Text, 1280, 900);
    expect(researchClip).not.toBeNull();
    expect(researchClip!.width).toBeGreaterThan(0);
  });

  it("suppresses overlay highlights for plain opacity:0 while allowing extraction for CSS :hover controls", () => {
    const d = createMockDoc();
    const hoverCaption = d.el(
      "div",
      {
        style: { opacity: "0", pointerEvents: "auto", display: "block" },
        rect: { left: 40, top: 100, width: 200, height: 24 }
      },
      ["Hover caption text"]
    );
    const body = d.el("body", {}, [hoverCaption]);

    const extracted = extractTranslatableContent(body as unknown as ParentNode, {
      targetLanguageCode: "zh-CN"
    });
    expect(extracted.blocks.map((b) => b.plainText)).toEqual(["Hover caption text"]);

    const captionNode = hoverCaption.firstChild as MockText;
    expect(computeComposedNodeClipBounds(captionNode as unknown as Text, 1280, 900)).toBeNull();
  });

  it("aborts dynamic subtree extraction when mutated root sits inside a hidden ancestor", () => {
    const d = createMockDoc();
    const mutatedSpan = d.el("span", { style: { display: "inline" } }, ["Updated screen reader status"]);
    const hiddenParent = d.el(
      "div",
      {
        style: {
          position: "absolute",
          width: "1px",
          height: "1px",
          overflowX: "hidden",
          overflowY: "hidden",
          clip: "rect(0px, 0px, 0px, 0px)"
        },
        rect: { left: 0, top: 0, width: 1, height: 1 }
      },
      [mutatedSpan]
    );
    d.el("body", {}, [hiddenParent]);

    const extracted = extractTranslatableContent(mutatedSpan as unknown as ParentNode, {
      targetLanguageCode: "zh-CN"
    });
    expect(extracted.blocks).toHaveLength(0);
  });

  it("clips Range rects against the block container itself (e.g. text-overflow: ellipsis cards)", () => {
    const d = createMockDoc();
    const titleText = d.text("Can you use Codex on GitHub Copilot without a Copilot subscription");
    const clampedTitle = d.el(
      "a",
      {
        style: {
          display: "-webkit-box",
          overflowX: "hidden",
          overflowY: "hidden",
          whiteSpace: "nowrap"
        },
        rect: { left: 100, top: 120, width: 220, height: 21 }
      },
      [titleText]
    );
    d.el("body", {}, [clampedTitle]);

    const prevDocument = globalThis.document;
    (globalThis as unknown as { document: unknown }).document = {
      createRange: () => ({
        selectNodeContents: () => {},
        // Simulated unclipped browser Range rect extending far past the 220px card
        getClientRects: () => [fullRect({ left: 100, top: 120, width: 640, height: 22 })]
      })
    };

    try {
      const block: ExtractedTextBlock = {
        id: "b-ellipsis",
        container: clampedTitle as unknown as Element,
        nodes: [titleText as unknown as Text],
        serializedText: titleText.nodeValue,
        plainText: titleText.nodeValue,
        role: "heading",
        hasSlots: false,
        slotCount: 1
      };

      const rects = measureBlockLineRects(block, 1280, 900);
      expect(rects).toHaveLength(1);
      // Horizontally clipped to the 220px card; vertically trimmed to 1cap + baseline band within [120, 142]
      expect(rects[0]!.left).toBe(100);
      expect(rects[0]!.right).toBe(320);
      expect(rects[0]!.width).toBe(220);
      expect(rects[0]!.top).toBeGreaterThan(120);
      expect(rects[0]!.bottom).toBeLessThan(142);
      expect(rects[0]!.height).toBeGreaterThan(12);
      expect(rects[0]!.height).toBeLessThan(20);

      const hotZones = measureBlockLineRects(block, 1280, 900, null, block.container);
      expect(hotZones).toHaveLength(1);
      expect(hotZones[0]).toMatchObject({ left: 100, right: 320, bottom: 141 });
      expect(hotZones[0]!.top).toBeGreaterThan(rects[0]!.top);
      expect(hotZones[0]!.top).toBeLessThan(rects[0]!.bottom - 1);
      const coveringSibling = d.el("span", { rect: clampedTitle.rect });
      expect(measureBlockLineRects(block, 1280, 900, null, coveringSibling as unknown as Element)).toEqual([]);
    } finally {
      (globalThis as unknown as { document: unknown }).document = prevDocument;
    }
  });

  it("avoids false positives on aspect-ratio padding boxes, font-size:0 lists, rotated elements, and open details", () => {
    const d = createMockDoc();

    // Aspect-ratio hack: height: 0 with padding-bottom gives non-zero rendered rect
    const aspectBox = d.el(
      "div",
      {
        style: {
          display: "block",
          height: "0px",
          paddingBottom: "225px",
          overflowX: "hidden",
          overflowY: "hidden"
        },
        rect: { left: 0, top: 0, width: 400, height: 225 }
      },
      [d.el("p", {}, ["Visible caption inside aspect box"])]
    );

    // Classic inline-block whitespace hack: ul { font-size: 0 } li { font-size: 16px }
    const zeroFontList = d.el(
      "ul",
      { style: { fontSize: "0px" } },
      [
        d.text("Invisible stray text in zero font ul"),
        d.el("li", { style: { fontSize: "16px" } }, ["Visible list item"])
      ]
    );

    // 90-deg rotation has determinant +1 (visible); scaleY(0) has determinant 0 (hidden)
    const rotated = d.el("div", { style: { transform: "matrix(0, 1, -1, 0, 0, 0)" } }, [
      "Rotated visible label"
    ]);
    const squashed = d.el("div", { style: { transform: "matrix(1, 0, 0, 0, 0, 0)" } }, [
      "Collapsed scaleY zero dropdown"
    ]);

    // Closed <details> keeps <summary> and skips body; open <details> keeps both
    const closedDetails = d.el("details", {}, [
      d.el("summary", {}, ["Expandable summary"]),
      d.el("p", {}, ["Hidden closed details body"])
    ]);
    const openDetails = d.el("details", { attrs: { open: "" } }, [
      d.el("summary", {}, ["Opened summary"]),
      d.el("p", {}, ["Visible open details body"])
    ]);

    // Off-screen fixed skip-link positioned wholly above top edge
    const offscreenFixed = d.el(
      "a",
      {
        style: { position: "fixed", display: "block" },
        rect: { left: 10, top: -48, width: 160, height: 32 }
      },
      ["Offscreen fixed skip link"]
    );

    const body = d.el("body", {}, [
      aspectBox,
      zeroFontList,
      rotated,
      squashed,
      closedDetails,
      openDetails,
      offscreenFixed
    ]);

    expect(isElementVisuallyHidden(aspectBox as unknown as Element)).toBe(false);
    const extracted = extractTranslatableContent(body as unknown as ParentNode, {
      targetLanguageCode: "zh-CN"
    });
    const texts = extracted.blocks.map((b) => b.plainText);

    expect(texts).toEqual([
      "Visible caption inside aspect box",
      "Visible list item",
      "Rotated visible label",
      "Expandable summary",
      "Opened summary",
      "Visible open details body"
    ]);
  });
});
