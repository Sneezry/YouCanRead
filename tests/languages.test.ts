import { describe, expect, it } from "bun:test";
import {
  DEFAULT_TARGET_LANGUAGE,
  formatContextMenuTitle,
  getTargetLanguage,
  TARGET_LANGUAGES
} from "../src/shared/languages.js";
import { pickDefaultModel } from "../src/shared/storage.js";
import type { ModelOption } from "../src/shared/types.js";

describe("languages & context menu formatting", () => {
  it("formats context menu title strictly as YouCanRead：翻译为xx", () => {
    expect(formatContextMenuTitle("zh-CN")).toBe("YouCanRead：翻译为简体中文");
    expect(formatContextMenuTitle("en")).toBe("YouCanRead：翻译为英语");
    expect(formatContextMenuTitle("ja")).toBe("YouCanRead：翻译为日语");
  });

  it("falls back to default language when given unknown code", () => {
    const lang = getTargetLanguage("xx-UNKNOWN");
    expect(lang.code).toBe(DEFAULT_TARGET_LANGUAGE);
    expect(TARGET_LANGUAGES.length).toBeGreaterThanOrEqual(10);
  });

  it("picks preferred default model and preserves existing valid choice", () => {
    const models: ModelOption[] = [
      { id: "o3-mini", name: "o3-mini", provider: "copilot", endpoint: "chat-completions", supportsTools: true },
      { id: "gpt-4.1", name: "GPT-4.1", provider: "copilot", endpoint: "chat-completions", supportsTools: true },
      { id: "claude-sonnet-4", name: "Claude Sonnet 4", provider: "copilot", endpoint: "chat-completions", supportsTools: true }
    ];

    expect(pickDefaultModel(models)).toBe("gpt-4.1");
    expect(pickDefaultModel(models, "claude-sonnet-4")).toBe("claude-sonnet-4");
    expect(pickDefaultModel(models, "removed-model")).toBe("gpt-4.1");
  });
});
