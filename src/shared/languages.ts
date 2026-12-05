export interface TargetLanguage {
  code: string;
  menuLabel: string;
  nativeName: string;
  englishName: string;
  wikiCode: string;
  wikidataCodes: string[];
  searchHint: string;
}

export const DEFAULT_TARGET_LANGUAGE = "zh-CN";

export const TARGET_LANGUAGES: readonly TargetLanguage[] = [
  {
    code: "zh-CN",
    menuLabel: "简体中文",
    nativeName: "简体中文",
    englishName: "Simplified Chinese",
    wikiCode: "zh",
    wikidataCodes: ["zh-hans", "zh-cn", "zh"],
    searchHint: "中文 译名"
  },
  {
    code: "zh-TW",
    menuLabel: "繁體中文",
    nativeName: "繁體中文",
    englishName: "Traditional Chinese",
    wikiCode: "zh",
    wikidataCodes: ["zh-hant", "zh-tw", "zh-hk", "zh"],
    searchHint: "繁體中文 譯名"
  },
  {
    code: "en",
    menuLabel: "英语",
    nativeName: "English",
    englishName: "English",
    wikiCode: "en",
    wikidataCodes: ["en"],
    searchHint: "English official name"
  },
  {
    code: "ja",
    menuLabel: "日语",
    nativeName: "日本語",
    englishName: "Japanese",
    wikiCode: "ja",
    wikidataCodes: ["ja"],
    searchHint: "日本語 正式名称"
  },
  {
    code: "ko",
    menuLabel: "韩语",
    nativeName: "한국어",
    englishName: "Korean",
    wikiCode: "ko",
    wikidataCodes: ["ko"],
    searchHint: "한국어 공식 명칭"
  },
  {
    code: "fr",
    menuLabel: "法语",
    nativeName: "Français",
    englishName: "French",
    wikiCode: "fr",
    wikidataCodes: ["fr"],
    searchHint: "français nom officiel"
  },
  {
    code: "de",
    menuLabel: "德语",
    nativeName: "Deutsch",
    englishName: "German",
    wikiCode: "de",
    wikidataCodes: ["de"],
    searchHint: "Deutsch offizieller Name"
  },
  {
    code: "es",
    menuLabel: "西班牙语",
    nativeName: "Español",
    englishName: "Spanish",
    wikiCode: "es",
    wikidataCodes: ["es"],
    searchHint: "español nombre oficial"
  },
  {
    code: "ru",
    menuLabel: "俄语",
    nativeName: "Русский",
    englishName: "Russian",
    wikiCode: "ru",
    wikidataCodes: ["ru"],
    searchHint: "русский перевод"
  },
  {
    code: "pt",
    menuLabel: "葡萄牙语",
    nativeName: "Português",
    englishName: "Portuguese",
    wikiCode: "pt",
    wikidataCodes: ["pt", "pt-br"],
    searchHint: "português tradução"
  },
  {
    code: "it",
    menuLabel: "意大利语",
    nativeName: "Italiano",
    englishName: "Italian",
    wikiCode: "it",
    wikidataCodes: ["it"],
    searchHint: "italiano nome ufficiale"
  },
  {
    code: "ar",
    menuLabel: "阿拉伯语",
    nativeName: "العربية",
    englishName: "Arabic",
    wikiCode: "ar",
    wikidataCodes: ["ar"],
    searchHint: "بالعربية"
  }
] as const;

export function getTargetLanguage(code?: string | null): TargetLanguage {
  const found = TARGET_LANGUAGES.find((lang) => lang.code === code);
  return found ?? TARGET_LANGUAGES[0]!;
}

export function formatContextMenuTitle(code?: string | null): string {
  const lang = getTargetLanguage(code);
  return `YouCanRead：翻译为${lang.menuLabel}`;
}
