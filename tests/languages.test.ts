import { afterEach, describe, expect, it } from "bun:test";
import { setLocaleOverride } from "../src/shared/i18n.js";
import {
  DEFAULT_TARGET_LANGUAGE,
  formatContextMenuCancelTitle,
  formatContextMenuTitle,
  formatContextMenuViewOriginalTitle,
  getTargetLanguage,
  isSupportedTargetLanguage,
  resolveDefaultTargetLanguage,
  TARGET_LANGUAGES
} from "../src/shared/languages.js";
import {
  ensureInitialSettings,
  getSettings,
  pickDefaultModel,
  SETTINGS_KEY
} from "../src/shared/storage.js";
import type { ModelOption } from "../src/shared/types.js";

const originalChrome = (globalThis as { chrome?: unknown }).chrome;

function installMockLocalStorage(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = structuredClone(initial);
  (globalThis as { chrome?: unknown }).chrome = {
    storage: {
      local: {
        async get(key?: string | string[] | null) {
          if (typeof key === "string") {
            return key in store ? { [key]: structuredClone(store[key]) } : {};
          }
          return structuredClone(store);
        },
        async set(items: Record<string, unknown>) {
          for (const [k, v] of Object.entries(items)) {
            store[k] = structuredClone(v);
          }
        },
        async remove(keys: string | string[]) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) {
            delete store[k];
          }
        }
      }
    }
  };
  return store;
}

afterEach(() => {
  setLocaleOverride(null);
  if (originalChrome === undefined) {
    delete (globalThis as { chrome?: unknown }).chrome;
  } else {
    (globalThis as { chrome?: unknown }).chrome = originalChrome;
  }
});

describe("languages & context menu formatting", () => {
  it("formats context menu titles according to active UI locale", () => {
    setLocaleOverride("en");
    expect(formatContextMenuTitle("zh-CN")).toBe("YouCanRead: Translate to Simplified Chinese");
    expect(formatContextMenuTitle("en")).toBe("YouCanRead: Translate to English");
    expect(formatContextMenuTitle("ja")).toBe("YouCanRead: Translate to Japanese");
    expect(formatContextMenuViewOriginalTitle()).toBe("YouCanRead: View original");
    expect(formatContextMenuCancelTitle()).toBe("YouCanRead: Cancel translation");

    setLocaleOverride("zh_CN");
    expect(formatContextMenuTitle("zh-CN")).toBe("YouCanRead：翻译为简体中文");
    expect(formatContextMenuTitle("en")).toBe("YouCanRead：翻译为英语");
    expect(formatContextMenuTitle("ja")).toBe("YouCanRead：翻译为日语");
    expect(formatContextMenuViewOriginalTitle()).toBe("YouCanRead：查看原文");
    expect(formatContextMenuCancelTitle()).toBe("YouCanRead：取消翻译");

    setLocaleOverride("zh_TW");
    expect(formatContextMenuTitle("zh-TW")).toBe("YouCanRead：翻譯為繁體中文");
    expect(formatContextMenuTitle("en")).toBe("YouCanRead：翻譯為英語");
    expect(formatContextMenuViewOriginalTitle()).toBe("YouCanRead：檢視原文");
    expect(formatContextMenuCancelTitle()).toBe("YouCanRead：取消翻譯");
  });

  it("maps system UI languages to matching default target languages and falls back to English", () => {
    expect(resolveDefaultTargetLanguage("zh-CN")).toBe("zh-CN");
    expect(resolveDefaultTargetLanguage("zh-Hans-SG")).toBe("zh-CN");
    expect(resolveDefaultTargetLanguage("zh-TW")).toBe("zh-TW");
    expect(resolveDefaultTargetLanguage("zh-HK")).toBe("zh-TW");
    expect(resolveDefaultTargetLanguage("en-US")).toBe("en");
    expect(resolveDefaultTargetLanguage("ja-JP")).toBe("ja");
    expect(resolveDefaultTargetLanguage("ko-KR")).toBe("ko");
    expect(resolveDefaultTargetLanguage("pt-BR")).toBe("pt");
    expect(resolveDefaultTargetLanguage("sv-SE")).toBe("en");
    expect(resolveDefaultTargetLanguage("vi-VN")).toBe("en");
    expect(resolveDefaultTargetLanguage("")).toBe(DEFAULT_TARGET_LANGUAGE);
    expect(isSupportedTargetLanguage("zh-CN")).toBe(true);
    expect(isSupportedTargetLanguage("sv")).toBe(false);
    expect(isSupportedTargetLanguage("")).toBe(false);
  });

  it("persists system language on first install, falls back to English when unsupported, and preserves user choice", async () => {
    // Supported system language: Japanese
    const storeJa = installMockLocalStorage();
    setLocaleOverride("ja-JP");
    const firstJa = await ensureInitialSettings();
    expect(firstJa.targetLanguage).toBe("ja");
    expect((storeJa[SETTINGS_KEY] as { targetLanguage: string }).targetLanguage).toBe("ja");

    // Unsupported system language: Swedish -> English
    const storeSv = installMockLocalStorage();
    setLocaleOverride("sv-SE");
    const firstSv = await ensureInitialSettings();
    expect(firstSv.targetLanguage).toBe("en");
    expect((storeSv[SETTINGS_KEY] as { targetLanguage: string }).targetLanguage).toBe("en");

    // Existing valid user preference must not be overwritten
    const storeExisting = installMockLocalStorage({
      [SETTINGS_KEY]: { targetLanguage: "fr" }
    });
    setLocaleOverride("zh-CN");
    const preserved = await ensureInitialSettings();
    expect(preserved.targetLanguage).toBe("fr");
    expect((storeExisting[SETTINGS_KEY] as { targetLanguage: string }).targetLanguage).toBe("fr");

    // Invalid/empty stored targetLanguage recovers to system language (or English)
    installMockLocalStorage({
      [SETTINGS_KEY]: { targetLanguage: "xx-invalid" }
    });
    setLocaleOverride("zh-TW");
    expect((await getSettings()).targetLanguage).toBe("zh-TW");
    setLocaleOverride("nl-NL");
    expect((await getSettings()).targetLanguage).toBe("en");
  });

  it("falls back to default language when given unknown code", () => {
    setLocaleOverride("sv-SE");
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
