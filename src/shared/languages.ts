import { getUiLanguage, t, type MessageKey } from "./i18n.js";

export interface TargetLanguage {
  code: string;
  labelKey: MessageKey;
  nativeName: string;
  englishName: string;
  wikiCode: string;
  wikidataCodes: string[];
  searchHint: string;
}

export const DEFAULT_TARGET_LANGUAGE = "en";

export const TARGET_LANGUAGES: readonly TargetLanguage[] = [
  {
    code: "zh-CN",
    labelKey: "langZhCN",
    nativeName: "简体中文",
    englishName: "Simplified Chinese",
    wikiCode: "zh",
    wikidataCodes: ["zh-hans", "zh-cn", "zh"],
    searchHint: "中文 译名"
  },
  {
    code: "zh-TW",
    labelKey: "langZhTW",
    nativeName: "繁體中文",
    englishName: "Traditional Chinese",
    wikiCode: "zh",
    wikidataCodes: ["zh-hant", "zh-tw", "zh-hk", "zh"],
    searchHint: "繁體中文 譯名"
  },
  {
    code: "en",
    labelKey: "langEn",
    nativeName: "English",
    englishName: "English",
    wikiCode: "en",
    wikidataCodes: ["en"],
    searchHint: "English official name"
  },
  {
    code: "ja",
    labelKey: "langJa",
    nativeName: "日本語",
    englishName: "Japanese",
    wikiCode: "ja",
    wikidataCodes: ["ja"],
    searchHint: "日本語 正式名称"
  },
  {
    code: "ko",
    labelKey: "langKo",
    nativeName: "한국어",
    englishName: "Korean",
    wikiCode: "ko",
    wikidataCodes: ["ko"],
    searchHint: "한국어 공식 명칭"
  },
  {
    code: "fr",
    labelKey: "langFr",
    nativeName: "Français",
    englishName: "French",
    wikiCode: "fr",
    wikidataCodes: ["fr"],
    searchHint: "français nom officiel"
  },
  {
    code: "de",
    labelKey: "langDe",
    nativeName: "Deutsch",
    englishName: "German",
    wikiCode: "de",
    wikidataCodes: ["de"],
    searchHint: "Deutsch offizieller Name"
  },
  {
    code: "es",
    labelKey: "langEs",
    nativeName: "Español",
    englishName: "Spanish",
    wikiCode: "es",
    wikidataCodes: ["es"],
    searchHint: "español nombre oficial"
  },
  {
    code: "ru",
    labelKey: "langRu",
    nativeName: "Русский",
    englishName: "Russian",
    wikiCode: "ru",
    wikidataCodes: ["ru"],
    searchHint: "русский перевод"
  },
  {
    code: "pt",
    labelKey: "langPt",
    nativeName: "Português",
    englishName: "Portuguese",
    wikiCode: "pt",
    wikidataCodes: ["pt", "pt-br"],
    searchHint: "português tradução"
  },
  {
    code: "it",
    labelKey: "langIt",
    nativeName: "Italiano",
    englishName: "Italian",
    wikiCode: "it",
    wikidataCodes: ["it"],
    searchHint: "italiano nome ufficiale"
  },
  {
    code: "ar",
    labelKey: "langAr",
    nativeName: "العربية",
    englishName: "Arabic",
    wikiCode: "ar",
    wikidataCodes: ["ar"],
    searchHint: "بالعربية"
  }
] as const;

export function isSupportedTargetLanguage(code?: string | null): code is string {
  return typeof code === "string" && TARGET_LANGUAGES.some((lang) => lang.code === code);
}

export function resolveDefaultTargetLanguage(uiLanguage?: string | null): string {
  const normalized = (uiLanguage ?? getUiLanguage()).trim().replace(/_/g, "-").toLowerCase();
  if (normalized === "zh" || normalized.startsWith("zh-")) {
    if (
      normalized.includes("-tw") ||
      normalized.includes("-hk") ||
      normalized.includes("-mo") ||
      normalized.includes("-hant")
    ) {
      return "zh-TW";
    }
    return "zh-CN";
  }

  const base = normalized.split("-")[0];
  if (base) {
    const matched = TARGET_LANGUAGES.find((lang) => lang.code.toLowerCase() === base);
    if (matched) return matched.code;
  }

  return DEFAULT_TARGET_LANGUAGE;
}

export function getTargetLanguage(code?: string | null): TargetLanguage {
  const found = TARGET_LANGUAGES.find((lang) => lang.code === code);
  if (found) return found;
  const fallbackCode = resolveDefaultTargetLanguage();
  return (
    TARGET_LANGUAGES.find((lang) => lang.code === fallbackCode) ??
    TARGET_LANGUAGES.find((lang) => lang.code === DEFAULT_TARGET_LANGUAGE)!
  );
}

export function getTargetLanguageLabel(code?: string | null): string {
  const lang = getTargetLanguage(code);
  return t(lang.labelKey);
}

export function formatContextMenuTitle(code?: string | null): string {
  return t("contextMenuTitle", getTargetLanguageLabel(code));
}

export function formatContextMenuViewOriginalTitle(): string {
  return t("contextMenuViewOriginal");
}

export function formatContextMenuCancelTitle(): string {
  return t("contextMenuCancelTranslation");
}
