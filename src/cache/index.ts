import { openConfirmDialog } from "../shared/confirmDialog.js";
import { applyI18nToDocument, t } from "../shared/i18n.js";
import { formatCacheBytes, getPersistentCache } from "../shared/persistentCache.js";
import { BackgroundTransportError, sendRuntimeMessage } from "../shared/runtimeMessaging.js";
import {
  clearAllSessionTranslationCaches,
  clearSessionCachesForDomain,
  getSettings,
  SETTINGS_KEY
} from "../shared/storage.js";
import {
  formatDateTime,
  formatExactTokens,
  formatRelativeTime,
  TOKEN_USAGE_STORAGE_KEY
} from "../shared/tokenStats.js";
import { getTranslationStyleLabel } from "../shared/translationStyle.js";
import type {
  BackgroundRequest,
  CacheDomainsSnapshot,
  ClearDomainCacheResult,
  DomainCacheSummary,
  PersistentCacheStats,
  TranslationStyle
} from "../shared/types.js";
import { normalizeCacheDomain } from "../shared/urlRoute.js";
import {
  DEFAULT_VISIBLE_SITES,
  filterAndSortDomains,
  formatDomainLabel,
  getAvailableStyles,
  getDomainPageCount,
  SITES_PAGE_STEP,
  type SiteSortKey,
  sliceVisibleDomains
} from "./cacheView.js";

const cacheActionsEl = document.getElementById("cache-actions") as HTMLDivElement;
const btnClearAllEl = document.getElementById("btn-clear-all") as HTMLButtonElement;
const cacheErrorEl = document.getElementById("cache-error") as HTMLParagraphElement;
const cacheStatusEl = document.getElementById("cache-status") as HTMLParagraphElement;

const cacheLoadingEl = document.getElementById("cache-loading") as HTMLDivElement;
const cacheEmptyEl = document.getElementById("cache-empty") as HTMLElement;
const cacheEmptyTitleEl = document.getElementById("cache-empty-title") as HTMLParagraphElement;
const cacheEmptyDescEl = document.getElementById("cache-empty-desc") as HTMLParagraphElement;
const cacheContentEl = document.getElementById("cache-content") as HTMLDivElement;

const kpiCachedSitesEl = document.getElementById("kpi-cached-sites") as HTMLElement;
const kpiCacheUsedEl = document.getElementById("kpi-cache-used") as HTMLElement;
const kpiCacheLimitEl = document.getElementById("kpi-cache-limit") as HTMLElement;
const kpiCachedPagesEl = document.getElementById("kpi-cached-pages") as HTMLElement;

const sitesCountEl = document.getElementById("sites-count") as HTMLSpanElement;
const filterDomainEl = document.getElementById("filter-domain") as HTMLInputElement;
const filterStyleEl = document.getElementById("filter-style") as HTMLSelectElement;
const sortSitesEl = document.getElementById("sort-sites") as HTMLSelectElement;
const btnResetFiltersEl = document.getElementById("btn-reset-filters") as HTMLButtonElement;

const sitesFilteredEmptyEl = document.getElementById("sites-filtered-empty") as HTMLDivElement;
const sitesFilteredEmptyTitleEl = document.getElementById(
  "sites-filtered-empty-title"
) as HTMLParagraphElement;
const btnEmptyResetEl = document.getElementById("btn-empty-reset") as HTMLButtonElement;
const sitesTableWrapEl = document.getElementById("sites-table-wrap") as HTMLDivElement;
const sitesTbodyEl = document.getElementById("sites-tbody") as HTMLTableSectionElement;
const sitesPaginationEl = document.getElementById("sites-pagination") as HTMLDivElement;
const sitesPaginationInfoEl = document.getElementById("sites-pagination-info") as HTMLSpanElement;
const btnShowMoreEl = document.getElementById("btn-show-more") as HTMLButtonElement;

const confirmDialogEl = document.getElementById("confirm-dialog") as HTMLDialogElement;

let currentSnapshot: CacheDomainsSnapshot | null = null;
let domainQuery = "";
let selectedStyleFilter: TranslationStyle | "" = "";
let currentSort: SiteSortKey = "size";
let visibleLimit = DEFAULT_VISIBLE_SITES;
let statusTimer: number | null = null;
let clearingDomain: string | null = null;

function showStatus(message: string, kind: "ok" | "error" | "" = "", autoClearMs = 0): void {
  if (statusTimer !== null) {
    window.clearTimeout(statusTimer);
    statusTimer = null;
  }
  if (!message) {
    cacheStatusEl.textContent = "";
    cacheStatusEl.className = "ui-status cache-status";
    cacheStatusEl.hidden = true;
    return;
  }
  cacheStatusEl.textContent = message;
  cacheStatusEl.className =
    kind === "error"
      ? "ui-error cache-status"
      : kind === "ok"
        ? "ui-status ui-status--ok cache-status"
        : "ui-status cache-status";
  cacheStatusEl.hidden = false;
  if (autoClearMs > 0) {
    statusTimer = window.setTimeout(() => {
      cacheStatusEl.textContent = "";
      cacheStatusEl.className = "ui-status cache-status";
      cacheStatusEl.hidden = true;
      statusTimer = null;
    }, autoClearMs);
  }
}

async function callBackground<T>(message: BackgroundRequest): Promise<T> {
  try {
    return await sendRuntimeMessage<T>(message);
  } catch (error) {
    if (error instanceof BackgroundTransportError) {
      if (message.type === "GET_CACHE_DOMAINS") {
        const settings = await getSettings();
        const cache = getPersistentCache();
        const [stats, domains] = await Promise.all([
          cache.getStats(settings.cacheMaxSizeMb),
          cache.listDomains()
        ]);
        return { stats, domains } as unknown as T;
      }
      if (message.type === "CLEAR_DOMAIN_CACHE") {
        const target = normalizeCacheDomain(message.domain);
        const settings = await getSettings();
        const cache = getPersistentCache();
        const [sessionRemoved, result] = await Promise.all([
          clearSessionCachesForDomain(target),
          cache.clearDomain(target, settings.cacheMaxSizeMb)
        ]);
        const domains = await cache.listDomains();
        return {
          domain: target,
          deletedCount: result.deletedCount + sessionRemoved,
          stats: result.stats,
          domains
        } as unknown as T;
      }
      if (message.type === "CLEAR_PERSISTENT_CACHE") {
        const settings = await getSettings();
        await clearAllSessionTranslationCaches();
        const stats: PersistentCacheStats = await getPersistentCache().clearAll(
          settings.cacheMaxSizeMb
        );
        return stats as unknown as T;
      }
    }
    throw error;
  }
}

function renderOverview(snapshot: CacheDomainsSnapshot): void {
  const { stats, domains } = snapshot;

  kpiCachedSitesEl.textContent = formatExactTokens(domains.length);

  const usedLabel = formatCacheBytes(stats.totalBytes);
  kpiCacheUsedEl.textContent = usedLabel;
  kpiCacheUsedEl.title =
    stats.totalRawBytes > stats.totalBytes
      ? t("cacheMetricUsedRawTitle", [usedLabel, formatCacheBytes(stats.totalRawBytes)])
      : usedLabel;

  kpiCacheLimitEl.textContent =
    stats.maxSizeMb <= 0 ? t("optionsCacheOff") : `${stats.maxSizeMb} MB`;

  const totalPages = Math.max(stats.routeBundleCount, stats.briefCount);
  kpiCachedPagesEl.textContent = formatExactTokens(totalPages);
  if (stats.hitCount > 0) {
    kpiCachedPagesEl.title =
      stats.hitCount === 1
        ? t("cacheMetricHitsOne")
        : t("cacheMetricHitsMany", formatExactTokens(stats.hitCount));
  } else {
    kpiCachedPagesEl.removeAttribute("title");
  }
}

function populateStyleFilter(domains: readonly DomainCacheSummary[]): void {
  const availableStyles = getAvailableStyles(domains);

  filterStyleEl.textContent = "";
  const allOpt = document.createElement("option");
  allOpt.value = "";
  allOpt.textContent = t("cacheFilterAllStyles");
  filterStyleEl.appendChild(allOpt);

  for (const style of availableStyles) {
    const opt = document.createElement("option");
    opt.value = style;
    opt.textContent = getTranslationStyleLabel(style);
    filterStyleEl.appendChild(opt);
  }

  if (selectedStyleFilter && !availableStyles.includes(selectedStyleFilter)) {
    selectedStyleFilter = "";
  }
  filterStyleEl.value = selectedStyleFilter;
  filterStyleEl.hidden = availableStyles.length <= 1;
}

function renderSitesSection(snapshot: CacheDomainsSnapshot): void {
  const localFilesLabel = t("cacheDomainLocalFiles");
  const allDomains = snapshot.domains;
  const filtered = filterAndSortDomains(allDomains, {
    query: domainQuery,
    style: selectedStyleFilter,
    sort: currentSort,
    localFilesLabel
  });

  const trimmedQuery = domainQuery.trim();
  const hasFilter = Boolean(trimmedQuery || selectedStyleFilter);
  btnResetFiltersEl.hidden = !hasFilter;
  sitesCountEl.textContent = hasFilter
    ? `${filtered.length} / ${allDomains.length}`
    : allDomains.length === 1
      ? t("cacheSiteCountOne")
      : t("cacheSiteCountMany", formatExactTokens(allDomains.length));

  sitesTbodyEl.textContent = "";

  if (filtered.length === 0) {
    sitesFilteredEmptyTitleEl.textContent = trimmedQuery
      ? t("cacheFilteredEmptyForQuery", trimmedQuery)
      : t("cacheFilteredEmpty");
    sitesFilteredEmptyEl.hidden = false;
    sitesTableWrapEl.hidden = true;
    sitesPaginationEl.hidden = true;
    return;
  }

  sitesFilteredEmptyEl.hidden = true;
  sitesTableWrapEl.hidden = false;

  const slice = sliceVisibleDomains(filtered, visibleLimit);
  const fragment = document.createDocumentFragment();

  for (const item of slice.visible) {
    const tr = document.createElement("tr");
    const displayDomain = formatDomainLabel(item.domain, localFilesLabel);
    const pageCount = getDomainPageCount(item);

    const tdSite = document.createElement("td");
    const siteCell = document.createElement("div");
    siteCell.className = "site-cell";

    const domainEl = document.createElement("span");
    domainEl.className = "site-domain";
    domainEl.textContent = displayDomain;
    domainEl.title = displayDomain;
    siteCell.appendChild(domainEl);

    if (pageCount === 0 && item.entryCount > 0) {
      const subEl = document.createElement("span");
      subEl.className = "site-sub";
      subEl.textContent =
        item.entryCount === 1
          ? t("cacheDomainEntriesOne")
          : t("cacheDomainEntriesMany", formatExactTokens(item.entryCount));
      siteCell.appendChild(subEl);
    }

    tdSite.appendChild(siteCell);
    tr.appendChild(tdSite);

    const tdStyles = document.createElement("td");
    if (item.styles.length > 0) {
      const stylesWrap = document.createElement("div");
      stylesWrap.className = "site-styles";
      for (const style of item.styles) {
        const tag = document.createElement("span");
        tag.className = "ui-tag";
        tag.textContent = getTranslationStyleLabel(style);
        stylesWrap.appendChild(tag);
      }
      tdStyles.appendChild(stylesWrap);
    } else {
      tdStyles.textContent = "—";
      tdStyles.classList.add("muted-value");
    }
    tr.appendChild(tdStyles);

    const tdPages = document.createElement("td");
    tdPages.className = "num";
    if (pageCount > 0) {
      tdPages.textContent = formatExactTokens(pageCount);
    } else {
      tdPages.textContent = "—";
      tdPages.classList.add("muted-value");
    }
    tr.appendChild(tdPages);

    const tdSize = document.createElement("td");
    tdSize.className = "num";
    const strongSize = document.createElement("strong");
    strongSize.textContent = formatCacheBytes(item.totalBytes);
    tdSize.appendChild(strongSize);
    tr.appendChild(tdSize);

    const tdTime = document.createElement("td");
    tdTime.className = "num muted-value";
    if (item.lastUsedAt > 0) {
      tdTime.title = formatDateTime(item.lastUsedAt);
      tdTime.textContent = formatRelativeTime(item.lastUsedAt);
    } else {
      tdTime.textContent = "—";
    }
    tr.appendChild(tdTime);

    const tdActions = document.createElement("td");
    tdActions.className = "num site-actions-cell";
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "ui-btn ui-btn--danger-ghost site-clear-btn";
    clearBtn.textContent = t("actionClear");
    clearBtn.setAttribute("aria-label", t("cacheDomainClearAria", displayDomain));
    clearBtn.disabled = clearingDomain === item.domain;
    clearBtn.addEventListener("click", () => {
      void handleClearDomain(item.domain, displayDomain);
    });
    tdActions.appendChild(clearBtn);
    tr.appendChild(tdActions);

    fragment.appendChild(tr);
  }

  sitesTbodyEl.appendChild(fragment);

  if (slice.hasMore) {
    sitesPaginationInfoEl.textContent = t("cacheShowingRange", [
      formatExactTokens(slice.shown),
      formatExactTokens(slice.total)
    ]);
    sitesPaginationEl.hidden = false;
  } else {
    sitesPaginationEl.hidden = true;
  }
}

function renderAll(snapshot: CacheDomainsSnapshot): void {
  currentSnapshot = snapshot;
  cacheLoadingEl.hidden = true;
  cacheErrorEl.hidden = true;

  const hasDomains = snapshot.domains.length > 0;
  const hasStoredData =
    snapshot.stats.totalBytes > 0 ||
    snapshot.stats.bundleCount > 0 ||
    snapshot.stats.contentEntryCount > 0;
  const hasAnyCache = hasDomains || hasStoredData;

  cacheActionsEl.hidden = !hasAnyCache;
  cacheEmptyEl.hidden = hasDomains;
  cacheContentEl.hidden = !hasDomains;

  if (!hasDomains) {
    if (!snapshot.stats.enabled || snapshot.stats.maxSizeMb <= 0) {
      cacheEmptyTitleEl.textContent = t("cacheDisabledTitle");
      cacheEmptyDescEl.textContent = t("cacheDisabledDesc");
    } else {
      cacheEmptyTitleEl.textContent = t("cacheEmptyTitle");
      cacheEmptyDescEl.textContent = t("cacheEmptyDesc");
    }
    return;
  }

  renderOverview(snapshot);
  populateStyleFilter(snapshot.domains);
  renderSitesSection(snapshot);
}

function resetFilters(): void {
  domainQuery = "";
  selectedStyleFilter = "";
  visibleLimit = DEFAULT_VISIBLE_SITES;
  filterDomainEl.value = "";
  filterStyleEl.value = "";
  if (currentSnapshot) {
    renderSitesSection(currentSnapshot);
  }
}

async function handleClearDomain(domain: string, displayDomain: string): Promise<void> {
  const confirmed = await openConfirmDialog(confirmDialogEl, {
    title: t("cacheClearDomainTitle", displayDomain),
    description: t("cacheClearDomainDesc", displayDomain),
    confirmLabel: t("cacheClearDomainConfirm"),
    destructive: true
  });
  if (!confirmed) return;

  clearingDomain = domain;
  if (currentSnapshot) {
    renderSitesSection(currentSnapshot);
  }

  try {
    const result = await callBackground<ClearDomainCacheResult>({
      type: "CLEAR_DOMAIN_CACHE",
      domain
    });
    clearingDomain = null;
    renderAll({ stats: result.stats, domains: result.domains });
    showStatus(t("cacheDomainCleared", displayDomain), "ok", 2500);
  } catch (error) {
    clearingDomain = null;
    if (currentSnapshot) {
      renderSitesSection(currentSnapshot);
    }
    showStatus(error instanceof Error ? error.message : String(error), "error", 3500);
  }
}

async function loadCacheDomains(): Promise<void> {
  try {
    const snapshot = await callBackground<CacheDomainsSnapshot>({ type: "GET_CACHE_DOMAINS" });
    renderAll(snapshot);
  } catch (error) {
    cacheLoadingEl.hidden = true;
    cacheErrorEl.textContent = error instanceof Error ? error.message : String(error);
    cacheErrorEl.hidden = false;
  }
}

filterDomainEl.addEventListener("input", () => {
  domainQuery = filterDomainEl.value;
  visibleLimit = DEFAULT_VISIBLE_SITES;
  if (currentSnapshot) {
    renderSitesSection(currentSnapshot);
  }
});

filterStyleEl.addEventListener("change", () => {
  selectedStyleFilter = filterStyleEl.value as TranslationStyle | "";
  visibleLimit = DEFAULT_VISIBLE_SITES;
  if (currentSnapshot) {
    renderSitesSection(currentSnapshot);
  }
});

sortSitesEl.addEventListener("change", () => {
  currentSort = sortSitesEl.value as SiteSortKey;
  visibleLimit = DEFAULT_VISIBLE_SITES;
  if (currentSnapshot) {
    renderSitesSection(currentSnapshot);
  }
});

btnResetFiltersEl.addEventListener("click", resetFilters);
btnEmptyResetEl.addEventListener("click", resetFilters);

btnShowMoreEl.addEventListener("click", () => {
  visibleLimit += SITES_PAGE_STEP;
  if (currentSnapshot) {
    renderSitesSection(currentSnapshot);
  }
});

btnClearAllEl.addEventListener("click", () => {
  void (async () => {
    const confirmed = await openConfirmDialog(confirmDialogEl, {
      title: t("optionsClearCacheTitle"),
      description: t("optionsClearCacheDesc"),
      confirmLabel: t("cacheActionClearAll"),
      destructive: true
    });
    if (!confirmed) return;
    btnClearAllEl.disabled = true;
    try {
      const stats = await callBackground<PersistentCacheStats>({
        type: "CLEAR_PERSISTENT_CACHE"
      });
      renderAll({ stats, domains: [] });
      showStatus(t("optionsCacheCleared"), "ok", 2500);
    } catch (error) {
      showStatus(error instanceof Error ? error.message : String(error), "error", 3500);
    } finally {
      btnClearAllEl.disabled = false;
    }
  })();
});

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes[SETTINGS_KEY] || changes[TOKEN_USAGE_STORAGE_KEY]) {
    void loadCacheDomains();
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    void loadCacheDomains();
  }
});

applyI18nToDocument(document);
void loadCacheDomains();
