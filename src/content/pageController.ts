import { isEligibleForContentIndex } from "../shared/cachePolicy.js";
import { t } from "../shared/i18n.js";
import { computeTranslationProgress, contextStageToProgress } from "../shared/progress.js";
import {
  BackgroundTransportError,
  isExtensionContextValid,
  sendRuntimeMessage,
  ServiceWorkerKeepalive,
  type SendRuntimeMessageOptions
} from "../shared/runtimeMessaging.js";
import {
  compileTermMatcher,
  isCachedBlockStaleAtReadTime,
  type CompiledTermMatcher
} from "../shared/termMatch.js";
import {
  DEFAULT_STYLE_CACHE_BEHAVIOR,
  DEFAULT_TRANSLATION_STYLE,
  getStyleCacheSuffix,
  normalizeStyleCacheBehavior,
  normalizeTranslationStyle
} from "../shared/translationStyle.js";
import type {
  BackgroundRequest,
  ContentCacheLookupResult,
  ContentCacheQueryItem,
  ContextProgressStage,
  IdentityCacheSnapshot,
  StyleCacheBehavior,
  TabProgressStatus,
  TranslationBrief,
  TranslationStyle,
  TranslationUnit,
  TriggerTranslationMode
} from "../shared/types.js";
import {
  classifyUrlChange,
  extractDomainFromUrl,
  extractRouteSignature,
  normalizeCacheDomain
} from "../shared/urlRoute.js";
import {
  computeBatchDedupeKey,
  computeBlockIdentities,
  computeDocumentTitleIdentity,
  computePlaceholderIdentity,
  TranslationIdentityCache,
  type BlockIdentity,
  type IdentityCacheScope
} from "./blockIdentity.js";
import {
  applyTranslationToBlock,
  extractPageDigest,
  extractTranslatableContent,
  isTranslatableText,
  splitBlockIntoSingleNodeBlocks,
  toTranslationUnit,
  type ExtractedPlaceholder,
  type ExtractedTextBlock
} from "./domExtractor.js";
import { PageProgressIndicator } from "./progressIndicator.js";
import { TranslationOverlay } from "./translationOverlay.js";

const FIRST_BATCH_MAX_ITEMS = 10;
const FIRST_BATCH_MAX_CHARS = 1200;
const BATCH_MAX_ITEMS = 36;
const BATCH_MAX_CHARS = 4800;
const MAX_CONCURRENCY = 3;
const MUTATION_DEBOUNCE_MS = 350;
const LAZY_TRANSLATE_THRESHOLD = 40;
const LAZY_FLUSH_DEBOUNCE_MS = 120;
const SPA_SETTLE_DEBOUNCE_MS = 650;
const SPA_CONTENT_RETRY_DEBOUNCE_MS = 350;
const LIVE_TICKER_WINDOW_MS = 10_000;
const LIVE_TICKER_MAX_TEXT_MUTATIONS = 2;
const LIVE_TICKER_MAX_LEAF_MUTATIONS = 3;
const FAST_REAPPLY_WINDOW_MS = 2_000;
const FAST_REAPPLY_MAX_PER_NODE = 5;
const DYNAMIC_LAZY_THRESHOLD = 16;
export const DYNAMIC_MAX_BLOCKS_PER_ROUTE = 2_000;
export const DYNAMIC_MAX_CHARS_PER_ROUTE = 120_000;
const BRIEF_RECOVERY_COOLDOWN_MS = 10_000;
const MIN_SUBFRAME_WIDTH = 120;
const MIN_SUBFRAME_HEIGHT = 80;
const DETACHED_PRUNE_THRESHOLD = 600;
const INLINE_WRAPPER_TAGS = new Set([
  "SPAN",
  "B",
  "STRONG",
  "I",
  "EM",
  "SMALL",
  "MARK",
  "U",
  "S",
  "SUB",
  "SUP",
  "FONT",
  "ABBR",
  "TIME"
]);

type CompletionWarning = "statusPartialFailure" | "statusPartialDynamicFailure" | "statusDynamicPaused";

interface NavigationLikeEventTarget {
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

interface ExtraBatchItems {
  docTitle?: string;
  placeholders?: ExtractedPlaceholder[];
}

interface PreparedExtras {
  docTitle?: string;
  docTitleIdentity?: BlockIdentity;
  uniquePlaceholders: ExtractedPlaceholder[];
  placeholderGroups: Map<string, ExtractedPlaceholder[]>;
  placeholderIdentities: Map<ExtractedPlaceholder, BlockIdentity>;
}

interface MutationFrequencyStat {
  windowStart: number;
  count: number;
  ignored: boolean;
}

interface FastReapplyStat {
  windowStart: number;
  count: number;
}

export interface BatchGroup {
  blocks: ExtractedTextBlock[];
  precedingContext?: string;
}

export interface ViewportPartition {
  eager: ExtractedTextBlock[];
  deferred: ExtractedTextBlock[];
}

export function computePromptCacheKey(seed: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const hex2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `ycr_${hex1}${hex2}`;
}

export function prioritizeBlocksByViewport(
  blocks: ExtractedTextBlock[],
  viewportHeight: number
): ExtractedTextBlock[] {
  const scored = blocks.map((block, index) => {
    let tier = 2;
    let top = Number.MAX_SAFE_INTEGER;
    try {
      const rect = block.container.getBoundingClientRect();
      top = rect.top;
      if (rect.width === 0 && rect.height === 0) {
        tier = 2;
      } else if (rect.bottom >= -120 && rect.top <= viewportHeight + 120) {
        tier = 0;
      } else if (rect.bottom >= -viewportHeight * 2 && rect.top <= viewportHeight * 3) {
        tier = 1;
      }
    } catch {
      tier = 2;
    }
    return { block, tier, top, index };
  });

  scored.sort((a, b) => a.tier - b.tier || a.index - b.index);
  return scored.map((entry) => entry.block);
}

export function partitionBlocksForViewport(
  blocks: ExtractedTextBlock[],
  viewportHeight: number,
  threshold = LAZY_TRANSLATE_THRESHOLD
): ViewportPartition {
  const prioritized = prioritizeBlocksByViewport(blocks, viewportHeight);
  if (prioritized.length <= threshold) {
    return { eager: prioritized, deferred: [] };
  }

  const margin = Math.max(viewportHeight, 600) * 1.5;
  const eager: ExtractedTextBlock[] = [];
  const deferred: ExtractedTextBlock[] = [];

  for (const block of prioritized) {
    let nearViewport = false;
    try {
      const rect = block.container.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        nearViewport = rect.bottom >= -margin && rect.top <= viewportHeight + margin;
      }
    } catch {
      nearViewport = false;
    }

    if (nearViewport) {
      eager.push(block);
    } else {
      deferred.push(block);
    }
  }

  // Fallback for synthetic/non-layouted DOMs where getBoundingClientRect() returns 0x0
  if (eager.length === 0) {
    return {
      eager: prioritized.slice(0, threshold),
      deferred: prioritized.slice(threshold)
    };
  }

  return { eager, deferred };
}

export function buildBatches(orderedBlocks: ExtractedTextBlock[]): BatchGroup[] {
  const batches: BatchGroup[] = [];
  let current: ExtractedTextBlock[] = [];
  let currentChars = 0;
  let lastPlainText = "";

  const flush = () => {
    if (current.length === 0) return;
    const precedingContext = lastPlainText || undefined;
    batches.push({ blocks: current, precedingContext });
    lastPlainText = current[current.length - 1]?.plainText ?? lastPlainText;
    current = [];
    currentChars = 0;
  };

  for (const block of orderedBlocks) {
    const isFirst = batches.length === 0;
    const maxItems = isFirst ? FIRST_BATCH_MAX_ITEMS : BATCH_MAX_ITEMS;
    const maxChars = isFirst ? FIRST_BATCH_MAX_CHARS : BATCH_MAX_CHARS;
    const len = block.serializedText.length;

    if (current.length > 0 && (current.length >= maxItems || currentChars + len > maxChars)) {
      flush();
    }
    current.push(block);
    currentChars += len;
  }
  flush();

  return batches;
}

function sendToBackground<T>(
  message: BackgroundRequest,
  options?: SendRuntimeMessageOptions
): Promise<T> {
  return sendRuntimeMessage<T>(message, options);
}

function isObservedRootConnected(root: Node): boolean {
  if ("host" in root) {
    return Boolean((root as ShadowRoot).host?.isConnected);
  }
  return Boolean(root.isConnected);
}

export class PageTranslationController {
  private state: "idle" | "translating" | "translated" = "idle";
  private activeLanguage: string | null = null;
  private activeLanguageLabel = "";
  private activeModelId = "default";
  private activeStyle: TranslationStyle = DEFAULT_TRANSLATION_STYLE;
  private activeStyleCacheBehavior: StyleCacheBehavior = DEFAULT_STYLE_CACHE_BEHAVIOR;
  private activeSessionId: string | null = null;
  private rootSessionId: string | null = null;
  private activeBrief: TranslationBrief | null = null;
  private activeCacheKey: string | undefined = undefined;
  private activeIdentityScope: IdentityCacheScope | null = null;
  private activeRouteUrl: string | null = null;
  private runToken = 0;
  private spaRouteCounter = 0;

  private originalNodeText = new WeakMap<Text, string>();
  private appliedNodeText = new WeakMap<Text, string>();
  private nodeToContainer = new WeakMap<Text, Element>();
  private translatedNodeSet = new Set<Text>();
  private handledNodes = new WeakSet<Text>();

  private originalPlaceholders = new Map<HTMLInputElement | HTMLTextAreaElement, string>();
  private handledPlaceholders = new WeakSet<Element>();
  private originalTitle: string | null = null;
  private appliedTitle: string | null = null;

  // Hierarchical DOM identity cache (survives hover-menu unmount/remount, toggle, and SPA back-nav)
  private readonly identityCache = new TranslationIdentityCache();
  private pendingCacheHitsCount = 0;
  private pendingCacheHitsChars = 0;

  // Single shared MutationObserver + WeakSet<Node> prevents leaking detached ShadowRoots on Web Component sites
  private mutationObserver: MutationObserver | null = null;
  private observedRoots = new WeakSet<Node>();
  private mutationTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingDynamicRoots = new Set<Element>();
  private isFlushingDynamic = false;
  private pendingFastCacheRoots = new Set<Element>();
  private fastCacheScheduled = false;
  private dirtyCharacterNodes = new WeakSet<Text>();
  private addedNodeParentHint = new WeakMap<Element, Element>();
  private fastReapplyStats = new WeakMap<Text, FastReapplyStat>();
  private isApplyingDom = false;
  private dynamicCounter = 0;

  // MV3 Service Worker keepalive port (active only while visible & translating/translated on top frame)
  private readonly swKeepalive = new ServiceWorkerKeepalive();

  // On-demand TranslationBrief recovery if an SPA context reload failed transiently
  private briefRecoveryPromise: Promise<TranslationBrief | null> | null = null;
  private lastBriefRecoveryFailureAt = 0;

  // P0 guardrails: live-ticker frequency filter & per-route dynamic budget
  private textMutationStats = new WeakMap<Text, MutationFrequencyStat>();
  private leafMutationStats = new WeakMap<Element, MutationFrequencyStat>();
  private dynamicBlocksUsed = 0;
  private dynamicCharsUsed = 0;
  private dynamicBudgetNotified = false;

  private visibilityListenerAttached = false;

  // P0 SPA virtual-route monitor
  private routeListenersAttached = false;
  private spaReloadTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSpaRouteReload = false;

  // P1 viewport-driven lazy translation
  private lazyObserver: IntersectionObserver | null = null;
  private lazyScrollAttached = false;
  private lazyScrollTimer: ReturnType<typeof setTimeout> | null = null;
  private deferredByContainer = new Map<Element, ExtractedTextBlock[]>();
  private deferredNodes = new WeakSet<Text>();
  private pendingLazyBlocks = new Set<ExtractedTextBlock>();
  private lazyFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private isFlushingLazy = false;

  private readonly onLazyScroll = (): void => {
    if (this.deferredByContainer.size === 0 && this.pendingLazyBlocks.size === 0) {
      return;
    }
    if (this.lazyScrollTimer) clearTimeout(this.lazyScrollTimer);
    this.lazyScrollTimer = setTimeout(() => {
      this.lazyScrollTimer = null;
      this.promoteVisibleDeferredBlocks();
      if (this.pendingLazyBlocks.size > 0 && this.state === "translated") {
        this.scheduleLazyFlush();
      }
      this.reportCompletionIfIdle();
    }, LAZY_FLUSH_DEBOUNCE_MS);
  };

  private readonly retryingBlocks = new Map<ExtractedTextBlock, () => boolean>();
  private readonly overlay = new TranslationOverlay((block, isCurrent) => {
    void this.retryFailedBlock(block, isCurrent);
  });
  private readonly progressIndicator = new PageProgressIndicator();
  private incrementalNoticeCounter = 0;
  private lastProgressSignature = "";
  private pendingCompletion: { sessionId: string; warning?: CompletionWarning; playSound: boolean } | null = null;

  private readonly getOriginalTextForNode = (node: Text): string | undefined =>
    this.originalNodeText.get(node);

  private readonly onPageHide = (): void => {
    this.swKeepalive.stop();
  };

  private syncSwKeepalive(): void {
    const shouldRun =
      window === window.top &&
      (this.state === "translating" || this.state === "translated") &&
      this.isPageVisible();
    if (shouldRun) {
      this.swKeepalive.start();
    } else {
      this.swKeepalive.stop();
    }
  }

  private readonly onVisibilityChange = (): void => {
    this.syncSwKeepalive();
    if (!this.isPageVisible()) return;

    if (this.pendingSpaRouteReload) {
      this.scheduleSpaRouteReload(SPA_CONTENT_RETRY_DEBOUNCE_MS);
      return;
    }

    if (this.state === "translated") {
      if (this.deferredByContainer.size > 0) {
        this.promoteVisibleDeferredBlocks();
      }
      if (this.pendingLazyBlocks.size > 0) {
        this.scheduleLazyFlush();
      }
      this.schedulePendingMutationWork();
    }
  };

  private readonly onPotentialUrlChange = (): void => {
    this.handlePotentialUrlChange();
  };

  async handleTrigger(
    targetLanguage: string,
    targetLanguageLabel: string,
    sessionId: string,
    modelId?: string,
    mode: TriggerTranslationMode = "toggle",
    translationStyle?: TranslationStyle,
    styleCacheBehavior?: StyleCacheBehavior
  ): Promise<void> {
    const resolvedStyle = normalizeTranslationStyle(translationStyle);
    const resolvedStyleCacheBehavior = normalizeStyleCacheBehavior(styleCacheBehavior);
    const sameConfig =
      this.activeLanguage === targetLanguage &&
      this.activeStyle === resolvedStyle &&
      this.activeStyleCacheBehavior === resolvedStyleCacheBehavior;

    if (mode === "toggle") {
      // Toggle off if already translated with the same language and style
      if (this.state === "translated" && sameConfig) {
        this.restoreAll();
        return;
      }

      // Cancel if currently translating
      if (this.state === "translating") {
        this.cancelActiveSession();
        this.restoreAll();
        return;
      }
    } else if (mode === "start") {
      if (this.state === "translating") {
        return;
      }
      if (this.state === "translated" && sameConfig) {
        return;
      }
    } else if (mode === "restart") {
      if (this.state === "translating") {
        this.cancelActiveSession();
      }
      if (this.state !== "idle") {
        this.restoreAll();
      }
    }

    // If switching from another target language or translation style, restore originals first
    if (this.state === "translated") {
      this.restoreAll();
    }

    // Guardrail: skip tiny/hidden utility iframes (tracking pixels, hidden OAuth frames, badges)
    if (window !== window.top && this.isTinyOrHiddenSubframe()) {
      this.state = "idle";
      return;
    }

    const token = ++this.runToken;
    this.state = "translating";
    this.activeLanguage = targetLanguage;
    this.activeLanguageLabel = targetLanguageLabel;
    if (modelId) {
      this.activeModelId = modelId;
    }
    this.activeStyle = resolvedStyle;
    this.activeStyleCacheBehavior = resolvedStyleCacheBehavior;
    this.activeSessionId = sessionId;
    this.rootSessionId = sessionId;
    this.activeBrief = null;
    this.activeCacheKey = undefined;
    this.activeIdentityScope = this.computeCurrentIdentityScope(targetLanguage);
    this.activeRouteUrl = window.location.href;
    this.pendingSpaRouteReload = false;
    this.pendingCompletion = null;
    this.resetDynamicBudget();
    this.pendingDynamicRoots.clear();
    this.pendingFastCacheRoots.clear();
    this.fastCacheScheduled = false;
    this.clearLazyBlocks();

    this.attachVisibilityListener();
    if (window === window.top) {
      this.attachRouteListeners();
    }
    this.syncSwKeepalive();

    await this.runTranslationPass({
      token,
      sessionId,
      targetLanguage,
      targetLanguageLabel,
      reason: "initial",
      idPrefix: "init"
    });
  }

  private async runTranslationPass(params: {
    token: number;
    sessionId: string;
    targetLanguage: string;
    targetLanguageLabel: string;
    reason: "initial" | "spa-navigation";
    idPrefix: string;
  }): Promise<void> {
    const { token, sessionId, targetLanguage, targetLanguageLabel, reason, idPrefix } = params;

    try {
      if (!document.body) {
        if (reason === "initial") this.state = "idle";
        return;
      }

      const extraction = extractTranslatableContent(document.body, {
        targetLanguageCode: targetLanguage,
        skipTextNodes: reason === "spa-navigation" ? this.handledNodes : undefined,
        skipPlaceholders: reason === "spa-navigation" ? this.handledPlaceholders : undefined,
        idPrefix
      });

      const currentTitle = document.title?.trim() ?? "";
      const hasTitle =
        window === window.top &&
        Boolean(currentTitle) &&
        currentTitle !== this.appliedTitle &&
        isTranslatableText(currentTitle, targetLanguage);

      if (extraction.blocks.length === 0 && extraction.placeholders.length === 0 && !hasTitle) {
        if (reason === "initial") {
          this.state = "idle";
          this.detachVisibilityListener();
          this.detachRouteListeners();
          this.syncSwKeepalive();
          this.reportTabProgress({
            sessionId,
            status: "info",
            message: t("statusNoTranslationNeeded")
          });
        } else {
          this.state = "translated";
          this.syncSwKeepalive();
        }
        return;
      }

      // Attach MutationObserver immediately so SPA / lazy content arriving during
      // long context analysis & web search is captured rather than missed.
      this.attachObserver(document.body);
      for (const shadowRoot of extraction.shadowRoots) {
        this.attachObserver(shadowRoot);
      }

      const viewportHeight = window.innerHeight || 900;
      const { eager, deferred } =
        typeof IntersectionObserver !== "undefined"
          ? partitionBlocksForViewport(extraction.blocks, viewportHeight)
          : {
              eager: prioritizeBlocksByViewport(extraction.blocks, viewportHeight),
              deferred: []
            };

      const startMsg =
        reason === "spa-navigation"
          ? t("progressAnalyzingNewPage")
          : t("progressAnalyzingPage");
      this.overlay.startSession(eager);
      this.reportTabProgress({
        sessionId,
        status: "progress",
        message: startMsg,
        progress: 8
      });

      const brief = await this.acquireBrief(
        sessionId,
        targetLanguage,
        extraction.blocks,
        reason
      );
      if (token !== this.runToken) return;

      // Sub-frames abort cleanly if the top frame did not provide a shared context
      if (!brief) {
        this.overlay.destroy();
        this.state = "idle";
        this.syncSwKeepalive();
        return;
      }

      // Hydrate persistent L2 identity cache AFTER Stage 2 finishes so any surgical
      // invalidation triggered by newly auto-learned glossary terms is reflected cleanly.
      await this.hydrateIdentityCache(targetLanguage);
      if (token !== this.runToken) return;

      this.activeBrief = brief;
      this.activeCacheKey = this.buildCacheKeyForCurrentPage(targetLanguage, brief);
      this.activeIdentityScope = this.computeCurrentIdentityScope(targetLanguage);
      this.pruneIdentityCacheAgainstBrief(brief);

      // Register far-offscreen blocks with IntersectionObserver for lazy translation on scroll
      if (deferred.length > 0) {
        this.registerDeferredBlocks(deferred);
      }

      this.overlay.transitionAll("analyzing", "queued");
      this.overlay.setStage("translating");

      let totalBlocks = eager.length;
      let succeededBlocks = 0;
      let failedBlocks = 0;

      const reportTranslateProgress = () => {
        if (token !== this.runToken) return;
        const doneSoFar = succeededBlocks + failedBlocks;
        this.reportTabProgress({
          sessionId,
          status: "progress",
          message: t("progressTranslatingTo", targetLanguageLabel),
          progress: computeTranslationProgress(doneSoFar, totalBlocks, "initial")
        });
      };

      reportTranslateProgress();

      const extras: ExtraBatchItems = {
        docTitle: hasTitle ? currentTitle : undefined,
        placeholders: extraction.placeholders.length > 0 ? extraction.placeholders : undefined
      };

      await this.processBlocks(
        eager,
        sessionId,
        targetLanguage,
        brief,
        token,
        (ev) => {
          succeededBlocks += ev.succeeded;
          failedBlocks += ev.failed;
          totalBlocks += ev.addedTotal ?? 0;
          reportTranslateProgress();
        },
        true,
        extras
      );

      if (token !== this.runToken) return;

      // Drain any SPA/lazy DOM nodes that appeared during context analysis or translation
      for (let sweep = 0; sweep < 2 && this.pendingDynamicRoots.size > 0; sweep++) {
        if (token !== this.runToken) return;
        const sweepStats = await this.drainPendingRoots(
          sessionId,
          targetLanguage,
          brief,
          token,
          false,
          (ev) => {
            succeededBlocks += ev.succeeded;
            failedBlocks += ev.failed;
            totalBlocks += ev.addedTotal ?? 0;
            reportTranslateProgress();
          }
        );
        if (sweepStats.found === 0) break;
      }

      if (token !== this.runToken) return;

      this.flushIdentityCacheWrites(targetLanguage);
      this.state = "translated";
      this.syncSwKeepalive();

      // If user scrolled during initial pass or new mutations arrived, process them now
      if (this.pendingLazyBlocks.size > 0) {
        this.scheduleLazyFlush();
      }
      this.schedulePendingMutationWork();
      this.recordCompletion(sessionId, failedBlocks > 0 ? "statusPartialFailure" : undefined);
    } catch (error) {
      if (token !== this.runToken) return;
      this.overlay.destroy();
      if (reason === "initial") {
        this.state = "idle";
        this.activeLanguage = null;
        this.activeSessionId = null;
        this.activeRouteUrl = null;
        this.detachVisibilityListener();
        this.detachRouteListeners();
      } else {
        this.state = "translated";
        // Allow later dynamic/scroll updates to recover activeBrief on demand after a brief cooldown
        this.lastBriefRecoveryFailureAt = Date.now();
      }
      this.syncSwKeepalive();
      const msg = error instanceof Error ? error.message : String(error);
      this.reportTabProgress({
        sessionId: `${sessionId}:error`,
        status: "error",
        message: msg
      });
    }
  }

  handleCancel(): void {
    if (this.state === "translating") {
      this.cancelActiveSession();
      this.restoreAll();
      return;
    }
    if (this.state !== "idle") {
      this.restoreAll();
      return;
    }
    this.clearTabProgress();
  }

  handleRestoreOriginal(): void {
    if (this.state === "translating") {
      this.cancelActiveSession();
    }
    this.restoreAll();
  }

  handleCacheInvalidated(
    options?:
      | string
      | {
          domain?: string;
          terms?: string[];
          expectedTargetsByTerm?: Record<string, string | string[]>;
          preserveActiveBrief?: boolean;
        }
  ): void {
    const opts = typeof options === "string" ? { domain: options } : (options ?? {});
    if (opts.domain) {
      const target = normalizeCacheDomain(opts.domain);
      const current = extractDomainFromUrl(window.location.href);
      if (target && current && target !== current) {
        return;
      }
    }
    if (opts.terms && opts.terms.length > 0) {
      this.identityCache.pruneMatchingTerms(opts.terms, opts.expectedTargetsByTerm);
      if (!opts.preserveActiveBrief) {
        this.activeBrief = null;
        this.activeCacheKey = undefined;
      }
      return;
    }
    this.identityCache.clear();
    this.activeBrief = null;
    this.activeCacheKey = undefined;
    this.pendingCacheHitsCount = 0;
    this.pendingCacheHitsChars = 0;
  }

  handleContextProgress(
    sessionId: string,
    stage: ContextProgressStage,
    terms?: string[]
  ): void {
    if (this.state !== "translating" || this.activeSessionId !== sessionId) return;
    this.overlay.setStage(stage, terms);
    this.progressIndicator.update({
      status: "progress",
      progress: contextStageToProgress(stage)
    });
  }

  private sendPageSignal(message: Extract<
    BackgroundRequest,
    { type: "REPORT_TAB_PROGRESS" | "CLEAR_TAB_PROGRESS" | "ABORT_SESSION" }
  >): void {
    if (!isExtensionContextValid()) return;
    // Replaying a progress report could overwrite a later status or duplicate a cue.
    void sendToBackground(message, { retries: 0 }).catch((error: unknown) => {
      if (error instanceof BackgroundTransportError && error.code === "context_invalidated") return;
      console.warn(`YouCanRead could not send ${message.type}:`, error);
    });
  }

  private reportTabProgress(params: {
    sessionId: string;
    status: Exclude<TabProgressStatus, "idle">;
    message: string;
    progress?: number;
    playCompletionSound?: boolean;
  }): void {
    if (window !== window.top) return;
    const signature = `${params.sessionId}|${params.status}|${this.state}|${params.message}|${params.progress ?? ""}`;
    if (params.status === "progress" && signature === this.lastProgressSignature) {
      return;
    }
    this.lastProgressSignature = signature;

    this.progressIndicator.update({
      status: params.status,
      progress: params.progress
    });

    this.sendPageSignal({
      type: "REPORT_TAB_PROGRESS",
      sessionId: params.sessionId,
      status: params.status,
      message: params.message,
      progress: params.progress,
      pageState: this.state,
      ...(params.playCompletionSound ? { playCompletionSound: true } : {}),
      ...(this.activeLanguage ? { targetLanguage: this.activeLanguage } : {}),
      ...(this.activeLanguageLabel ? { targetLanguageLabel: this.activeLanguageLabel } : {})
    });
  }

  private recordCompletion(sessionId: string, warning?: CompletionWarning, playSound = true): void {
    const previous = this.pendingCompletion;
    const notice = !warning && previous?.warning ? previous : { sessionId, warning };
    this.pendingCompletion = { ...notice, playSound: playSound || previous?.playSound === true };
    this.reportCompletionIfIdle();
  }

  private reportCompletionIfIdle(): void {
    const completion = this.pendingCompletion;
    if (
      !completion ||
      this.state !== "translated" ||
      this.pendingSpaRouteReload ||
      this.isFlushingLazy ||
      this.isFlushingDynamic ||
      this.retryingBlocks.size > 0 ||
      this.lazyScrollTimer !== null ||
      this.pendingLazyBlocks.size > 0 ||
      this.pendingFastCacheRoots.size > 0 ||
      this.pendingDynamicRoots.size > 0
    ) {
      return;
    }

    this.pendingCompletion = null;
    const warning = completion.warning ??
      (this.overlay.hasFailedBlocks() ? "statusPartialFailure" : undefined);
    this.overlay.complete();
    this.reportTabProgress({
      sessionId: completion.sessionId,
      status: warning ? "warning" : "done",
      message: warning ? t(warning) : (this.deferredByContainer.size > 0
        ? t("statusScrollForMore")
        : t("popupDoneTitle", this.activeLanguageLabel || t("targetLanguageFallback"))),
      progress: 100,
      playCompletionSound: completion.playSound
    });
  }

  private clearTabProgress(sessionId?: string): void {
    if (window !== window.top) return;
    this.lastProgressSignature = "";
    this.progressIndicator.reset();
    this.sendPageSignal({ type: "CLEAR_TAB_PROGRESS", ...(sessionId ? { sessionId } : {}) });
  }

  private isTinyOrHiddenSubframe(): boolean {
    try {
      return window.innerWidth < MIN_SUBFRAME_WIDTH || window.innerHeight < MIN_SUBFRAME_HEIGHT;
    } catch {
      return false;
    }
  }

  private isPageVisible(): boolean {
    try {
      return document.visibilityState !== "hidden";
    } catch {
      return true;
    }
  }

  private attachVisibilityListener(): void {
    if (this.visibilityListenerAttached) return;
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    window.addEventListener("pagehide", this.onPageHide);
    this.visibilityListenerAttached = true;
  }

  private detachVisibilityListener(): void {
    if (!this.visibilityListenerAttached) return;
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    window.removeEventListener("pagehide", this.onPageHide);
    this.visibilityListenerAttached = false;
    this.swKeepalive.stop();
  }

  private getNavigationApi(): NavigationLikeEventTarget | null {
    const nav = (window as unknown as { navigation?: NavigationLikeEventTarget }).navigation;
    if (nav && typeof nav.addEventListener === "function") {
      return nav;
    }
    return null;
  }

  private attachRouteListeners(): void {
    if (this.routeListenersAttached) return;
    const nav = this.getNavigationApi();
    if (nav) {
      nav.addEventListener("navigatesuccess", this.onPotentialUrlChange);
    }
    window.addEventListener("popstate", this.onPotentialUrlChange);
    window.addEventListener("hashchange", this.onPotentialUrlChange);
    this.routeListenersAttached = true;
  }

  private detachRouteListeners(): void {
    if (!this.routeListenersAttached) return;
    const nav = this.getNavigationApi();
    if (nav) {
      nav.removeEventListener("navigatesuccess", this.onPotentialUrlChange);
    }
    window.removeEventListener("popstate", this.onPotentialUrlChange);
    window.removeEventListener("hashchange", this.onPotentialUrlChange);
    this.routeListenersAttached = false;
    if (this.spaReloadTimer) {
      clearTimeout(this.spaReloadTimer);
      this.spaReloadTimer = null;
    }
  }

  private handlePotentialUrlChange(): void {
    if (window !== window.top) return;
    if (this.state === "idle" || !this.activeRouteUrl || !this.activeLanguage) return;

    const currentUrl = window.location.href;
    const changeKind = classifyUrlChange(this.activeRouteUrl, currentUrl);
    if (changeKind === "same") return;

    this.activeRouteUrl = currentUrl;

    // Hash anchors and non-content query tweaks (sort/tab/utm/page) keep the current brief
    if (changeKind === "minor") {
      return;
    }

    // Meaningful virtual route change: abort old route work, drop stale brief, reload after DOM settles
    this.abortInFlightWorkForRouteChange();
    this.pendingSpaRouteReload = true;
    this.scheduleSpaRouteReload(SPA_SETTLE_DEBOUNCE_MS);
  }

  private abortInFlightWorkForRouteChange(): void {
    this.runToken++;
    this.pendingCompletion = null;
    this.retryingBlocks.clear();
    this.overlay.destroy();
    this.progressIndicator.reset();
    this.clearLazyBlocks();

    if (this.mutationTimer) {
      clearTimeout(this.mutationTimer);
      this.mutationTimer = null;
    }
    this.pendingDynamicRoots.clear();
    this.pendingFastCacheRoots.clear();
    this.fastCacheScheduled = false;

    if (this.activeSessionId) {
      this.sendPageSignal({ type: "ABORT_SESSION", sessionId: this.activeSessionId });
    }

    this.activeBrief = null;
    this.briefRecoveryPromise = null;
    this.lastBriefRecoveryFailureAt = 0;
    this.isFlushingDynamic = false;
    this.activeCacheKey = undefined;
    this.activeIdentityScope = this.activeLanguage
      ? this.computeCurrentIdentityScope(this.activeLanguage)
      : null;
    this.state = "translated";
    this.resetDynamicBudget();
    this.pruneDisconnectedTracking();

    if (this.appliedTitle !== null && document.title !== this.appliedTitle) {
      this.originalTitle = null;
      this.appliedTitle = null;
    }
  }

  private pruneDisconnectedTracking(): void {
    for (const node of this.translatedNodeSet) {
      if (!node.isConnected) {
        this.translatedNodeSet.delete(node);
      }
    }
    for (const el of this.originalPlaceholders.keys()) {
      if (!el.isConnected) {
        this.originalPlaceholders.delete(el);
      }
    }
  }

  private scheduleSpaRouteReload(delayMs: number): void {
    if (this.spaReloadTimer) clearTimeout(this.spaReloadTimer);
    this.spaReloadTimer = setTimeout(() => {
      this.spaReloadTimer = null;
      void this.executeSpaRouteReload();
    }, delayMs);
  }

  private async executeSpaRouteReload(): Promise<void> {
    if (!this.pendingSpaRouteReload || this.state === "idle" || !this.activeLanguage) {
      return;
    }
    if (!document.body) {
      return;
    }

    const targetLanguage = this.activeLanguage;
    const probe = extractTranslatableContent(document.body, {
      targetLanguageCode: targetLanguage,
      skipTextNodes: this.handledNodes,
      skipPlaceholders: this.handledPlaceholders,
      idPrefix: "spa_probe"
    });
    const currentTitle = document.title?.trim() ?? "";
    const hasNewTitle =
      Boolean(currentTitle) &&
      currentTitle !== this.appliedTitle &&
      isTranslatableText(currentTitle, targetLanguage);

    // If the SPA is still showing a blank loading skeleton, keep pendingSpaRouteReload=true
    // so MutationObserver triggers reload immediately when new route content mounts.
    if (probe.blocks.length === 0 && probe.placeholders.length === 0 && !hasNewTitle) {
      return;
    }

    this.pendingSpaRouteReload = false;
    const token = ++this.runToken;
    const nextSessionId = `${this.rootSessionId ?? "ycr"}_spa_${++this.spaRouteCounter}`;
    this.state = "translating";
    this.activeSessionId = nextSessionId;

    await this.runTranslationPass({
      token,
      sessionId: nextSessionId,
      targetLanguage,
      targetLanguageLabel: this.activeLanguageLabel,
      reason: "spa-navigation",
      idPrefix: `spa_${this.spaRouteCounter}`
    });
  }

  private resetDynamicBudget(): void {
    this.dynamicBlocksUsed = 0;
    this.dynamicCharsUsed = 0;
    this.dynamicBudgetNotified = false;
  }

  private buildCacheKeyForCurrentPage(
    targetLanguage: string,
    brief: TranslationBrief
  ): string {
    const sig = extractRouteSignature(window.location.href);
    const styleSuffix = getStyleCacheSuffix(this.activeStyle);
    return computePromptCacheKey(
      `${sig.normalizedKey}::${targetLanguage}${styleSuffix}::${brief.domain}`
    );
  }

  private computeCurrentIdentityScope(targetLanguage: string): IdentityCacheScope {
    const sig = extractRouteSignature(window.location.href);
    const origin =
      window.location.origin && window.location.origin !== "null"
        ? window.location.origin
        : sig.origin;
    const modelKey = this.activeModelId || "default";
    const styleSuffix = getStyleCacheSuffix(this.activeStyle);
    return {
      routeScopeKey: `${sig.normalizedKey}::${targetLanguage}::${modelKey}${styleSuffix}`,
      originUiScopeKey: `${origin}::${targetLanguage}::${modelKey}${styleSuffix}`
    };
  }

  private async hydrateIdentityCache(targetLanguage: string): Promise<void> {
    try {
      const sig = extractRouteSignature(window.location.href);
      const origin =
        window.location.origin && window.location.origin !== "null"
          ? window.location.origin
          : sig.origin;
      this.activeIdentityScope = this.computeCurrentIdentityScope(targetLanguage);
      const snapshot = await sendToBackground<IdentityCacheSnapshot>({
        type: "GET_IDENTITY_CACHE",
        origin,
        routeKey: sig.normalizedKey,
        targetLanguage,
        translationStyle: this.activeStyle
      });
      if (!snapshot || typeof snapshot !== "object") return;
      if (snapshot.modelId) {
        this.activeModelId = snapshot.modelId;
      }
      if (snapshot.translationStyle) {
        this.activeStyle = normalizeTranslationStyle(snapshot.translationStyle);
      }
      const scope = this.computeCurrentIdentityScope(targetLanguage);
      this.activeIdentityScope = scope;
      this.identityCache.hydrate(scope, snapshot);
    } catch {
      // Best-effort cache hydration; never block translation
    }
  }

  private recordLocalCacheHit(source: string, translated: string): void {
    this.pendingCacheHitsCount += 1;
    this.pendingCacheHitsChars += source.length + translated.length;
  }

  private flushIdentityCacheWrites(targetLanguage: string): void {
    const sig = extractRouteSignature(window.location.href);
    const origin =
      window.location.origin && window.location.origin !== "null"
        ? window.location.origin
        : sig.origin;
    const scope = this.activeIdentityScope ?? this.computeCurrentIdentityScope(targetLanguage);
    const pending = this.identityCache.drainPendingWrites(scope);
    const hitCount = this.pendingCacheHitsCount;
    const hitChars = this.pendingCacheHitsChars;
    this.pendingCacheHitsCount = 0;
    this.pendingCacheHitsChars = 0;

    if (
      pending.routeEntries.length === 0 &&
      pending.originUiEntries.length === 0 &&
      hitCount === 0
    ) {
      return;
    }
    void sendToBackground({
      type: "SAVE_IDENTITY_CACHE",
      origin,
      routeKey: sig.normalizedKey,
      targetLanguage,
      translationStyle: this.activeStyle,
      routeEntries: pending.routeEntries,
      originUiEntries: pending.originUiEntries,
      ...(hitCount > 0 ? { cacheHits: { count: hitCount, chars: hitChars } } : {})
    }).catch(() => {});
  }

  private async acquireBrief(
    sessionId: string,
    targetLanguage: string,
    blocks: ExtractedTextBlock[],
    reason: "initial" | "spa-navigation"
  ): Promise<TranslationBrief | null> {
    if (window === window.top) {
      const digest = extractPageDigest(document, blocks);
      return sendToBackground<TranslationBrief>({
        type: "PREPARE_PAGE_CONTEXT",
        sessionId,
        targetLanguage,
        translationStyle: this.activeStyle,
        digest,
        reason
      });
    }

    // Sub-frames strictly reuse the top frame's verified TranslationBrief and never
    // trigger an independent context-analysis / web-search roundtrip on their own.
    return sendToBackground<TranslationBrief | null>({
      type: "GET_TAB_CONTEXT",
      sessionId,
      targetLanguage,
      translationStyle: this.activeStyle
    });
  }

  private compileBriefReadTimeMatchers(brief: TranslationBrief | null): CompiledTermMatcher[] {
    if (!brief || !Array.isArray(brief.glossary) || brief.glossary.length === 0) return [];
    const matchers: CompiledTermMatcher[] = [];
    const seen = new Set<string>();
    const add = (term: string | undefined, expectedTarget: string): void => {
      const cleaned = term?.trim();
      if (!cleaned) return;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      const compiled = compileTermMatcher(cleaned, { expectedTarget });
      if (compiled) matchers.push(compiled);
    };
    for (const entry of brief.glossary) {
      if (!entry?.source || !entry?.target) continue;
      if (entry.sourceType !== "user" && entry.verified !== true) continue;
      add(entry.source, entry.target);
      if (entry.canonicalName && entry.canonicalName.trim().toLowerCase() !== entry.source.trim().toLowerCase()) {
        add(entry.canonicalName, entry.target);
      }
    }
    return matchers;
  }

  private pruneIdentityCacheAgainstBrief(brief: TranslationBrief | null): void {
    const matchers = this.compileBriefReadTimeMatchers(brief);
    if (matchers.length > 0) {
      this.identityCache.pruneStaleForRead(matchers);
    }
  }

  private async ensureActiveBrief(
    sessionId: string,
    targetLanguage: string,
    seedBlocks: ExtractedTextBlock[],
    token: number
  ): Promise<TranslationBrief | null> {
    if (this.activeBrief) return this.activeBrief;
    if (Date.now() - this.lastBriefRecoveryFailureAt < BRIEF_RECOVERY_COOLDOWN_MS) {
      return null;
    }
    if (this.briefRecoveryPromise) {
      return this.briefRecoveryPromise;
    }

    let recovery: Promise<TranslationBrief | null> | null = null;
    recovery = (async (): Promise<TranslationBrief | null> => {
      try {
        const brief = await this.acquireBrief(
          sessionId,
          targetLanguage,
          seedBlocks,
          "spa-navigation"
        );
        if (token !== this.runToken) return null;
        if (!brief) {
          this.lastBriefRecoveryFailureAt = Date.now();
          return null;
        }
        this.activeBrief = brief;
        this.activeCacheKey = this.buildCacheKeyForCurrentPage(targetLanguage, brief);
        this.activeIdentityScope = this.computeCurrentIdentityScope(targetLanguage);
        this.pruneIdentityCacheAgainstBrief(brief);
        this.lastBriefRecoveryFailureAt = 0;
        return brief;
      } catch (error) {
        this.lastBriefRecoveryFailureAt = Date.now();
        if (token === this.runToken) {
          const msg = error instanceof Error ? error.message : String(error);
          this.reportTabProgress({
            sessionId: `${sessionId}:brief_recovery_error`,
            status: "error",
            message: msg
          });
        }
        return null;
      } finally {
        if (this.briefRecoveryPromise === recovery) {
          this.briefRecoveryPromise = null;
        }
      }
    })();

    this.briefRecoveryPromise = recovery;
    return recovery;
  }

  private registerDeferredBlocks(blocks: ExtractedTextBlock[]): void {
    if (blocks.length === 0 || typeof IntersectionObserver === "undefined") return;

    if (!this.lazyObserver) {
      this.lazyObserver = new IntersectionObserver(
        (entries) => {
          let added = false;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            if (this.promoteDeferredContainer(entry.target)) {
              added = true;
            }
          }
          if (added && this.state === "translated") {
            this.scheduleLazyFlush();
          }
        },
        { rootMargin: "150% 0px", threshold: 0 }
      );
    }

    if (!this.lazyScrollAttached) {
      window.addEventListener("scroll", this.onLazyScroll, { passive: true, capture: true });
      this.lazyScrollAttached = true;
    }

    for (const block of blocks) {
      for (const node of block.nodes) {
        this.deferredNodes.add(node);
      }
      let list = this.deferredByContainer.get(block.container);
      if (!list) {
        list = [];
        this.deferredByContainer.set(block.container, list);
        this.lazyObserver.observe(block.container);
      }
      list.push(block);
    }
  }

  private promoteDeferredContainer(container: Element): boolean {
    const list = this.deferredByContainer.get(container);
    this.lazyObserver?.unobserve(container);
    if (!list) return false;
    this.deferredByContainer.delete(container);
    let added = false;
    for (const block of list) {
      for (const node of block.nodes) {
        this.deferredNodes.delete(node);
      }
      if (block.container.isConnected) {
        this.pendingLazyBlocks.add(block);
        added = true;
      }
    }
    if (
      this.deferredByContainer.size === 0 &&
      this.pendingLazyBlocks.size === 0 &&
      this.lazyScrollAttached
    ) {
      window.removeEventListener("scroll", this.onLazyScroll, true);
      this.lazyScrollAttached = false;
    }
    return added;
  }

  private promoteVisibleDeferredBlocks(): void {
    if (this.deferredByContainer.size === 0) return;
    const viewportHeight = window.innerHeight || 900;
    const margin = Math.max(viewportHeight, 600) * 1.5;
    let added = false;

    for (const container of Array.from(this.deferredByContainer.keys())) {
      if (!container.isConnected) {
        this.promoteDeferredContainer(container);
        continue;
      }
      try {
        const rect = container.getBoundingClientRect();
        if (
          (rect.width > 0 || rect.height > 0) &&
          rect.bottom >= -margin &&
          rect.top <= viewportHeight + margin
        ) {
          if (this.promoteDeferredContainer(container)) {
            added = true;
          }
        }
      } catch {
        // Ignore detached layout reads
      }
    }

    if (added && this.state === "translated") {
      this.scheduleLazyFlush();
    }
  }

  private clearLazyBlocks(): void {
    if (this.lazyFlushTimer) {
      clearTimeout(this.lazyFlushTimer);
      this.lazyFlushTimer = null;
    }
    if (this.lazyScrollTimer) {
      clearTimeout(this.lazyScrollTimer);
      this.lazyScrollTimer = null;
    }
    if (this.lazyScrollAttached) {
      window.removeEventListener("scroll", this.onLazyScroll, true);
      this.lazyScrollAttached = false;
    }
    if (this.lazyObserver) {
      this.lazyObserver.disconnect();
      this.lazyObserver = null;
    }
    this.deferredByContainer.clear();
    this.deferredNodes = new WeakSet<Text>();
    this.pendingLazyBlocks.clear();
    this.isFlushingLazy = false;
  }

  private scheduleLazyFlush(delayMs = LAZY_FLUSH_DEBOUNCE_MS): void {
    if (this.lazyFlushTimer || this.isFlushingLazy) return;
    this.lazyFlushTimer = setTimeout(() => {
      this.lazyFlushTimer = null;
      void this.flushLazyBlocks();
    }, delayMs);
  }

  private async flushLazyBlocks(): Promise<void> {
    if (
      this.isFlushingLazy ||
      this.state !== "translated" ||
      !this.activeLanguage ||
      !this.activeSessionId
    ) {
      return;
    }

    const candidates = Array.from(this.pendingLazyBlocks).filter(
      (b) => b.container.isConnected && !b.nodes.every((n) => this.handledNodes.has(n))
    );
    this.pendingLazyBlocks.clear();
    if (candidates.length === 0) {
      this.reportCompletionIfIdle();
      return;
    }

    this.isFlushingLazy = true;
    const token = this.runToken;
    const targetLanguage = this.activeLanguage;
    const sessionId = this.activeSessionId;
    let hadTransportError = false;

    try {
      const prioritizedAll = prioritizeBlocksByViewport(candidates, window.innerHeight || 900);

      // Apply cached blocks immediately without flashing shimmer or firing notifications
      const scope = this.activeIdentityScope ?? this.computeCurrentIdentityScope(targetLanguage);
      const identities = computeBlockIdentities(prioritizedAll, {
        getOriginalText: this.getOriginalTextForNode
      });
      const prioritized: ExtractedTextBlock[] = [];
      for (const block of prioritizedAll) {
        const identity = identities.get(block);
        const cached = identity ? this.identityCache.lookup(scope, identity) : null;
        if (cached && this.applySingleBlock(block, cached.translated)) {
          continue;
        }
        prioritized.push(block);
      }
      if (prioritized.length === 0) return;

      const brief = await this.ensureActiveBrief(sessionId, targetLanguage, prioritized, token);
      if (!brief || token !== this.runToken) {
        if (token === this.runToken) {
          for (const block of prioritized) {
            if (block.container.isConnected) {
              this.pendingLazyBlocks.add(block);
            }
          }
        }
        return;
      }

      this.overlay.addBlocks(prioritized, "queued");
      this.overlay.setStage("translating");

      const noticeSessionId = `${sessionId}:lazy:${++this.incrementalNoticeCounter}`;
      let total = prioritized.length;
      let done = 0;
      let succeeded = 0;
      let failed = 0;

      this.reportTabProgress({
        sessionId: noticeSessionId,
        status: "progress",
        message: t("progressTranslatingMore"),
        progress: computeTranslationProgress(0, total, "incremental")
      });

      const lazyResult = await this.processBlocks(
        prioritized,
        sessionId,
        targetLanguage,
        brief,
        token,
        (ev) => {
          succeeded += ev.succeeded;
          failed += ev.failed;
          total += ev.addedTotal ?? 0;
          done = succeeded + failed;
          if (token === this.runToken) {
            this.reportTabProgress({
              sessionId: noticeSessionId,
              status: "progress",
              message: t("progressTranslatingMore"),
              progress: computeTranslationProgress(done, total, "incremental")
            });
          }
        }
      );

      if (token !== this.runToken) return;
      if (lazyResult.transportError) {
        hadTransportError = true;
        for (const block of prioritized) {
          if (
            block.container.isConnected &&
            !block.nodes.every((n) => this.handledNodes.has(n))
          ) {
            this.pendingLazyBlocks.add(block);
          }
        }
        this.overlay.complete();
        return;
      }
      this.flushIdentityCacheWrites(targetLanguage);
      this.recordCompletion(noticeSessionId, failed > 0 ? "statusPartialFailure" : undefined);
    } finally {
      if (token === this.runToken) {
        this.isFlushingLazy = false;
        if (
          this.deferredByContainer.size === 0 &&
          this.pendingLazyBlocks.size === 0 &&
          this.lazyScrollAttached
        ) {
          window.removeEventListener("scroll", this.onLazyScroll, true);
          this.lazyScrollAttached = false;
        }
        if (
          !hadTransportError &&
          this.state === "translated" &&
          this.pendingLazyBlocks.size > 0 &&
          (this.activeBrief !== null ||
            Date.now() - this.lastBriefRecoveryFailureAt >= BRIEF_RECOVERY_COOLDOWN_MS)
        ) {
          this.scheduleLazyFlush();
        }
        this.reportCompletionIfIdle();
      }
    }
  }

  private async retryFailedBlock(block: ExtractedTextBlock, isCurrent: () => boolean): Promise<void> {
    const { runToken: token, activeSessionId: sessionId, activeLanguage: targetLanguage } = this;
    if (
      this.state !== "translated" ||
      this.pendingSpaRouteReload ||
      !sessionId ||
      !targetLanguage ||
      this.retryingBlocks.has(block) ||
      !isCurrent()
    ) {
      return;
    }

    this.retryingBlocks.set(block, isCurrent);
    const noticeSessionId = `${sessionId}:retry:${++this.incrementalNoticeCounter}`;
    let succeeded = false;
    try {
      this.overlay.addBlocks([block], "queued");
      this.overlay.setStage("translating");
      const brief = await this.ensureActiveBrief(sessionId, targetLanguage, [block], token);
      if (token !== this.runToken || !brief || !isCurrent()) return;

      this.reportTabProgress({
        sessionId: noticeSessionId,
        status: "progress",
        message: t("progressTranslatingMore"),
        progress: computeTranslationProgress(0, 1, "incremental")
      });

      // One explicit retry for this failed block, without another automatic recovery pass.
      const result = await this.processBlocks(
        [block],
        sessionId,
        targetLanguage,
        brief,
        token,
        (ev) => { succeeded ||= ev.succeeded > 0; },
        false
      );
      if (token !== this.runToken || result.transportError) return;

      if (succeeded) {
        this.flushIdentityCacheWrites(targetLanguage);
        const pending = this.pendingCompletion;
        if (pending && pending.warning !== "statusDynamicPaused" && !this.overlay.hasFailedBlocks()) {
          pending.warning = undefined;
        }
      }
      this.recordCompletion(noticeSessionId, undefined, succeeded);
    } catch (error) {
      if (token === this.runToken) {
        this.reportTabProgress({
          sessionId: noticeSessionId,
          status: "error",
          message: error instanceof Error ? error.message : String(error)
        });
      }
    } finally {
      if (token === this.runToken) {
        this.retryingBlocks.delete(block);
        if (!succeeded) {
          if (isCurrent()) {
            this.overlay.addBlocks([block], "failed");
          } else {
            this.overlay.removeBlock(block.id);
          }
        }
        this.reportCompletionIfIdle();
      }
    }
  }

  private getTopFramePageMeta(): { pageUrl: string; pageTitle: string } | null {
    if (window !== window.top) return null;
    const pageTitle =
      this.originalTitle !== null && document.title === this.appliedTitle
        ? this.originalTitle
        : document.title;
    return {
      pageUrl: location.href,
      pageTitle: pageTitle || ""
    };
  }

  private applyDocTitle(translated: string): boolean {
    const cleaned = translated.trim();
    if (!cleaned) return false;
    if (this.originalTitle === null || document.title !== this.appliedTitle) {
      this.originalTitle = document.title;
    }
    document.title = cleaned;
    this.appliedTitle = cleaned;
    return true;
  }

  private applyPlaceholder(ph: ExtractedPlaceholder, translated: string): boolean {
    const cleaned = translated.trim();
    if (!cleaned || !ph.element.isConnected) return false;
    if (!this.originalPlaceholders.has(ph.element)) {
      this.originalPlaceholders.set(ph.element, ph.originalText);
    }
    ph.element.placeholder = cleaned;
    this.handledPlaceholders.add(ph.element);
    return true;
  }

  private prepareUncachedExtras(
    extras: ExtraBatchItems | undefined,
    scope: IdentityCacheScope
  ): PreparedExtras {
    const uniquePlaceholders: ExtractedPlaceholder[] = [];
    const placeholderGroups = new Map<string, ExtractedPlaceholder[]>();
    const placeholderIdentities = new Map<ExtractedPlaceholder, BlockIdentity>();

    let docTitle = extras?.docTitle;
    let docTitleIdentity: BlockIdentity | undefined;
    if (docTitle) {
      docTitleIdentity = computeDocumentTitleIdentity(docTitle);
      const cachedTitle = this.identityCache.lookup(scope, docTitleIdentity);
      if (cachedTitle && this.applyDocTitle(cachedTitle.translated)) {
        this.recordLocalCacheHit(docTitle, cachedTitle.translated);
        docTitle = undefined;
        docTitleIdentity = undefined;
      }
    }

    if (extras?.placeholders) {
      for (const ph of extras.placeholders) {
        if (!ph.element.isConnected || this.handledPlaceholders.has(ph.element)) continue;
        const identity = computePlaceholderIdentity(ph, {
          getOriginalText: this.getOriginalTextForNode
        });
        placeholderIdentities.set(ph, identity);

        const cached = this.identityCache.lookup(scope, identity);
        if (cached && this.applyPlaceholder(ph, cached.translated)) {
          this.recordLocalCacheHit(ph.originalText, cached.translated);
          continue;
        }

        const dedupeKey = computeBatchDedupeKey(identity);
        const group = placeholderGroups.get(dedupeKey);
        if (group) {
          group.push(ph);
          continue;
        }
        placeholderGroups.set(dedupeKey, [ph]);
        uniquePlaceholders.push(ph);
      }
    }

    return {
      docTitle,
      docTitleIdentity,
      uniquePlaceholders,
      placeholderGroups,
      placeholderIdentities
    };
  }

  private async translateExtrasOnly(
    preparedExtras: PreparedExtras,
    scope: IdentityCacheScope,
    sessionId: string,
    targetLanguage: string,
    brief: TranslationBrief,
    token: number
  ): Promise<void> {
    const items: TranslationUnit[] = [];
    if (preparedExtras.docTitle) {
      items.push({
        id: "__doc_title__",
        text: preparedExtras.docTitle,
        role: "title",
        hasSlots: false,
        slotCount: 1
      });
    }
    for (const ph of preparedExtras.uniquePlaceholders) {
      items.push({
        id: ph.id,
        text: ph.originalText,
        role: "placeholder",
        hasSlots: false,
        slotCount: 1
      });
    }
    if (items.length === 0) return;

    try {
      const topMeta = this.getTopFramePageMeta();
      const result = await sendToBackground<Record<string, string>>({
        type: "TRANSLATE_BATCH",
        payload: {
          sessionId,
          targetLanguage,
          translationStyle: this.activeStyle,
          brief,
          ...(topMeta ?? {}),
          cacheKey: this.activeCacheKey,
          multiBatch: false,
          items
        }
      });
      if (token !== this.runToken) return;
      if (
        preparedExtras.docTitle &&
        preparedExtras.docTitleIdentity &&
        result.__doc_title__ &&
        this.applyDocTitle(result.__doc_title__)
      ) {
        this.identityCache.set(scope, preparedExtras.docTitleIdentity, result.__doc_title__);
      }
      for (const ph of preparedExtras.uniquePlaceholders) {
        const translated = result[ph.id];
        if (!translated) continue;
        const primaryIdentity = preparedExtras.placeholderIdentities.get(ph);
        const dedupeKey = primaryIdentity
          ? computeBatchDedupeKey(primaryIdentity)
          : `placeholder::${ph.originalText}`;
        const group = preparedExtras.placeholderGroups.get(dedupeKey) ?? [ph];
        for (const targetPh of group) {
          if (this.applyPlaceholder(targetPh, translated)) {
            const targetIdentity = preparedExtras.placeholderIdentities.get(targetPh);
            if (targetIdentity) {
              this.identityCache.set(scope, targetIdentity, translated);
            }
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  private async processBlocks(
    blocks: ExtractedTextBlock[],
    sessionId: string,
    targetLanguage: string,
    brief: TranslationBrief,
    token: number,
    onProgress?: (delta: { succeeded: number; failed: number; addedTotal?: number }) => void,
    allowRecoveryPass = true,
    extras?: ExtraBatchItems
  ): Promise<{ transportError: BackgroundTransportError | null }> {
    const scope = this.activeIdentityScope ?? this.computeCurrentIdentityScope(targetLanguage);
    const preparedExtras = this.prepareUncachedExtras(extras, scope);
    const blockIdentities = computeBlockIdentities(blocks, {
      getOriginalText: this.getOriginalTextForNode
    });

    // Lookup hierarchical identity cache first, then deduplicate misses safely within the pass
    const uniqueBlocks: ExtractedTextBlock[] = [];
    const duplicatesByKey = new Map<string, ExtractedTextBlock[]>();
    let cacheHitCount = 0;

    for (const block of blocks) {
      const identity = blockIdentities.get(block);
      if (identity) {
        const cached = this.identityCache.lookup(scope, identity);
        if (cached && this.applySingleBlock(block, cached.translated)) {
          this.overlay.markBlockDone(block.id);
          this.recordLocalCacheHit(identity.normalizedSource, cached.translated);
          cacheHitCount++;
          continue;
        }
        const dedupeKey = computeBatchDedupeKey(identity);
        const existingGroup = duplicatesByKey.get(dedupeKey);
        if (existingGroup) {
          existingGroup.push(block);
          continue;
        }
        duplicatesByKey.set(dedupeKey, [block]);
      }
      uniqueBlocks.push(block);
    }

    // L3 cross-page long-text content index lookup (same-origin, single batched IDB readonly tx)
    let blocksToTranslate = uniqueBlocks;
    if (uniqueBlocks.length > 0) {
      const contentQueries: ContentCacheQueryItem[] = [];
      for (const block of uniqueBlocks) {
        const identity = blockIdentities.get(block);
        if (
          identity &&
          isEligibleForContentIndex({
            source: identity.normalizedSource,
            role: identity.role
          })
        ) {
          contentQueries.push({
            id: block.id,
            source: identity.normalizedSource,
            role: identity.role,
            hasSlots: identity.hasSlots,
            slotCount: identity.slotCount
          });
        }
      }

      if (contentQueries.length > 0) {
        try {
          const sig = extractRouteSignature(window.location.href);
          const origin =
            window.location.origin && window.location.origin !== "null"
              ? window.location.origin
              : sig.origin;
          const lookupResult = await sendToBackground<
            ContentCacheLookupResult | Record<string, string>
          >({
            type: "LOOKUP_CONTENT_CACHE",
            origin,
            targetLanguage,
            translationStyle: this.activeStyle,
            items: contentQueries
          });
          if (token !== this.runToken) return { transportError: null };

          const contentHits: Record<string, string> | null =
            lookupResult && typeof lookupResult === "object"
              ? "hits" in lookupResult &&
                lookupResult.hits &&
                typeof lookupResult.hits === "object"
                ? (lookupResult as ContentCacheLookupResult).hits
                : (lookupResult as Record<string, string>)
              : null;
          const fallbackIdSet = new Set<string>(
            lookupResult &&
              typeof lookupResult === "object" &&
              "fallbackIds" in lookupResult &&
              Array.isArray((lookupResult as ContentCacheLookupResult).fallbackIds)
              ? (lookupResult as ContentCacheLookupResult).fallbackIds
              : []
          );

          if (contentHits && typeof contentHits === "object") {
            const briefMatchers = this.compileBriefReadTimeMatchers(brief);
            const remaining: ExtractedTextBlock[] = [];
            for (const block of uniqueBlocks) {
              const translated = contentHits[block.id];
              if (
                !translated ||
                (briefMatchers.length > 0 &&
                  isCachedBlockStaleAtReadTime(block.serializedText, translated, briefMatchers))
              ) {
                remaining.push(block);
                continue;
              }
              const isFallbackHit = fallbackIdSet.has(block.id);
              const identity = blockIdentities.get(block);
              const group = identity
                ? duplicatesByKey.get(computeBatchDedupeKey(identity)) ?? [block]
                : [block];
              let appliedAny = false;
              for (const targetBlock of group) {
                if (this.applySingleBlock(targetBlock, translated)) {
                  this.overlay.markBlockDone(targetBlock.id);
                  cacheHitCount++;
                  appliedAny = true;
                  const targetIdentity = blockIdentities.get(targetBlock);
                  if (targetIdentity) {
                    if (isFallbackHit) {
                      this.identityCache.setFallback(scope, targetIdentity, translated);
                    } else {
                      this.identityCache.set(scope, targetIdentity, translated);
                    }
                  }
                }
              }
              if (!appliedAny) {
                remaining.push(block);
              }
            }
            blocksToTranslate = remaining;
          }
        } catch {
          // Best-effort L3 lookup; fall through cleanly to LLM batches
        }
      }
    }

    if (cacheHitCount > 0) {
      onProgress?.({ succeeded: cacheHitCount, failed: 0 });
    }

    const currentBlocks = this.retryingBlocks.size > 0
      ? blocksToTranslate.filter((block) => this.retryingBlocks.get(block)?.() !== false)
      : blocksToTranslate;
    const batches = buildBatches(currentBlocks);
    if (batches.length === 0) {
      await this.translateExtrasOnly(
        preparedExtras,
        scope,
        sessionId,
        targetLanguage,
        brief,
        token
      );
      return { transportError: null };
    }

    const multiBatch = batches.length >= 3;
    const missedBlocks: ExtractedTextBlock[] = [];
    const slotFailedIds = new Set<string>();
    const transportState: { error: BackgroundTransportError | null; failedCount: number } = {
      error: null,
      failedCount: 0
    };

    // P1 KV-cache warmup + fast first-paint: send batch 0 (including merged title/placeholders)
    // alone first so viewport renders fast and the shared system prefix warms the provider KV cache
    // before subsequent batches fan out concurrently.
    const firstBatchExtras =
      preparedExtras.docTitle || preparedExtras.uniquePlaceholders.length > 0
        ? preparedExtras
        : undefined;

    if (token !== this.runToken) return { transportError: null };
    await this.executeBatchWithRecovery(
      batches[0]!,
      sessionId,
      targetLanguage,
      brief,
      token,
      scope,
      blockIdentities,
      duplicatesByKey,
      missedBlocks,
      slotFailedIds,
      transportState,
      multiBatch,
      onProgress,
      firstBatchExtras
    );

    if (token !== this.runToken) return { transportError: transportState.error };

    if (batches.length > 1) {
      let nextIndex = 1;
      const worker = async () => {
        while (nextIndex < batches.length) {
          if (token !== this.runToken) return;
          const batchIndex = nextIndex++;
          if (batchIndex >= batches.length) return;
          const batch = batches[batchIndex]!;
          await this.executeBatchWithRecovery(
            batch,
            sessionId,
            targetLanguage,
            brief,
            token,
            scope,
            blockIdentities,
            duplicatesByKey,
            missedBlocks,
            slotFailedIds,
            transportState,
            multiBatch,
            onProgress
          );
        }
      };

      const workers = Array.from(
        { length: Math.min(MAX_CONCURRENCY, batches.length - 1) },
        () => worker()
      );
      await Promise.all(workers);
    }

    if (token !== this.runToken) return { transportError: transportState.error };

    if (transportState.failedCount > 0) {
      onProgress?.({ succeeded: 0, failed: transportState.failedCount });
      if (transportState.error) {
        this.reportTabProgress({
          sessionId: `${sessionId}:transport_error`,
          status: "error",
          message: transportState.error.message
        });
      }
    }

    if (missedBlocks.length === 0) {
      return { transportError: transportState.error };
    }

    // Recovery pass for blocks omitted by the model or failing <tN> slot alignment:
    // - Multi-slot blocks with slot drift decompose cleanly into single-node plain blocks
    // - Omitted blocks retry once in small focused batches
    if (allowRecoveryPass && !transportState.error) {
      const retryBlocks: ExtractedTextBlock[] = [];
      let totalDelta = 0;

      for (const block of missedBlocks) {
        if (block.hasSlots && slotFailedIds.has(block.id)) {
          const decomposed = splitBlockIntoSingleNodeBlocks(block, targetLanguage);
          if (decomposed.length > 0) {
            this.overlay.removeBlock(block.id);
            this.overlay.addBlocks(decomposed, "queued");
            retryBlocks.push(...decomposed);
            totalDelta += decomposed.length - 1;
            continue;
          }
        }
        this.overlay.setBlocksState([block.id], "queued");
        retryBlocks.push(block);
      }

      if (totalDelta !== 0) {
        onProgress?.({ succeeded: 0, failed: 0, addedTotal: totalDelta });
      }

      if (retryBlocks.length > 0) {
        return this.processBlocks(
          retryBlocks,
          sessionId,
          targetLanguage,
          brief,
          token,
          onProgress,
          false
        );
      }
    }

    // Final failure marking (only after recovery pass has been exhausted)
    let finalFailedCount = 0;
    for (const block of missedBlocks) {
      if (this.retryingBlocks.get(block)?.() === false) continue;
      for (const node of block.nodes) {
        this.handledNodes.add(node);
      }
      this.overlay.markBlockFailed(block.id);
      finalFailedCount++;
    }
    if (finalFailedCount > 0) {
      onProgress?.({ succeeded: 0, failed: finalFailedCount });
    }
    return { transportError: transportState.error };
  }

  private getGroupForBlock(
    block: ExtractedTextBlock,
    blockIdentities: Map<ExtractedTextBlock, BlockIdentity>,
    duplicatesByKey: Map<string, ExtractedTextBlock[]>
  ): ExtractedTextBlock[] {
    const identity = blockIdentities.get(block);
    if (!identity) return [block];
    const dedupeKey = computeBatchDedupeKey(identity);
    return duplicatesByKey.get(dedupeKey) ?? [block];
  }

  private async executeBatchWithRecovery(
    batch: BatchGroup,
    sessionId: string,
    targetLanguage: string,
    brief: TranslationBrief,
    token: number,
    scope: IdentityCacheScope,
    blockIdentities: Map<ExtractedTextBlock, BlockIdentity>,
    duplicatesByKey: Map<string, ExtractedTextBlock[]>,
    missedBlocks: ExtractedTextBlock[],
    slotFailedIds: Set<string>,
    transportState: { error: BackgroundTransportError | null; failedCount: number },
    multiBatch: boolean,
    onProgress?: (delta: { succeeded: number; failed: number; addedTotal?: number }) => void,
    extras?: PreparedExtras
  ): Promise<void> {
    if (token !== this.runToken || batch.blocks.length === 0) return;

    const activeIds: string[] = [];
    for (const block of batch.blocks) {
      for (const targetBlock of this.getGroupForBlock(block, blockIdentities, duplicatesByKey)) {
        activeIds.push(targetBlock.id);
      }
    }

    // If the SW channel already failed after exhausting transport retries in an earlier batch,
    // skip remaining batches and leave nodes unhandled so they can retry once the SW recovers.
    if (transportState.error) {
      for (const id of activeIds) {
        this.overlay.removeBlock(id);
      }
      transportState.failedCount += activeIds.length;
      return;
    }

    this.overlay.setBlocksState(activeIds, "translating");

    const items: TranslationUnit[] = batch.blocks.map(toTranslationUnit);
    if (extras?.docTitle) {
      items.push({
        id: "__doc_title__",
        text: extras.docTitle,
        role: "title",
        hasSlots: false,
        slotCount: 1
      });
    }
    if (extras?.uniquePlaceholders) {
      for (const ph of extras.uniquePlaceholders) {
        items.push({
          id: ph.id,
          text: ph.originalText,
          role: "placeholder",
          hasSlots: false,
          slotCount: 1
        });
      }
    }

    try {
      const topMeta = this.getTopFramePageMeta();
      const translations = await sendToBackground<Record<string, string>>({
        type: "TRANSLATE_BATCH",
        payload: {
          sessionId,
          targetLanguage,
          translationStyle: this.activeStyle,
          brief,
          ...(topMeta ?? {}),
          precedingContext: batch.precedingContext,
          cacheKey: this.activeCacheKey,
          multiBatch,
          items
        }
      });

      if (token !== this.runToken) return;

      if (
        extras?.docTitle &&
        extras.docTitleIdentity &&
        translations.__doc_title__ &&
        this.applyDocTitle(translations.__doc_title__)
      ) {
        this.identityCache.set(scope, extras.docTitleIdentity, translations.__doc_title__);
      }
      if (extras?.uniquePlaceholders) {
        for (const ph of extras.uniquePlaceholders) {
          const translated = translations[ph.id];
          if (!translated) continue;
          const primaryIdentity = extras.placeholderIdentities.get(ph);
          const dedupeKey = primaryIdentity
            ? computeBatchDedupeKey(primaryIdentity)
            : `placeholder::${ph.originalText}`;
          const group = extras.placeholderGroups.get(dedupeKey) ?? [ph];
          for (const targetPh of group) {
            if (this.applyPlaceholder(targetPh, translated)) {
              const targetIdentity = extras.placeholderIdentities.get(targetPh);
              if (targetIdentity) {
                this.identityCache.set(scope, targetIdentity, translated);
              }
            }
          }
        }
      }

      let succeededCount = 0;
      for (const block of batch.blocks) {
        const translated = translations[block.id];
        const group = this.getGroupForBlock(block, blockIdentities, duplicatesByKey);

        if (!translated) {
          for (const targetBlock of group) {
            this.overlay.setBlocksState([targetBlock.id], "queued");
            missedBlocks.push(targetBlock);
          }
          continue;
        }

        for (const targetBlock of group) {
          const applied = this.applySingleBlock(targetBlock, translated);
          if (applied) {
            const targetIdentity = blockIdentities.get(targetBlock);
            if (targetIdentity) {
              this.identityCache.set(scope, targetIdentity, translated);
            }
            this.overlay.markBlockDone(targetBlock.id);
            succeededCount++;
          } else {
            if (targetBlock.hasSlots) {
              slotFailedIds.add(targetBlock.id);
            }
            this.overlay.setBlocksState([targetBlock.id], "queued");
            missedBlocks.push(targetBlock);
          }
        }
      }

      if (succeededCount > 0) {
        onProgress?.({ succeeded: succeededCount, failed: 0 });
      }
    } catch (error) {
      if (token !== this.runToken) return;
      // SW/channel transport errors must NOT bisect into single-block spam or permanently
      // blacklist text nodes in handledNodes.
      if (error instanceof BackgroundTransportError) {
        transportState.error = error;
        for (const id of activeIds) {
          this.overlay.removeBlock(id);
        }
        transportState.failedCount += activeIds.length;
        return;
      }

      // Local fault isolation: split failed multi-item batch in half and retry once
      if (batch.blocks.length > 1) {
        this.overlay.setBlocksState(activeIds, "queued");
        const mid = Math.ceil(batch.blocks.length / 2);
        await this.executeBatchWithRecovery(
          { blocks: batch.blocks.slice(0, mid), precedingContext: batch.precedingContext },
          sessionId,
          targetLanguage,
          brief,
          token,
          scope,
          blockIdentities,
          duplicatesByKey,
          missedBlocks,
          slotFailedIds,
          transportState,
          multiBatch,
          onProgress,
          extras
        );
        await this.executeBatchWithRecovery(
          { blocks: batch.blocks.slice(mid), precedingContext: batch.precedingContext },
          sessionId,
          targetLanguage,
          brief,
          token,
          scope,
          blockIdentities,
          duplicatesByKey,
          missedBlocks,
          slotFailedIds,
          transportState,
          multiBatch,
          onProgress
        );
      } else {
        for (const block of batch.blocks) {
          for (const targetBlock of this.getGroupForBlock(block, blockIdentities, duplicatesByKey)) {
            this.overlay.setBlocksState([targetBlock.id], "queued");
            missedBlocks.push(targetBlock);
          }
        }
      }
    }
  }

  private applySingleBlock(block: ExtractedTextBlock, translated: string): boolean {
    if (this.retryingBlocks.get(block)?.() === false) return false;
    // Save originals before first mutation
    for (const node of block.nodes) {
      if (!this.originalNodeText.has(node)) {
        this.originalNodeText.set(node, node.nodeValue ?? "");
      }
    }

    this.isApplyingDom = true;
    try {
      const { applied, values } = applyTranslationToBlock(block, translated);
      if (applied) {
        for (const [node, newVal] of values.entries()) {
          this.appliedNodeText.set(node, newVal);
          this.nodeToContainer.set(node, block.container);
          this.translatedNodeSet.add(node);
          this.handledNodes.add(node);
        }
      }
      return applied;
    } finally {
      this.isApplyingDom = false;
    }
  }

  private recordTextMutationAndCheckIgnored(textNode: Text): boolean {
    const now = Date.now();
    const existing = this.textMutationStats.get(textNode);
    if (!existing) {
      this.textMutationStats.set(textNode, { windowStart: now, count: 1, ignored: false });
      return false;
    }
    if (existing.ignored) return true;
    if (now - existing.windowStart > LIVE_TICKER_WINDOW_MS) {
      existing.windowStart = now;
      existing.count = 1;
      return false;
    }
    existing.count++;
    if (existing.count > LIVE_TICKER_MAX_TEXT_MUTATIONS) {
      existing.ignored = true;
      this.handledNodes.add(textNode);
      return true;
    }
    return false;
  }

  private recordLeafChildMutationAndCheckIgnored(el: Element): boolean {
    // Only throttle small leaf elements (clocks, live prices, counters) that churn repeatedly
    if (el.children.length > 0 || (el.textContent?.length ?? 0) > 60) {
      return false;
    }
    const now = Date.now();
    const existing = this.leafMutationStats.get(el);
    if (!existing) {
      this.leafMutationStats.set(el, { windowStart: now, count: 1, ignored: false });
      return false;
    }
    if (existing.ignored) return true;
    if (now - existing.windowStart > LIVE_TICKER_WINDOW_MS) {
      existing.windowStart = now;
      existing.count = 1;
      return false;
    }
    existing.count++;
    if (existing.count > LIVE_TICKER_MAX_LEAF_MUTATIONS) {
      existing.ignored = true;
      return true;
    }
    return false;
  }

  private recordFastReapplyAndCheckLimit(textNode: Text): boolean {
    const now = Date.now();
    const existing = this.fastReapplyStats.get(textNode);
    if (!existing) {
      this.fastReapplyStats.set(textNode, { windowStart: now, count: 1 });
      return false;
    }
    if (now - existing.windowStart > FAST_REAPPLY_WINDOW_MS) {
      existing.windowStart = now;
      existing.count = 1;
      return false;
    }
    existing.count++;
    if (existing.count > FAST_REAPPLY_MAX_PER_NODE) {
      this.handledNodes.add(textNode);
      return true;
    }
    return false;
  }

  private findFastScanRoot(el: Element | null): Element | null {
    if (!el || !el.isConnected) return null;
    let cur: Element = el;
    let hops = 0;
    while (
      hops < 3 &&
      INLINE_WRAPPER_TAGS.has(cur.tagName) &&
      cur.parentElement &&
      cur.parentElement.tagName !== "BODY" &&
      cur.parentElement.tagName !== "HTML"
    ) {
      cur = cur.parentElement;
      hops++;
    }
    return cur;
  }

  private isVisibilityRevealingAttributeMutation(mutation: MutationRecord): boolean {
    if (mutation.type !== "attributes" || mutation.target.nodeType !== 1) return false;
    const el = mutation.target as Element;
    const attr = mutation.attributeName;
    if (attr === "hidden") {
      return !el.hasAttribute("hidden");
    }
    if (attr === "open") {
      return el.hasAttribute("open");
    }
    if (attr === "aria-hidden") {
      return el.getAttribute("aria-hidden") !== "true";
    }
    if (attr === "data-state") {
      const state = (el.getAttribute("data-state") ?? "").trim().toLowerCase();
      return state === "open" || state === "visible" || state === "entered" || state === "active";
    }
    return false;
  }

  private removeRootAndDescendants(set: Set<Element>, root: Element): void {
    set.delete(root);
    for (const candidate of Array.from(set)) {
      if (!candidate.isConnected || root.contains(candidate)) {
        set.delete(candidate);
      }
    }
  }

  private scheduleFastCachePass(): void {
    if (this.fastCacheScheduled) return;
    this.fastCacheScheduled = true;
    queueMicrotask(() => {
      this.fastCacheScheduled = false;
      this.flushFastCachePass();
    });
  }

  private schedulePendingMutationWork(): void {
    if (this.pendingFastCacheRoots.size > 0) {
      this.scheduleFastCachePass();
    } else if (this.pendingDynamicRoots.size > 0) {
      this.scheduleDynamicTranslation();
    }
  }

  private flushFastCachePass(): void {
    if (
      this.state !== "translated" ||
      !this.activeLanguage ||
      this.pendingSpaRouteReload
    ) {
      return;
    }

    const roots = Array.from(this.pendingFastCacheRoots).filter((el) => el.isConnected);
    this.pendingFastCacheRoots.clear();

    if (roots.length === 0) {
      if (this.pendingDynamicRoots.size > 0) {
        this.scheduleDynamicTranslation();
      }
      this.reportCompletionIfIdle();
      return;
    }

    const targetLanguage = this.activeLanguage;
    const scope = this.activeIdentityScope ?? this.computeCurrentIdentityScope(targetLanguage);
    const topRoots = roots.filter(
      (candidate) => !roots.some((other) => other !== candidate && other.contains(candidate))
    );

    let appliedAnyHit = false;

    for (const root of topRoots) {
      const extracted = extractTranslatableContent(root, {
        targetLanguageCode: targetLanguage,
        skipTextNodes: this.handledNodes,
        skipPlaceholders: this.handledPlaceholders,
        idPrefix: `fast_${++this.dynamicCounter}`
      });

      for (const shadowRoot of extracted.shadowRoots) {
        this.attachObserver(shadowRoot);
      }

      const identities = computeBlockIdentities(extracted.blocks, {
        getOriginalText: this.getOriginalTextForNode
      });

      let rootHasUncachedMiss = false;

      for (const block of extracted.blocks) {
        if (block.nodes.some((n) => this.deferredNodes.has(n))) continue;

        const identity = identities.get(block);
        const cached = identity ? this.identityCache.lookup(scope, identity) : null;

        if (cached) {
          // Anti-ping-pong guard for hostile frameworks reverting the exact same Text node object
          const pingPongBlocked = block.nodes.some((n) =>
            this.recordFastReapplyAndCheckLimit(n)
          );
          if (pingPongBlocked) {
            for (const n of block.nodes) {
              this.dirtyCharacterNodes.delete(n);
            }
            continue;
          }
          if (this.applySingleBlock(block, cached.translated)) {
            appliedAnyHit = true;
            for (const n of block.nodes) {
              this.dirtyCharacterNodes.delete(n);
            }
            continue;
          }
        }

        // Cache miss: now apply live-ticker guardrails only to uncached churn
        let allIgnored = true;
        for (const n of block.nodes) {
          if (this.dirtyCharacterNodes.has(n)) {
            this.dirtyCharacterNodes.delete(n);
            if (!this.recordTextMutationAndCheckIgnored(n)) {
              allIgnored = false;
            }
          } else {
            allIgnored = false;
          }
        }
        if (!allIgnored) {
          rootHasUncachedMiss = true;
        }
      }

      for (const ph of extracted.placeholders) {
        const phIdentity = computePlaceholderIdentity(ph, {
          getOriginalText: this.getOriginalTextForNode
        });
        const cached = this.identityCache.lookup(scope, phIdentity);
        if (cached && this.applyPlaceholder(ph, cached.translated)) {
          appliedAnyHit = true;
        } else {
          rootHasUncachedMiss = true;
        }
      }

      if (!rootHasUncachedMiss) {
        // 100% cache hit (or no translatable content): skip LLM queue, overlay shimmer & budget
        this.removeRootAndDescendants(this.pendingDynamicRoots, root);
      } else {
        const leafTarget = this.addedNodeParentHint.get(root) ?? root;
        if (this.recordLeafChildMutationAndCheckIgnored(leafTarget)) {
          this.removeRootAndDescendants(this.pendingDynamicRoots, root);
        } else {
          this.pendingDynamicRoots.add(root);
        }
      }
    }

    if (appliedAnyHit && this.translatedNodeSet.size > DETACHED_PRUNE_THRESHOLD) {
      this.pruneDisconnectedTracking();
    }

    if (this.pendingDynamicRoots.size > 0) {
      this.scheduleDynamicTranslation();
    }
    this.reportCompletionIfIdle();
  }

  private ensureMutationObserver(): MutationObserver {
    if (this.mutationObserver) return this.mutationObserver;

    this.mutationObserver = new MutationObserver((mutations) => {
      if (this.isApplyingDom || (this.state !== "translated" && this.state !== "translating")) {
        return;
      }

      // Catch pushState/replaceState routes in environments without Navigation API
      if (window === window.top && this.activeRouteUrl && window.location.href !== this.activeRouteUrl) {
        this.handlePotentialUrlChange();
      }

      // If waiting for a new SPA route to mount past its loading skeleton, trigger reload on DOM add
      if (this.pendingSpaRouteReload) {
        const hasNewElement = mutations.some(
          (m) => m.type === "childList" && m.addedNodes.length > 0 && m.target.isConnected
        );
        if (hasNewElement) {
          this.scheduleSpaRouteReload(SPA_CONTENT_RETRY_DEBOUNCE_MS);
        }
        return;
      }

      for (const mutation of mutations) {
        if (!mutation.target.isConnected) continue;
        if (mutation.type === "childList") {
          if (mutation.addedNodes.length === 0) continue;
          const targetEl = mutation.target.nodeType === 1 ? (mutation.target as Element) : null;
          for (const added of mutation.addedNodes) {
            if (added.nodeType === 1) {
              const el = added as Element;
              if (
                el.getAttribute("data-youcanread-ui") === "true" ||
                el.closest("[data-youcanread-ui='true']")
              ) {
                continue;
              }
              if (targetEl) {
                this.addedNodeParentHint.set(el, targetEl);
              }
              this.pendingFastCacheRoots.add(el);
              this.pendingDynamicRoots.add(el);
            } else if (added.nodeType === 3 && added.parentElement) {
              if (added.parentElement.closest("[data-youcanread-ui='true']")) continue;
              const scanRoot = this.findFastScanRoot(added.parentElement);
              if (scanRoot) {
                if (targetEl) {
                  this.addedNodeParentHint.set(scanRoot, targetEl);
                }
                this.pendingFastCacheRoots.add(scanRoot);
                this.pendingDynamicRoots.add(scanRoot);
              }
            }
          }
        } else if (mutation.type === "characterData" && mutation.target.nodeType === 3) {
          const textNode = mutation.target as Text;
          if (textNode.parentElement?.closest("[data-youcanread-ui='true']")) continue;
          // If the page's own SPA updated/reverted a previously translated text node,
          // re-check identity cache first before applying live-ticker throttling on misses.
          if (textNode.nodeValue !== this.appliedNodeText.get(textNode)) {
            if (this.textMutationStats.get(textNode)?.ignored) {
              continue;
            }
            this.deferredNodes.delete(textNode);
            this.handledNodes.delete(textNode);
            this.originalNodeText.set(textNode, textNode.nodeValue ?? "");
            this.dirtyCharacterNodes.add(textNode);
            const scanRoot =
              this.nodeToContainer.get(textNode)?.isConnected
                ? this.nodeToContainer.get(textNode)!
                : this.findFastScanRoot(textNode.parentElement);
            if (scanRoot) {
              this.pendingFastCacheRoots.add(scanRoot);
              this.pendingDynamicRoots.add(scanRoot);
            }
          }
        } else if (mutation.type === "attributes") {
          if (!this.isVisibilityRevealingAttributeMutation(mutation)) continue;
          const el = mutation.target as Element;
          if (
            el === document.body ||
            el === document.documentElement ||
            el.getAttribute("data-youcanread-ui") === "true" ||
            el.closest("[data-youcanread-ui='true']")
          ) {
            continue;
          }
          this.pendingFastCacheRoots.add(el);
          this.pendingDynamicRoots.add(el);
        }
      }

      if (this.state === "translated") {
        this.schedulePendingMutationWork();
      }
    });

    return this.mutationObserver;
  }

  private attachObserver(root: Node): void {
    if (!isObservedRootConnected(root) || this.observedRoots.has(root)) return;

    const observer = this.ensureMutationObserver();
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["hidden", "open", "aria-hidden", "data-state"]
    });
    this.observedRoots.add(root);
  }

  private scheduleDynamicTranslation(): void {
    if (this.mutationTimer) clearTimeout(this.mutationTimer);
    this.mutationTimer = setTimeout(() => {
      this.mutationTimer = null;
      void this.flushDynamicTranslations();
    }, MUTATION_DEBOUNCE_MS);
  }

  private async drainPendingRoots(
    sessionId: string,
    targetLanguage: string,
    brief: TranslationBrief | null,
    token: number,
    enforceBudget: boolean,
    onProgress?: (delta: { succeeded: number; failed: number; addedTotal?: number }) => void
  ): Promise<{ found: number; succeeded: number; failed: number }> {
    const roots = Array.from(this.pendingDynamicRoots).filter((el) => el.isConnected);
    this.pendingDynamicRoots.clear();
    if (roots.length === 0) return { found: 0, succeeded: 0, failed: 0 };

    if (
      enforceBudget &&
      (this.dynamicBlocksUsed >= DYNAMIC_MAX_BLOCKS_PER_ROUTE ||
        this.dynamicCharsUsed >= DYNAMIC_MAX_CHARS_PER_ROUTE)
    ) {
      this.notifyDynamicBudgetReached();
      return { found: 0, succeeded: 0, failed: 0 };
    }

    // Deduplicate nested roots so we don't scan the same subtree twice
    const topRoots = roots.filter(
      (candidate) => !roots.some((other) => other !== candidate && other.contains(candidate))
    );

    const blocks: ExtractedTextBlock[] = [];
    const placeholders: ExtractedPlaceholder[] = [];
    const seenNodes = new Set<Text>();

    for (const root of topRoots) {
      const extracted = extractTranslatableContent(root, {
        targetLanguageCode: targetLanguage,
        skipTextNodes: this.handledNodes,
        skipPlaceholders: this.handledPlaceholders,
        idPrefix: `dyn_${++this.dynamicCounter}`
      });

      for (const shadowRoot of extracted.shadowRoots) {
        this.attachObserver(shadowRoot);
      }

      for (const block of extracted.blocks) {
        if (block.nodes.some((n) => seenNodes.has(n) || this.deferredNodes.has(n))) continue;
        block.nodes.forEach((n) => seenNodes.add(n));
        blocks.push(block);
      }
      placeholders.push(...extracted.placeholders);
    }

    if (blocks.length === 0 && placeholders.length === 0) {
      return { found: 0, succeeded: 0, failed: 0 };
    }

    // Apply any identity-cache hits before charging dynamic budget or flashing overlay
    const scope = this.activeIdentityScope ?? this.computeCurrentIdentityScope(targetLanguage);
    const identities = computeBlockIdentities(blocks, {
      getOriginalText: this.getOriginalTextForNode
    });
    const uncachedBlocks: ExtractedTextBlock[] = [];
    for (const block of blocks) {
      const identity = identities.get(block);
      const cached = identity ? this.identityCache.lookup(scope, identity) : null;
      if (cached && this.applySingleBlock(block, cached.translated)) {
        continue;
      }
      uncachedBlocks.push(block);
    }

    const uncachedPlaceholders: ExtractedPlaceholder[] = [];
    for (const ph of placeholders) {
      const phIdentity = computePlaceholderIdentity(ph, {
        getOriginalText: this.getOriginalTextForNode
      });
      const cached = this.identityCache.lookup(scope, phIdentity);
      if (cached && this.applyPlaceholder(ph, cached.translated)) {
        continue;
      }
      uncachedPlaceholders.push(ph);
    }

    if (uncachedBlocks.length === 0 && uncachedPlaceholders.length === 0) {
      if (this.translatedNodeSet.size > DETACHED_PRUNE_THRESHOLD) {
        this.pruneDisconnectedTracking();
      }
      return { found: 0, succeeded: 0, failed: 0 };
    }

    const activeBrief =
      brief ?? (await this.ensureActiveBrief(sessionId, targetLanguage, uncachedBlocks, token));
    if (!activeBrief || token !== this.runToken) {
      if (token === this.runToken) {
        for (const root of topRoots) {
          if (root.isConnected) {
            this.pendingDynamicRoots.add(root);
          }
        }
      }
      return { found: 0, succeeded: 0, failed: 0 };
    }

    const viewportHeight = window.innerHeight || 900;
    let prioritized: ExtractedTextBlock[];
    if (typeof IntersectionObserver !== "undefined") {
      const threshold = enforceBudget ? DYNAMIC_LAZY_THRESHOLD : LAZY_TRANSLATE_THRESHOLD;
      const { eager, deferred } = partitionBlocksForViewport(
        uncachedBlocks,
        viewportHeight,
        threshold
      );
      prioritized = eager;
      if (deferred.length > 0) {
        this.registerDeferredBlocks(deferred);
      }
    } else {
      prioritized = prioritizeBlocksByViewport(uncachedBlocks, viewportHeight);
    }

    let chargedBlocks = 0;
    let chargedChars = 0;
    if (enforceBudget && prioritized.length > 0) {
      const budgeted: ExtractedTextBlock[] = [];
      let hitCap = false;
      for (const block of prioritized) {
        const chars = block.serializedText.length;
        if (
          this.dynamicBlocksUsed + 1 > DYNAMIC_MAX_BLOCKS_PER_ROUTE ||
          this.dynamicCharsUsed + chars > DYNAMIC_MAX_CHARS_PER_ROUTE
        ) {
          hitCap = true;
          break;
        }
        this.dynamicBlocksUsed++;
        this.dynamicCharsUsed += chars;
        chargedBlocks++;
        chargedChars += chars;
        budgeted.push(block);
      }
      prioritized = budgeted;
      if (hitCap) {
        this.notifyDynamicBudgetReached();
      }
    }

    if (prioritized.length === 0 && uncachedPlaceholders.length === 0) {
      return { found: 0, succeeded: 0, failed: 0 };
    }

    if (prioritized.length > 0) {
      this.overlay.addBlocks(prioritized, "queued");
      onProgress?.({ succeeded: 0, failed: 0, addedTotal: prioritized.length });
    }

    let succeeded = 0;
    let failed = 0;
    const processResult = await this.processBlocks(
      prioritized,
      sessionId,
      targetLanguage,
      activeBrief,
      token,
      (ev) => {
        succeeded += ev.succeeded;
        failed += ev.failed;
        onProgress?.(ev);
      },
      true,
      uncachedPlaceholders.length > 0 ? { placeholders: uncachedPlaceholders } : undefined
    );

    // Don't burn dynamic route budget when SW transport failed before translating
    if (enforceBudget && processResult.transportError && succeeded === 0 && chargedBlocks > 0) {
      this.dynamicBlocksUsed = Math.max(0, this.dynamicBlocksUsed - chargedBlocks);
      this.dynamicCharsUsed = Math.max(0, this.dynamicCharsUsed - chargedChars);
      this.dynamicBudgetNotified = false;
    }

    if (token === this.runToken) {
      this.flushIdentityCacheWrites(targetLanguage);
      if (this.translatedNodeSet.size > DETACHED_PRUNE_THRESHOLD) {
        this.pruneDisconnectedTracking();
      }
    }

    return { found: prioritized.length, succeeded, failed };
  }

  private notifyDynamicBudgetReached(): void {
    if (this.dynamicBudgetNotified) return;
    this.dynamicBudgetNotified = true;
    this.recordCompletion(`${this.activeSessionId ?? "ycr"}:budget`, "statusDynamicPaused", false);
  }

  private async flushDynamicTranslations(): Promise<void> {
    if (
      this.isFlushingDynamic ||
      this.state !== "translated" ||
      !this.activeLanguage ||
      !this.activeSessionId ||
      this.pendingSpaRouteReload
    ) {
      return;
    }

    this.isFlushingDynamic = true;
    const token = this.runToken;
    const noticeSessionId = `${this.activeSessionId}:dyn:${++this.incrementalNoticeCounter}`;
    let dynamicTotal = 0;
    let dynamicDone = 0;

    try {
      const result = await this.drainPendingRoots(
        this.activeSessionId,
        this.activeLanguage,
        this.activeBrief,
        token,
        true,
        (ev) => {
          if (ev.addedTotal) dynamicTotal += ev.addedTotal;
          dynamicDone += ev.succeeded + ev.failed;
          if (dynamicTotal > 0 && token === this.runToken) {
            this.overlay.setStage("translating");
            this.reportTabProgress({
              sessionId: noticeSessionId,
              status: "progress",
              message: t("progressTranslatingDynamic"),
              progress: computeTranslationProgress(dynamicDone, dynamicTotal, "incremental")
            });
          }
        }
      );

      if (token !== this.runToken || result.found === 0) return;

      this.recordCompletion(
        noticeSessionId,
        result.failed > 0 ? "statusPartialDynamicFailure" : undefined
      );
    } finally {
      if (token === this.runToken) {
        this.isFlushingDynamic = false;
        if (
          this.state === "translated" &&
          this.pendingDynamicRoots.size > 0 &&
          !this.pendingSpaRouteReload &&
          (this.activeBrief !== null ||
            Date.now() - this.lastBriefRecoveryFailureAt >= BRIEF_RECOVERY_COOLDOWN_MS)
        ) {
          this.scheduleDynamicTranslation();
        }
        this.reportCompletionIfIdle();
      }
    }
  }

  private cancelActiveSession(): void {
    this.runToken++;
    this.retryingBlocks.clear();
    this.overlay.destroy();
    this.clearLazyBlocks();
    this.detachVisibilityListener();
    this.detachRouteListeners();
    this.swKeepalive.stop();
    this.pendingSpaRouteReload = false;
    this.isFlushingDynamic = false;
    this.briefRecoveryPromise = null;
    if (this.activeSessionId) {
      this.sendPageSignal({ type: "ABORT_SESSION", sessionId: this.activeSessionId });
    }
  }

  restoreAll(): void {
    if (this.retryingBlocks.size > 0) this.cancelActiveSession();
    this.runToken++;
    this.pendingCompletion = null;
    this.overlay.destroy();
    this.clearLazyBlocks();
    this.detachVisibilityListener();
    this.detachRouteListeners();
    this.swKeepalive.stop();
    this.pendingSpaRouteReload = false;
    this.isFlushingDynamic = false;
    this.briefRecoveryPromise = null;
    this.lastBriefRecoveryFailureAt = 0;
    if (this.mutationTimer) {
      clearTimeout(this.mutationTimer);
      this.mutationTimer = null;
    }
    this.pendingDynamicRoots.clear();
    this.pendingFastCacheRoots.clear();
    this.fastCacheScheduled = false;
    this.dirtyCharacterNodes = new WeakSet<Text>();
    this.addedNodeParentHint = new WeakMap<Element, Element>();
    this.fastReapplyStats = new WeakMap<Text, FastReapplyStat>();
    this.nodeToContainer = new WeakMap<Text, Element>();
    this.resetDynamicBudget();
    this.textMutationStats = new WeakMap<Text, MutationFrequencyStat>();
    this.leafMutationStats = new WeakMap<Element, MutationFrequencyStat>();

    if (this.mutationObserver) {
      this.mutationObserver.disconnect();
      this.mutationObserver = null;
    }
    this.observedRoots = new WeakSet<Node>();

    this.isApplyingDom = true;
    try {
      for (const node of this.translatedNodeSet) {
        const original = this.originalNodeText.get(node);
        const applied = this.appliedNodeText.get(node);
        if (original !== undefined && node.nodeValue === applied) {
          node.nodeValue = original;
        }
      }
      this.translatedNodeSet.clear();
      this.handledNodes = new WeakSet<Text>();

      for (const [el, origPh] of this.originalPlaceholders.entries()) {
        if (el.isConnected) {
          el.placeholder = origPh;
        }
      }
      this.originalPlaceholders.clear();
      this.handledPlaceholders = new WeakSet<Element>();

      if (this.originalTitle !== null && document.title === this.appliedTitle) {
        document.title = this.originalTitle;
      }
      this.originalTitle = null;
      this.appliedTitle = null;
    } finally {
      this.isApplyingDom = false;
    }

    this.state = "idle";
    this.activeLanguage = null;
    this.activeLanguageLabel = "";
    this.activeSessionId = null;
    this.rootSessionId = null;
    this.activeBrief = null;
    this.activeCacheKey = undefined;
    this.activeIdentityScope = null;
    this.activeRouteUrl = null;
    this.clearTabProgress();
  }
}
