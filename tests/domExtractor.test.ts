import { describe, expect, it } from "bun:test";
import {
  applyTranslationToBlock,
  extractCandidateTerms,
  extractPageDigest,
  isTranslatableText,
  parseSlotTranslation,
  type ExtractedTextBlock
} from "../src/content/domExtractor.js";
import { buildBatches } from "../src/content/pageController.js";

describe("domExtractor text classification, slot preservation & batching", () => {
  it("skips pure numbers, URLs, symbols, and text already in target language", () => {
    expect(isTranslatableText("123,456.78", "zh-CN")).toBe(false);
    expect(isTranslatableText("https://github.com/Sneezry/YouCanRead", "zh-CN")).toBe(false);
    expect(isTranslatableText("→ ★ 100%", "zh-CN")).toBe(false);
    expect(isTranslatableText("这是一段已经是简体中文的段落文本", "zh-CN")).toBe(false);
    expect(isTranslatableText("Malenia inflicts Scarlet Rot on hit.", "zh-CN")).toBe(true);
    expect(isTranslatableText("这是需要翻译成英文的内容", "en")).toBe(true);
  });

  it("parses <tN> slots accurately and preserves immutable inline tags", () => {
    const parsed = parseSlotTranslation(
      "<t0>按下 </t0><keep>L2</keep><t1> 释放</t1><t2>水鸟乱舞</t2><t3>。</t3>",
      4
    );
    expect(parsed).toEqual(["按下 ", " 释放", "水鸟乱舞", "。"]);
  });

  it("updates Text.nodeValue in place without mutating DOM structure and preserves whitespace", () => {
    const t0 = { nodeValue: "  Defeat " } as unknown as Text;
    const t1 = { nodeValue: "Malenia" } as unknown as Text;
    const t2 = { nodeValue: " in phase 2.  " } as unknown as Text;

    const multiSlotBlock: ExtractedTextBlock = {
      id: "b-1",
      container: {} as Element,
      nodes: [t0, t1, t2],
      serializedText: "<t0>  Defeat </t0><t1>Malenia</t1><t2> in phase 2.  </t2>",
      plainText: "Defeat Malenia in phase 2.",
      role: "paragraph",
      hasSlots: true,
      slotCount: 3
    };

    const multiResult = applyTranslationToBlock(
      multiSlotBlock,
      "<t0>  击败</t0><t1>玛莲妮亚</t1><t2>的第二阶段。  </t2>"
    );
    expect(multiResult.applied).toBe(true);
    expect(t0.nodeValue).toBe("  击败");
    expect(t1.nodeValue).toBe("玛莲妮亚");
    expect(t2.nodeValue).toBe("的第二阶段。  ");

    const singleNode = { nodeValue: "  Hello World  " } as unknown as Text;
    const singleBlock: ExtractedTextBlock = {
      id: "b-2",
      container: {} as Element,
      nodes: [singleNode],
      serializedText: "Hello World",
      plainText: "Hello World",
      role: "heading",
      hasSlots: false,
      slotCount: 1
    };

    expect(applyTranslationToBlock(singleBlock, "你好世界").applied).toBe(true);
    expect(singleNode.nodeValue).toBe("  你好世界  ");

    // Safety check: malformed slot output never injects raw <t0> tags into DOM
    const badResult = applyTranslationToBlock(multiSlotBlock, "<t0>Only one slot</t0>");
    expect(badResult.applied).toBe(false);
    expect(t0.nodeValue).toBe("  击败");
  });

  it("extracts proper noun & game terminology candidates from extracted blocks", () => {
    const mkBlock = (id: string, plainText: string, role: ExtractedTextBlock["role"]): ExtractedTextBlock => ({
      id,
      container: {} as Element,
      nodes: [{ nodeValue: plainText } as unknown as Text],
      serializedText: plainText,
      plainText,
      role,
      hasSlots: false,
      slotCount: 1
    });

    const terms = extractCandidateTerms([
      mkBlock("h1", "Hollow Knight: Silksong — Hornet Guide", "heading"),
      mkBlock("p1", "Hollow Knight: Silksong follows Hornet across the kingdom of Pharloom.", "paragraph"),
      mkBlock("p2", "Hornet uses Silk skills and Crest tools against Lace in Pharloom.", "paragraph")
    ]);
    expect(terms).toContain("Hornet");
    expect(terms).toContain("Pharloom");
    expect(terms.some((t) => t.includes("Hollow Knight"))).toBe(true);

    const wowTerms = extractCandidateTerms(
      [
        mkBlock("h1", "Midnight Expansion Launch Schedule", "heading"),
        mkBlock("p1", "Players return to Quel'Thalas in Midnight, with servers opening at midnight PST.", "paragraph")
      ],
      30,
      "World of Warcraft: Midnight — Launch Details - Wowhead"
    );
    expect(wowTerms).toContain("Midnight");
    expect(wowTerms).toContain("Quel'Thalas");
    expect(wowTerms.some((t) => t.includes("World of Warcraft"))).toBe(true);
  });

  it("extracts rich zero-network page digest signals without mutating DOM", () => {
    interface MockEl {
      tagName: string;
      textContent: string;
      attrs: Record<string, string>;
      children?: MockEl[];
      getAttribute(name: string): string | null;
      querySelectorAll(selector: string): MockEl[];
    }
    const makeEl = (
      tagName: string,
      attrs: Record<string, string>,
      textContent: string,
      children: MockEl[] = []
    ): MockEl => ({
      tagName: tagName.toUpperCase(),
      textContent,
      attrs,
      children,
      getAttribute(name: string) {
        return name in attrs ? attrs[name]! : null;
      },
      hasAttribute(name: string) {
        return name in attrs;
      },
      querySelectorAll(selector: string) {
        if (selector === "a[href]") {
          return children.filter((c) => c.tagName === "A" && Boolean(c.attrs.href));
        }
        if (selector === "a, li, span") {
          return children.filter((c) => ["A", "LI", "SPAN"].includes(c.tagName));
        }
        return [];
      }
    });

    const breadcrumbItems = [
      makeEl("a", { href: "/wow" }, "WoW"),
      makeEl("a", { href: "/wow/news" }, "News"),
      makeEl("span", { "aria-current": "page" }, "Midnight")
    ];
    const metaSite = makeEl("meta", { property: "og:site_name", content: "Wowhead" }, "");
    const metaDesc = makeEl(
      "meta",
      { name: "description", content: "Blizzard reveals Midnight expansion details for World of Warcraft." },
      ""
    );
    const metaKeywords = makeEl(
      "meta",
      { name: "keywords", content: "World of Warcraft, Midnight, Quel'Thalas" },
      ""
    );
    const altZh = makeEl(
      "link",
      { rel: "alternate", hreflang: "zh-CN", href: "https://cn.wowhead.com/news/midnight-reveal-345678" },
      ""
    );
    const altDefault = makeEl(
      "link",
      { rel: "alternate", hreflang: "x-default", href: "https://www.wowhead.com/news/midnight-reveal-345678" },
      ""
    );
    const jsonLd = makeEl(
      "script",
      { type: "application/ld+json" },
      JSON.stringify({
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        headline: "World of Warcraft: Midnight Reveal",
        about: { "@type": "VideoGame", name: "World of Warcraft" },
        isPartOf: { "@type": "CreativeWorkSeries", name: "The Worldsoul Saga" }
      })
    );
    const tagLink = makeEl("a", { rel: "tag", href: "/tag/worldsoul-saga" }, "Worldsoul Saga");
    const navLinks = [
      makeEl("a", { href: "/forever" }, "Forever"),
      makeEl("a", { href: "/classic" }, "Classic"),
      makeEl("a", { href: "/login" }, "Sign in"),
      makeEl("a", { href: "/hidden", hidden: "" }, "Hidden Mode")
    ];
    const h1 = makeEl("h1", {}, "Midnight Expansion Reveal");
    const p = makeEl(
      "p",
      {},
      "Explore Quel'Thalas and Sign in to follow Midnight Guide.",
      [
        makeEl("a", { href: "/wow/zone/quelthalas?utm_source=nav" }, "Quel'Thalas"),
        makeEl("a", { href: "/login" }, "Sign in"),
        makeEl("a", { href: "/wow/midnight" }, "Midnight Guide")
      ]
    );

    const mockDoc = {
      location: { href: "https://www.wowhead.com/news/midnight-reveal-345678" },
      documentElement: { lang: "en" },
      title: "World of Warcraft: Midnight Reveal - Wowhead",
      querySelector(selector: string) {
        if (selector.includes('og:site_name')) return metaSite;
        if (selector.includes('name="description"')) return metaDesc;
        if (selector.includes('name="keywords"')) return metaKeywords;
        return null;
      },
      querySelectorAll(selector: string) {
        if (selector.includes("breadcrumb")) return breadcrumbItems;
        if (selector.includes('a[rel="tag"]')) return [tagLink];
        if (selector.includes('application/ld+json')) return [jsonLd];
        if (selector.includes('rel~="alternate"')) return [altZh, altDefault];
        if (selector.includes('[role="banner"] a[href]')) return navLinks;
        return [];
      }
    };

    const blocks: ExtractedTextBlock[] = [
      {
        id: "b-0",
        container: h1 as unknown as Element,
        nodes: [],
        serializedText: h1.textContent,
        plainText: h1.textContent,
        role: "heading",
        hasSlots: false,
        slotCount: 1
      },
      {
        id: "b-1",
        container: p as unknown as Element,
        nodes: [],
        serializedText: p.textContent,
        plainText: p.textContent,
        role: "paragraph",
        hasSlots: false,
        slotCount: 1
      }
    ];

    const digest = extractPageDigest(mockDoc as unknown as Document, blocks);

    expect(digest.breadcrumbs).toEqual(["WoW", "News", "Midnight"]);
    expect(digest.tags).toContain("World of Warcraft");
    expect(digest.tags).toContain("Worldsoul Saga");
    expect(digest.structuredEntities).toContain("VideoGame: World of Warcraft");
    expect(digest.structuredEntities).toContain("CreativeWorkSeries: The Worldsoul Saga");
    expect(digest.alternateLocales).toContainEqual({
      hreflang: "zh-CN",
      href: "https://cn.wowhead.com/news/midnight-reveal-345678"
    });
    expect(
      digest.keyLinks?.some(
        (l) =>
          l.text === "Quel'Thalas" &&
          l.href === "https://www.wowhead.com/wow/zone/quelthalas"
      )
    ).toBe(true);
    expect(digest.keyLinks?.some((l) => l.text === "Sign in")).toBe(false);
    expect(digest.navLinks).toContainEqual({
      text: "Forever",
      href: "https://www.wowhead.com/forever"
    });
    expect(digest.navLinks).toContainEqual({
      text: "Classic",
      href: "https://www.wowhead.com/classic"
    });
    expect(digest.navLinks?.some((l) => l.text === "Sign in" || l.text === "Hidden Mode")).toBe(false);
    expect(digest.candidateTerms).toContain("Midnight");
  });

  it("creates small fast first batch and passes precedingContext to subsequent batches", () => {
    const blocks: ExtractedTextBlock[] = Array.from({ length: 14 }, (_, i) => ({
      id: `b-${i}`,
      container: {} as Element,
      nodes: [{ nodeValue: `Sentence number ${i}` } as unknown as Text],
      serializedText: `Sentence number ${i}`,
      plainText: `Sentence number ${i}`,
      role: "paragraph",
      hasSlots: false,
      slotCount: 1
    }));

    const batches = buildBatches(blocks);
    expect(batches.length).toBe(2);
    expect(batches[0]?.blocks.length).toBe(10);
    expect(batches[0]?.precedingContext).toBeUndefined();
    expect(batches[1]?.blocks.length).toBe(4);
    expect(batches[1]?.precedingContext).toBe("Sentence number 9");
  });

  it("extracts core proper-noun stems when page titles/headings include generic guide suffixes", () => {
    const blocks: ExtractedTextBlock[] = [
      {
        id: "b-0",
        container: {} as Element,
        nodes: [],
        serializedText: "Turbulent Timeways Guide",
        plainText: "Turbulent Timeways Guide",
        role: "heading",
        hasSlots: false,
        slotCount: 1
      },
      {
        id: "b-1",
        container: {} as Element,
        nodes: [],
        serializedText: "Check out our Lorewalking Questlines Overview for rewards.",
        plainText: "Check out our Lorewalking Questlines Overview for rewards.",
        role: "paragraph",
        hasSlots: false,
        slotCount: 1
      }
    ];

    const terms = extractCandidateTerms(blocks, 30, "Turbulent Timeways Event Guide - Wowhead");
    expect(terms).toContain("Turbulent Timeways");
    expect(terms).toContain("Lorewalking");
  });
});
