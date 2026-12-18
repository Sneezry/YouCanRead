export interface GitHubUser {
  login: string;
  name: string | null;
  avatarUrl: string;
}

export type InferenceProvider = "copilot" | "github-models";

export interface GitHubAuthState {
  accessToken: string;
  user: GitHubUser;
  provider: InferenceProvider;
  apiBaseUrl?: string;
}

export interface DeviceFlowState {
  status: "idle" | "pending" | "authorized" | "error";
  userCode?: string;
  verificationUri?: string;
  expiresAt?: number;
  error?: string;
}

export interface ModelOption {
  id: string;
  name: string;
  vendor?: string;
  category?: string;
  provider: InferenceProvider;
  endpoint: "chat-completions" | "responses";
  supportsTools?: boolean;
}

export type TranslationStyle = "balanced" | "professional" | "casual" | "humorous";

export type StyleCacheBehavior = "reuse" | "update";

export interface ExtensionSettings {
  auth: GitHubAuthState | null;
  selectedModel: string;
  targetLanguage: string;
  translationStyle: TranslationStyle;
  styleCacheBehavior: StyleCacheBehavior;
  completionSoundEnabled: boolean;
  progressSoundEnabled: boolean;
  cachedModels: ModelOption[];
  cacheMaxSizeMb: number;
}

export interface PageLinkHint {
  text: string;
  href: string;
}

export interface AlternateLocaleLink {
  hreflang: string;
  href: string;
}

export interface PageDigest {
  url: string;
  title: string;
  lang: string;
  siteName: string;
  description: string;
  headings: string[];
  sampleText: string;
  candidateTerms: string[];
  breadcrumbs?: string[];
  tags?: string[];
  keyLinks?: PageLinkHint[];
  navLinks?: PageLinkHint[];
  alternateLocales?: AlternateLocaleLink[];
  structuredEntities?: string[];
}

export interface PageContextInfo {
  website?: string;
  contentType?: string;
  domain?: string;
  franchise?: string;
  product?: string;
  publisher?: string;
  topic?: string;
  officialSites?: string[];
}

export type GlossaryConfidence = "high" | "medium" | "low";

export type GlossarySourceType = "user" | "official" | "wiki" | "community" | "model";

export type GlossaryOriginLayer = "user" | "pack" | "auto";

/**
 * Coarse real-world category hook reserved for future broad-category community packs
 * (e.g. GitHub Release packs split by major domain while chunked internally by context).
 */
export type GlossaryBroadCategory =
  | "games"
  | "software"
  | "science"
  | "medicine"
  | "finance"
  | "legal"
  | "media"
  | "general";

export interface GlossaryEntry {
  source: string;
  target: string;
  note?: string;
  canonicalName?: string;
  entityType?: string;
  domain?: string;
  confidence?: GlossaryConfidence;
  verified?: boolean;
  sourceType?: GlossarySourceType;
  sourceUrl?: string;
  learnedFromDomain?: string;
}

export interface GlossaryContext {
  id: string;
  displayName: string;
  canonicalName?: string;
  aliases: string[];
  broadCategory?: GlossaryBroadCategory;
  wikidataId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface StoredGlossaryEntry {
  id: string;
  targetLanguage: string;
  contextId: string;
  source: string;
  normSource: string;
  target: string;
  canonicalName?: string;
  normCanonical?: string;
  entityType?: string;
  note?: string;
  originLayer: GlossaryOriginLayer;
  sourceType: GlossarySourceType;
  verified: boolean;
  confidence?: GlossaryConfidence;
  sourceUrl?: string;
  /** Local-only provenance; stripped from any future share/patch export. */
  learnedFromDomain?: string;
  /** Reserved hooks for future community pack / incremental chunk sync. */
  packId?: string;
  chunkHash?: string;
  wikidataId?: string;
  /** Tombstone preventing auto-learned or pack ingestion from resurrecting user-deleted terms. */
  deleted?: boolean;
  deletedAt?: number;
  createdAt: number;
  updatedAt: number;
}

/** Reserved metadata table schema for future imported / subscribed community packs. */
export interface GlossaryPackRecord {
  id: string;
  name: string;
  broadCategory?: GlossaryBroadCategory;
  targetLanguage: string;
  version: string;
  mode: "local-import" | "subscribed";
  sourceUrl?: string;
  etag?: string;
  chunkHashes?: Record<string, string>;
  enabled: boolean;
  updatedAt: number;
}

/** Open schema hook for future partial/incremental context export & patch sharing. */
export interface GlossaryPatchDocument {
  schemaVersion: 1;
  targetLanguage: string;
  context: {
    id: string;
    displayName: string;
    canonicalName?: string;
    aliases: string[];
    broadCategory?: GlossaryBroadCategory;
    wikidataId?: string;
  };
  entries: Array<{
    source: string;
    target: string;
    canonicalName?: string;
    entityType?: string;
    note?: string;
    sourceType: GlossarySourceType;
    sourceUrl?: string;
    wikidataId?: string;
  }>;
}

export interface GlossaryContextSummary extends GlossaryContext {
  termCount: number;
  userTermCount: number;
  autoTermCount: number;
  packTermCount: number;
  languages: string[];
  lastUpdatedAt: number;
}

export interface GlossaryStats {
  totalTerms: number;
  contextCount: number;
  userTerms: number;
  autoTerms: number;
  packTerms: number;
  languages: string[];
}

export interface GlossarySnapshot {
  contexts: GlossaryContextSummary[];
  entries: StoredGlossaryEntry[];
  stats: GlossaryStats;
}

export type GlossarySortBy = "updated" | "source" | "target" | "context";
export type GlossarySortDir = "asc" | "desc";

export interface GlossaryOverview {
  contexts: GlossaryContextSummary[];
  stats: GlossaryStats;
}

export interface GlossaryTermsQuery {
  contextId?: string;
  targetLanguage?: string;
  origin?: "" | GlossaryOriginLayer;
  search?: string;
  sortBy?: GlossarySortBy;
  sortDir?: GlossarySortDir;
  page?: number;
  pageSize?: number;
}

export interface GlossaryTermsPage {
  items: StoredGlossaryEntry[];
  totalMatching: number;
  page: number;
  pageSize: number;
  totalPages: number;
  contextNames: Record<string, string>;
}

export interface UpsertGlossaryTermInput {
  previousId?: string;
  targetLanguage: string;
  contextId?: string;
  contextName?: string;
  source: string;
  target: string;
  canonicalName?: string;
  entityType?: string;
  note?: string;
  sourceUrl?: string;
  learnedFromDomain?: string;
  broadCategory?: GlossaryBroadCategory;
}

export interface TabGlossaryTermItem {
  id?: string;
  contextId: string;
  contextDisplayName: string;
  source: string;
  target: string;
  originLayer: GlossaryOriginLayer;
  sourceType?: GlossarySourceType;
  verified?: boolean;
  sourceUrl?: string;
  note?: string;
  canonicalName?: string;
}

export interface TabGlossaryContext {
  tabId: number;
  url: string;
  domain: string;
  targetLanguage: string;
  contextId: string;
  contextDisplayName: string;
  matchedContextIds?: string[];
  terms: TabGlossaryTermItem[];
  updatedAt: number;
}

export interface TranslationBrief {
  domain: string;
  pageContext?: PageContextInfo;
  summary: string;
  tone: string;
  styleRules: string[];
  glossary: GlossaryEntry[];
  searchedTerms?: string[];
}

export type TextBlockRole =
  | "title"
  | "heading"
  | "paragraph"
  | "list-item"
  | "table-cell"
  | "ui"
  | "caption"
  | "placeholder"
  | "other";

export interface TranslationUnit {
  id: string;
  text: string;
  role: TextBlockRole;
  hasSlots: boolean;
  slotCount: number;
}

export interface SerializedIdentityCacheEntry {
  exactId: string;
  structuralId: string;
  contentId: string;
  source: string;
  translated: string;
  role: TextBlockRole;
  hasSlots: boolean;
  slotCount: number;
  siblingTokens?: string[];
  ariaRole?: string;
  updatedAt: number;
}

export interface IdentityCacheSnapshot {
  modelId: string;
  translationStyle?: TranslationStyle;
  routeEntries: SerializedIdentityCacheEntry[];
  originUiEntries: SerializedIdentityCacheEntry[];
  /**
   * Read-only fallback entries loaded from other translation styles when
   * `styleCacheBehavior === "reuse"`. Never written back to the current style.
   */
  fallbackRouteEntries?: SerializedIdentityCacheEntry[];
  fallbackOriginUiEntries?: SerializedIdentityCacheEntry[];
}

export interface ContentCacheQueryItem {
  id: string;
  source: string;
  role: TextBlockRole;
  hasSlots: boolean;
  slotCount: number;
}

export interface ContentCacheLookupResult {
  hits: Record<string, string>;
  /**
   * Block IDs within `hits` that were satisfied via cross-style fallback
   * and must NOT be written back into the current style's persistent cache.
   */
  fallbackIds: string[];
}

export interface DomainCacheSummary {
  domain: string;
  totalBytes: number;
  routeBundleCount: number;
  originUiBundleCount: number;
  contentEntryCount: number;
  briefCount: number;
  glossaryCount: number;
  entryCount: number;
  styles: TranslationStyle[];
  lastUsedAt: number;
  updatedAt: number;
}

export interface CacheDomainsSnapshot {
  stats: PersistentCacheStats;
  domains: DomainCacheSummary[];
}

export interface ClearDomainCacheResult {
  domain: string;
  deletedCount: number;
  stats: PersistentCacheStats;
  domains: DomainCacheSummary[];
}

export interface PersistentCacheStats {
  enabled: boolean;
  maxBytes: number;
  maxSizeMb: number;
  totalBytes: number;
  totalRawBytes: number;
  bundleCount: number;
  routeBundleCount: number;
  originUiBundleCount: number;
  contentEntryCount: number;
  briefCount: number;
  glossaryCount: number;
  hitCount: number;
  savedChars: number;
  lastCleanupAt: number;
  updatedAt: number;
}

export interface LlmTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export type TokenUsageStage = "context" | "translation";

export interface TokenCounterSet {
  requestCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface ModelTokenUsage extends TokenCounterSet {
  modelId: string;
  modelName: string;
  vendor?: string;
  provider: InferenceProvider;
  contextRequests: number;
  translationRequests: number;
  contextTokens: number;
  translationTokens: number;
  lastUsedAt: number;
}

export interface PageSessionTokenUsage extends TokenCounterSet {
  sessionId: string;
  modelId: string;
  modelName: string;
  targetLanguage: string;
  contextRequests: number;
  translationRequests: number;
  startedAt: number;
  lastUsedAt: number;
}

export interface PageTokenUsageRecord {
  routeKey: string;
  url: string;
  origin: string;
  hostname: string;
  title: string;
  targetLanguage: string;
  firstUsedAt: number;
  lastUsedAt: number;
  totals: TokenCounterSet;
  stages: {
    context: TokenCounterSet;
    translation: TokenCounterSet;
  };
  byModel: Record<string, ModelTokenUsage>;
  recentSessions: PageSessionTokenUsage[];
}

export interface TokenUsageStore {
  version: 1;
  updatedAt: number;
  totals: TokenCounterSet;
  byModel: Record<string, ModelTokenUsage>;
  pages: Record<string, PageTokenUsageRecord>;
}

export interface BatchTranslatePayload {
  sessionId: string;
  targetLanguage: string;
  translationStyle?: TranslationStyle;
  brief: TranslationBrief;
  /**
   * Supplemental verified local glossary entries matched against this batch's actual text
   * (e.g. terms appearing below the fold, in sidebars, or omitted from Stage 2's top-of-page digest).
   * Passed via the user message so the shared system prompt stays byte-stable for KV caching.
   */
  batchGlossary?: GlossaryEntry[];
  pageUrl?: string;
  pageTitle?: string;
  precedingContext?: string;
  cacheKey?: string;
  multiBatch?: boolean;
  items: TranslationUnit[];
}

export type BackgroundRequest =
  | { type: "GET_SETTINGS" }
  | { type: "START_GITHUB_LOGIN" }
  | { type: "CANCEL_GITHUB_LOGIN" }
  | { type: "GET_DEVICE_FLOW_STATE" }
  | { type: "LOGOUT_GITHUB" }
  | { type: "REFRESH_MODELS" }
  | { type: "SET_MODEL"; modelId: string }
  | { type: "SET_TARGET_LANGUAGE"; languageCode: string }
  | { type: "SET_TRANSLATION_STYLE"; style: TranslationStyle }
  | { type: "SET_STYLE_CACHE_BEHAVIOR"; behavior: StyleCacheBehavior }
  | { type: "SET_CACHE_MAX_SIZE_MB"; maxSizeMb: number }
  | { type: "GET_CACHE_STATS" }
  | { type: "GET_CACHE_DOMAINS" }
  | { type: "GET_DOMAIN_CACHE_INFO"; domain: string }
  | { type: "CLEAR_DOMAIN_CACHE"; domain: string }
  | { type: "CLEAR_PERSISTENT_CACHE" }
  | { type: "OPEN_OPTIONS_PAGE" }
  | {
      type: "PREPARE_PAGE_CONTEXT";
      sessionId: string;
      targetLanguage: string;
      translationStyle?: TranslationStyle;
      digest: PageDigest;
      reason?: "initial" | "spa-navigation";
    }
  | {
      type: "GET_TAB_CONTEXT";
      sessionId: string;
      targetLanguage: string;
      translationStyle?: TranslationStyle;
    }
  | {
      type: "GET_ORIGIN_UI_CACHE";
      origin: string;
      targetLanguage: string;
      translationStyle?: TranslationStyle;
    }
  | {
      type: "SAVE_ORIGIN_UI_CACHE";
      origin: string;
      targetLanguage: string;
      translationStyle?: TranslationStyle;
      entries: Record<string, string>;
    }
  | {
      type: "GET_IDENTITY_CACHE";
      origin: string;
      routeKey: string;
      targetLanguage: string;
      translationStyle?: TranslationStyle;
    }
  | {
      type: "SAVE_IDENTITY_CACHE";
      origin: string;
      routeKey: string;
      targetLanguage: string;
      translationStyle?: TranslationStyle;
      routeEntries: SerializedIdentityCacheEntry[];
      originUiEntries: SerializedIdentityCacheEntry[];
      cacheHits?: { count: number; chars: number };
    }
  | {
      type: "LOOKUP_CONTENT_CACHE";
      origin: string;
      targetLanguage: string;
      translationStyle?: TranslationStyle;
      items: ContentCacheQueryItem[];
    }
  | {
      type: "TRANSLATE_BATCH";
      payload: BatchTranslatePayload;
    }
  | {
      type: "ABORT_SESSION";
      sessionId: string;
    }
  | {
      type: "REPORT_TAB_PROGRESS";
      sessionId: string;
      status: Exclude<TabProgressStatus, "idle">;
      message: string;
      progress?: number;
      targetLanguage?: string;
      targetLanguageLabel?: string;
      pageState?: PageTranslationState;
      playCompletionSound?: boolean;
    }
  | {
      type: "CLEAR_TAB_PROGRESS";
      sessionId?: string;
    }
  | {
      type: "GET_TAB_PROGRESS";
      tabId: number;
    }
  | {
      type: "TRIGGER_TAB_TRANSLATION";
      tabId: number;
      mode?: TriggerTranslationMode;
    }
  | {
      type: "CANCEL_TAB_TRANSLATION";
      tabId: number;
    }
  | {
      type: "RESTORE_TAB_ORIGINAL";
      tabId: number;
    }
  | { type: "GET_TOKEN_USAGE" }
  | { type: "CLEAR_TOKEN_USAGE" }
  | { type: "GET_GLOSSARY_SNAPSHOT"; targetLanguage?: string; contextId?: string }
  | { type: "GET_GLOSSARY_OVERVIEW" }
  | { type: "QUERY_GLOSSARY_TERMS"; query: GlossaryTermsQuery }
  | {
      type: "UPSERT_GLOSSARY_TERM";
      entry: UpsertGlossaryTermInput;
      invalidateDomain?: string;
    }
  | {
      type: "DELETE_GLOSSARY_TERMS";
      ids: string[];
      invalidateDomain?: string;
    }
  | {
      type: "MOVE_GLOSSARY_TERMS";
      ids: string[];
      targetContextId?: string;
      targetContextName?: string;
    }
  | {
      type: "RENAME_GLOSSARY_CONTEXT";
      contextId: string;
      displayName: string;
      aliases?: string[];
    }
  | {
      type: "MERGE_GLOSSARY_CONTEXTS";
      sourceContextId: string;
      targetContextId: string;
    }
  | {
      type: "DELETE_GLOSSARY_CONTEXT";
      contextId: string;
    }
  | {
      type: "GET_TAB_GLOSSARY_CONTEXT";
      tabId: number;
    };

export type TabProgressStatus = "idle" | "progress" | "done" | "warning" | "error" | "info";

export type PageTranslationState = "idle" | "translating" | "translated";

export type TriggerTranslationMode = "toggle" | "start" | "restart";

export interface TabProgressState {
  tabId: number;
  sessionId: string;
  status: TabProgressStatus;
  message: string;
  progress?: number;
  targetLanguage?: string;
  targetLanguageLabel?: string;
  pageState?: PageTranslationState;
  updatedAt: number;
}

export type ContextProgressStage = "analyzing" | "searching" | "refining";

export type TranslationSound = "completion" | "progress";

export interface TranslationSoundMessage {
  type: "TRANSLATION_SOUND";
  action: TranslationSound | "stop-progress";
  tabId: number;
}

export type ContentMessage =
  | {
      type: "TRIGGER_PAGE_TRANSLATION";
      targetLanguage: string;
      targetLanguageLabel: string;
      sessionId: string;
      modelId?: string;
      translationStyle?: TranslationStyle;
      styleCacheBehavior?: StyleCacheBehavior;
      mode?: TriggerTranslationMode;
    }
  | {
      type: "CANCEL_PAGE_TRANSLATION";
    }
  | {
      type: "RESTORE_PAGE_ORIGINAL";
    }
  | {
      type: "CACHE_INVALIDATED";
      domain?: string;
      terms?: string[];
      expectedTargetsByTerm?: Record<string, string | string[]>;
      preserveActiveBrief?: boolean;
    }
  | {
      type: "CONTEXT_PROGRESS";
      sessionId: string;
      stage: ContextProgressStage;
      message: string;
      terms?: string[];
    };

export interface BackgroundResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}
