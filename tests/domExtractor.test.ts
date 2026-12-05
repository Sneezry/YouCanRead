import { describe, expect, it } from "bun:test";
import {
  applyTranslationToBlock,
  extractCandidateTerms,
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
});
