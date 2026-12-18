import enMessages from "../../public/_locales/en/messages.json";
import zhCNMessages from "../../public/_locales/zh_CN/messages.json";
import zhTWMessages from "../../public/_locales/zh_TW/messages.json";
import { isExtensionContextInvalidation } from "./extensionContext.js";

export type SupportedLocale = "en" | "zh_CN" | "zh_TW";
export type MessageKey = keyof typeof enMessages;

interface ChromePlaceholderDef {
  content: string;
  example?: string;
}

interface ChromeMessageEntry {
  message: string;
  description?: string;
  placeholders?: Record<string, ChromePlaceholderDef>;
}

type MessageCatalog = Record<MessageKey, ChromeMessageEntry>;

const CATALOGS: Record<SupportedLocale, MessageCatalog> = {
  en: enMessages as MessageCatalog,
  zh_CN: zhCNMessages as MessageCatalog,
  zh_TW: zhTWMessages as MessageCatalog
};

let localeOverride: string | null = null;

/**
 * Override the resolved UI locale (primarily for deterministic multi-locale unit tests).
 * Pass `null` to resume following the browser/system UI language.
 */
export function setLocaleOverride(locale: string | null): void {
  localeOverride = locale ? locale.trim() : null;
}

export function getUiLanguage(): string {
  if (localeOverride) {
    return localeOverride.replace(/_/g, "-");
  }
  if (typeof chrome !== "undefined" && typeof chrome.i18n?.getUILanguage === "function") {
    try {
      const uiLang = chrome.i18n.getUILanguage();
      if (uiLang) return uiLang.replace(/_/g, "-");
    } catch (error) {
      if (!isExtensionContextInvalidation(error)) throw error;
    }
  }
  if (typeof navigator !== "undefined" && typeof navigator.language === "string" && navigator.language) {
    return navigator.language.replace(/_/g, "-");
  }
  return "en";
}

export function resolveSupportedLocale(rawLocale?: string | null): SupportedLocale {
  const normalized = (rawLocale ?? getUiLanguage()).trim().replace(/_/g, "-").toLowerCase();
  if (normalized === "zh" || normalized.startsWith("zh-")) {
    if (
      normalized.includes("-tw") ||
      normalized.includes("-hk") ||
      normalized.includes("-mo") ||
      normalized.includes("-hant")
    ) {
      return "zh_TW";
    }
    return "zh_CN";
  }
  return "en";
}

export function getHtmlLang(rawLocale?: string | null): string {
  const resolved = resolveSupportedLocale(rawLocale);
  switch (resolved) {
    case "zh_CN":
      return "zh-CN";
    case "zh_TW":
      return "zh-TW";
    case "en":
    default:
      return "en";
  }
}

function replacePositional(template: string, subs: readonly string[]): string {
  return template.replace(/\$\$|\$([1-9])/g, (match, digit?: string) => {
    if (match === "$$") return "$";
    const idx = Number(digit) - 1;
    return subs[idx] ?? "";
  });
}

function formatChromeMessage(entry: ChromeMessageEntry, subs: readonly string[]): string {
  const namedValues = new Map<string, string>();
  if (entry.placeholders) {
    for (const [name, def] of Object.entries(entry.placeholders)) {
      namedValues.set(name.toLowerCase(), replacePositional(def.content, subs));
    }
  }

  return entry.message.replace(
    /\$\$|\$([A-Za-z0-9_@]+)\$|\$([1-9])/g,
    (match, named?: string, digit?: string) => {
      if (match === "$$") return "$";
      if (named) {
        const resolved = namedValues.get(named.toLowerCase());
        return resolved !== undefined ? resolved : match;
      }
      if (digit) {
        const idx = Number(digit) - 1;
        return subs[idx] ?? "";
      }
      return match;
    }
  );
}

function normalizeSubstitutions(
  substitutions?: string | number | readonly (string | number)[]
): string[] {
  if (substitutions === undefined) return [];
  if (Array.isArray(substitutions)) {
    return substitutions.map((v) => String(v));
  }
  return [String(substitutions)];
}

export function isMessageKey(key: string): key is MessageKey {
  return Object.prototype.hasOwnProperty.call(enMessages, key);
}

export function t(
  key: MessageKey,
  substitutions?: string | number | readonly (string | number)[]
): string {
  const subs = normalizeSubstitutions(substitutions);

  if (
    !localeOverride &&
    typeof chrome !== "undefined" &&
    typeof chrome.i18n?.getMessage === "function"
  ) {
    try {
      const native = chrome.i18n.getMessage(key, subs.length > 0 ? subs : undefined);
      if (native) return native;
    } catch {
      // Fall through to bundled catalog lookup
    }
  }

  const locale = resolveSupportedLocale();
  const entry = CATALOGS[locale][key] ?? CATALOGS.en[key];
  if (!entry) return key;
  return formatChromeMessage(entry, subs);
}

export function applyI18nToDocument(doc: Document = document): void {
  if (doc.documentElement) {
    doc.documentElement.lang = getHtmlLang();
  }

  const textNodes = doc.querySelectorAll<HTMLElement>("[data-i18n]");
  for (const el of textNodes) {
    const key = el.getAttribute("data-i18n");
    if (key && isMessageKey(key)) {
      el.textContent = t(key);
    }
  }

  const attrMappings: ReadonlyArray<{ dataAttr: string; attr: string }> = [
    { dataAttr: "data-i18n-placeholder", attr: "placeholder" },
    { dataAttr: "data-i18n-aria-label", attr: "aria-label" },
    { dataAttr: "data-i18n-title", attr: "title" }
  ];

  for (const { dataAttr, attr } of attrMappings) {
    const elements = doc.querySelectorAll<HTMLElement>(`[${dataAttr}]`);
    for (const el of elements) {
      const key = el.getAttribute(dataAttr);
      if (key && isMessageKey(key)) {
        el.setAttribute(attr, t(key));
      }
    }
  }
}
