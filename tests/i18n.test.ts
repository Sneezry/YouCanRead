import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { formatRemainingDeviceTime, getExpiredDeviceCodeMessage } from "../src/options/authUi.js";
import { extractTabDisplayHost, resolvePopupViewModel } from "../src/popup/popupView.js";
import {
  applyI18nToDocument,
  getHtmlLang,
  isMessageKey,
  resolveSupportedLocale,
  setLocaleOverride,
  t
} from "../src/shared/i18n.js";
import { formatContextMenuTitle } from "../src/shared/languages.js";
import { DEFAULT_SETTINGS, getSettings, saveSettings, SETTINGS_KEY } from "../src/shared/storage.js";
import { formatRelativeTime } from "../src/shared/tokenStats.js";
import {
  getTranslationStyleHint,
  getTranslationStyleLabel,
  normalizeTranslationStyle
} from "../src/shared/translationStyle.js";
import type { ExtensionSettings } from "../src/shared/types.js";

const ROOT_DIR = path.resolve(import.meta.dir, "..");
const LOCALES_DIR = path.join(ROOT_DIR, "public", "_locales");
const LOCALE_CODES = ["en", "zh_CN", "zh_TW"] as const;

type LocaleCatalog = Record<
  string,
  {
    message: string;
    placeholders?: Record<string, { content: string; example?: string }>;
  }
>;

function readCatalog(locale: string): LocaleCatalog {
  return JSON.parse(
    fs.readFileSync(path.join(LOCALES_DIR, locale, "messages.json"), "utf8")
  ) as LocaleCatalog;
}

const origChrome = (globalThis as { chrome?: unknown }).chrome;

afterEach(() => {
  setLocaleOverride(null);
  if (origChrome === undefined) {
    delete (globalThis as { chrome?: unknown }).chrome;
  } else {
    (globalThis as { chrome?: unknown }).chrome = origChrome;
  }
});

describe("Chrome _locales catalog integrity", () => {
  it("keeps identical keys, non-empty messages, and valid placeholders across all locales", () => {
    const catalogs = Object.fromEntries(
      LOCALE_CODES.map((code) => [code, readCatalog(code)])
    ) as Record<(typeof LOCALE_CODES)[number], LocaleCatalog>;

    const baseKeys = Object.keys(catalogs.en).sort();
    expect(baseKeys.length).toBeGreaterThan(100);

    for (const locale of LOCALE_CODES) {
      const catalog = catalogs[locale];
      expect(Object.keys(catalog).sort()).toEqual(baseKeys);

      for (const key of baseKeys) {
        const entry = catalog[key]!;
        expect(entry.message.trim().length).toBeGreaterThan(0);

        const placeholderRefs = new Set<string>();
        const masked = entry.message.replace(/\$\$/g, "");
        for (const match of masked.matchAll(/\$([A-Za-z0-9_@]+)\$/g)) {
          placeholderRefs.add(match[1]!.toLowerCase());
        }

        const definedPlaceholders = new Map<string, string>();
        if (entry.placeholders) {
          for (const [name, def] of Object.entries(entry.placeholders)) {
            definedPlaceholders.set(name.toLowerCase(), def.content);
            expect(def.content).toMatch(/^\$[1-9]$/);
          }
        }

        // Every referenced named placeholder must be defined and vice versa
        expect([...placeholderRefs].sort()).toEqual([...definedPlaceholders.keys()].sort());
      }
    }
  });

  it("references only valid message keys from manifest.json and HTML templates", () => {
    const enCatalog = readCatalog("en");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(ROOT_DIR, "public", "manifest.json"), "utf8")
    ) as { default_locale?: string; name?: string; description?: string };

    expect(manifest.default_locale).toBe("en");

    const manifestRaw = JSON.stringify(manifest);
    const manifestMsgKeys = [
      ...new Set([...manifestRaw.matchAll(/__MSG_([A-Za-z0-9_]+)__/g)].map((m) => m[1]!))
    ];
    expect(manifestMsgKeys).toEqual(["extName", "extDescription"]);
    for (const key of manifestMsgKeys) {
      expect(enCatalog[key]).toBeDefined();
    }

    for (const file of ["options.html", "glossary.html", "cache.html", "popup.html", "usage.html"]) {
      const html = fs.readFileSync(path.join(ROOT_DIR, "public", file), "utf8");
      expect(html).toMatch(/<html\s+lang="en"/);
      const attrs = [
        ...html.matchAll(/data-i18n(?:-(?:placeholder|aria-label|title))?="([^"]+)"/g)
      ];
      expect(attrs.length).toBeGreaterThan(0);
      for (const match of attrs) {
        const key = match[1]!;
        expect(isMessageKey(key)).toBe(true);
        expect(enCatalog[key]).toBeDefined();
      }
    }
  });
});

describe("i18n runtime resolution, placeholders, and DOM hydration", () => {
  it("resolves browser locale tags to supported catalog locales and BCP-47 html langs", () => {
    expect(resolveSupportedLocale("en")).toBe("en");
    expect(resolveSupportedLocale("en-US")).toBe("en");
    expect(resolveSupportedLocale("zh")).toBe("zh_CN");
    expect(resolveSupportedLocale("zh-CN")).toBe("zh_CN");
    expect(resolveSupportedLocale("zh_CN")).toBe("zh_CN");
    expect(resolveSupportedLocale("zh-Hans-SG")).toBe("zh_CN");
    expect(resolveSupportedLocale("zh-TW")).toBe("zh_TW");
    expect(resolveSupportedLocale("zh_TW")).toBe("zh_TW");
    expect(resolveSupportedLocale("zh-HK")).toBe("zh_TW");
    expect(resolveSupportedLocale("zh-MO")).toBe("zh_TW");
    expect(resolveSupportedLocale("zh-Hant")).toBe("zh_TW");
    expect(resolveSupportedLocale("ja-JP")).toBe("en");
    expect(resolveSupportedLocale("fr-FR")).toBe("en");

    expect(getHtmlLang("en-GB")).toBe("en");
    expect(getHtmlLang("zh-CN")).toBe("zh-CN");
    expect(getHtmlLang("zh-HK")).toBe("zh-TW");
  });

  it("uses chrome.i18n.getMessage when available and falls back safely without double-expanding substitutions", () => {
    // Fallback mode: substitution containing $1 / $DETAIL$ must NOT be re-expanded
    setLocaleOverride("en");
    expect(t("errorLlmRequestFailed", [502, "cost $1 / $DETAIL$ $$"])).toBe(
      "Model request failed (HTTP 502): cost $1 / $DETAIL$ $$"
    );

    // Runtime mode: delegates to chrome.i18n.getMessage
    const calls: Array<{ key: string; subs: unknown }> = [];
    (globalThis as { chrome?: unknown }).chrome = {
      i18n: {
        getUILanguage: () => "zh-CN",
        getMessage: (key: string, subs?: string | string[]) => {
          calls.push({ key, subs });
          if (key === "optionsTimeRemaining") {
            return `还剩 ${Array.isArray(subs) ? subs[0] : subs}`;
          }
          return "";
        }
      }
    };
    setLocaleOverride(null);
    expect(t("optionsTimeRemaining", "2:00")).toBe("还剩 2:00");
    expect(calls[0]).toEqual({ key: "optionsTimeRemaining", subs: ["2:00"] });
    // Empty return from chrome.i18n.getMessage falls back to bundled catalog for zh-CN
    expect(t("actionCancel")).toBe("取消");
  });

  it("uses the bundled catalog after Chrome invalidates an open tab's extension context", () => {
    const expected = t("errorExtensionReloaded");
    const throwInvalidated = () => { throw new Error("Extension context invalidated."); };
    (globalThis as { chrome?: unknown }).chrome = {
      i18n: { getMessage: throwInvalidated, getUILanguage: throwInvalidated }
    };

    expect(t("errorExtensionReloaded")).toBe(expected);
  });

  it("renders UI strings across en, zh_CN, and zh_TW locales", () => {
    const signedInSettings: ExtensionSettings = {
      ...DEFAULT_SETTINGS,
      auth: {
        accessToken: "ghu_test",
        provider: "copilot",
        user: { login: "octocat", avatarUrl: "" }
      },
      selectedModel: "gpt-4.1",
      targetLanguage: "zh-TW"
    };

    setLocaleOverride("zh_CN");
    expect(formatContextMenuTitle("en")).toBe("YouCanRead：翻译为英语");
    expect(formatRelativeTime(1_000_000 - 120_000, 1_000_000)).toBe("2 分钟前");
    expect(extractTabDisplayHost("file:///tmp/a.html")).toBe("本地文件");
    expect(getExpiredDeviceCodeMessage()).toBe("授权码已过期，请重新登录。");
    expect(formatRemainingDeviceTime(1_000_000 + 90_000, 1_000_000)).toBe("剩余 1:30");
    expect(
      resolvePopupViewModel({
        tabUrl: "https://example.com",
        settings: signedInSettings,
        tabProgress: null
      }).primaryButton?.label
    ).toBe("翻译为繁體中文");

    setLocaleOverride("zh_TW");
    expect(formatContextMenuTitle("en")).toBe("YouCanRead：翻譯為英語");
    expect(formatRelativeTime(1_000_000 - 120_000, 1_000_000)).toBe("2 分鐘前");
    expect(extractTabDisplayHost("file:///tmp/a.html")).toBe("本機檔案");
    expect(getExpiredDeviceCodeMessage()).toBe("授權碼已過期，請重新登入。");
    expect(formatRemainingDeviceTime(1_000_000 + 90_000, 1_000_000)).toBe("剩餘 1:30");
    expect(
      resolvePopupViewModel({
        tabUrl: "https://example.com",
        settings: signedInSettings,
        tabProgress: null
      }).primaryButton?.label
    ).toBe("翻譯為繁體中文");

    setLocaleOverride("en");
    expect(formatRelativeTime(1_000_000 - 60_000, 1_000_000)).toBe("1 min ago");
    expect(formatRelativeTime(1_000_000 - 120_000, 1_000_000)).toBe("2 mins ago");
    expect(formatRelativeTime(1_000_000 - 3_600_000, 1_000_000)).toBe("1 hr ago");
    expect(formatRelativeTime(1_000_000 - 7_200_000, 1_000_000)).toBe("2 hrs ago");
  });

  it("defaults targetLanguage from browser UI language when unset, while preserving saved choice", async () => {
    const store = new Map<string, unknown>();
    (globalThis as { chrome?: unknown }).chrome = {
      i18n: {
        getUILanguage: () => "ja-JP",
        getMessage: () => ""
      },
      storage: {
        local: {
          async get(key: string) {
            return store.has(key) ? { [key]: store.get(key) } : {};
          },
          async set(items: Record<string, unknown>) {
            for (const [k, v] of Object.entries(items)) store.set(k, v);
          }
        }
      }
    };

    const initial = await getSettings();
    expect(initial.targetLanguage).toBe("ja");
    expect(initial.translationStyle).toBe("balanced");

    store.set(SETTINGS_KEY, { targetLanguage: "fr", translationStyle: "humorous" });
    const saved = await getSettings();
    expect(saved.targetLanguage).toBe("fr");
    expect(saved.translationStyle).toBe("humorous");

    // Invalid stored style falls back cleanly to "balanced"
    store.set(SETTINGS_KEY, { targetLanguage: "fr", translationStyle: "invalid-style" });
    expect((await getSettings()).translationStyle).toBe("balanced");

    const updated = await saveSettings({ translationStyle: "professional" });
    expect(updated.translationStyle).toBe("professional");
    expect(normalizeTranslationStyle("casual")).toBe("casual");
    expect(normalizeTranslationStyle("unknown")).toBe("balanced");

    setLocaleOverride("zh_CN");
    expect(getTranslationStyleLabel("humorous")).toBe("风趣幽默");
    expect(getTranslationStyleHint("humorous")).toContain("文档严谨");

    setLocaleOverride("zh_TW");
    expect(getTranslationStyleLabel("humorous")).toBe("風趣幽默");
    expect(getTranslationStyleHint("humorous")).toContain("文件嚴謹");

    setLocaleOverride("en");
    expect(getTranslationStyleLabel("humorous")).toBe("Humorous");
    expect(getTranslationStyleHint("humorous")).toContain("docs");
  });

  it("hydrates document lang, text, placeholder, aria-label, and title via applyI18nToDocument", () => {
    const attrs = new Map<string, Map<string, string>>();
    const makeEl = (initialAttrs: Record<string, string>) => {
      const map = new Map(Object.entries(initialAttrs));
      const el = {
        textContent: "",
        getAttribute: (name: string) => map.get(name) ?? null,
        setAttribute: (name: string, value: string) => {
          map.set(name, value);
        }
      };
      attrs.set(el as unknown as Map<string, string>, map);
      return { el, map };
    };

    const titleEl = makeEl({ "data-i18n": "optionsPageTitle" });
    const inputEl = makeEl({
      "data-i18n-placeholder": "usageSearchPlaceholder",
      "data-i18n-aria-label": "usageSearchAria"
    });
    const btnEl = makeEl({ "data-i18n-title": "optionsRefreshModelsAria" });

    const fakeDoc = {
      documentElement: { lang: "en" },
      querySelectorAll(selector: string) {
        if (selector === "[data-i18n]") return [titleEl.el];
        if (selector === "[data-i18n-placeholder]") return [inputEl.el];
        if (selector === "[data-i18n-aria-label]") return [inputEl.el];
        if (selector === "[data-i18n-title]") return [btnEl.el];
        return [];
      }
    } as unknown as Document;

    setLocaleOverride("zh_TW");
    applyI18nToDocument(fakeDoc);

    expect(fakeDoc.documentElement.lang).toBe("zh-TW");
    expect(titleEl.el.textContent).toBe("設定 · YouCanRead");
    expect(inputEl.map.get("placeholder")).toBe("搜尋標題、網址或模型");
    expect(inputEl.map.get("aria-label")).toBe("搜尋網頁或模型");
    expect(btnEl.map.get("title")).toBe("重新整理模型清單");
  });
});
