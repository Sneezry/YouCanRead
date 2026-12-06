import { openConfirmDialog } from "../shared/confirmDialog.js";
import { applyI18nToDocument, t } from "../shared/i18n.js";
import { getTargetLanguageLabel } from "../shared/languages.js";
import { BackgroundTransportError, sendRuntimeMessage } from "../shared/runtimeMessaging.js";
import {
  clearTokenUsageStore,
  computeCacheHitRate,
  createEmptyTokenUsageStore,
  formatCompactTokens,
  formatDateTime,
  formatExactTokens,
  formatPercent,
  formatRelativeTime,
  getTokenUsageStore,
  TOKEN_USAGE_STORAGE_KEY
} from "../shared/tokenStats.js";
import type {
  BackgroundRequest,
  ModelTokenUsage,
  PageTokenUsageRecord,
  TokenCounterSet,
  TokenUsageStore
} from "../shared/types.js";

type PageSortKey = "recent" | "total" | "cache-rate";

const usageActionsEl = document.getElementById("usage-actions") as HTMLDivElement;
const btnExportJsonEl = document.getElementById("btn-export-json") as HTMLButtonElement;
const btnClearAllEl = document.getElementById("btn-clear-all") as HTMLButtonElement;
const usageErrorEl = document.getElementById("usage-error") as HTMLParagraphElement;

const usageLoadingEl = document.getElementById("usage-loading") as HTMLDivElement;
const usageEmptyEl = document.getElementById("usage-empty") as HTMLElement;
const usageContentEl = document.getElementById("usage-content") as HTMLDivElement;

const kpiTotalTokensEl = document.getElementById("kpi-total-tokens") as HTMLElement;
const kpiInputTokensEl = document.getElementById("kpi-input-tokens") as HTMLElement;
const kpiOutputTokensEl = document.getElementById("kpi-output-tokens") as HTMLElement;
const kpiCacheRateEl = document.getElementById("kpi-cache-rate") as HTMLElement;

const modelsTbodyEl = document.getElementById("models-tbody") as HTMLTableSectionElement;

const pagesCountEl = document.getElementById("pages-count") as HTMLSpanElement;
const filterSearchEl = document.getElementById("filter-search") as HTMLInputElement;
const filterModelEl = document.getElementById("filter-model") as HTMLSelectElement;
const sortPagesEl = document.getElementById("sort-pages") as HTMLSelectElement;
const btnResetFiltersEl = document.getElementById("btn-reset-filters") as HTMLButtonElement;
const btnEmptyResetEl = document.getElementById("btn-empty-reset") as HTMLButtonElement;
const pagesFilteredEmptyEl = document.getElementById("pages-filtered-empty") as HTMLDivElement;
const pagesTableWrapEl = document.getElementById("pages-table-wrap") as HTMLDivElement;
const pagesTbodyEl = document.getElementById("pages-tbody") as HTMLTableSectionElement;

const confirmDialogEl = document.getElementById("confirm-dialog") as HTMLDialogElement | null;

let currentStore: TokenUsageStore = createEmptyTokenUsageStore();
let selectedModelFilter = new URLSearchParams(location.search).get("model") ?? "";
let searchQuery = "";
let currentSort: PageSortKey = "recent";
const expandedRouteKeys = new Set<string>();

async function callBackground<T>(req: BackgroundRequest): Promise<T> {
  try {
    return await sendRuntimeMessage<T>(req);
  } catch (error) {
    if (error instanceof BackgroundTransportError) {
      if (req.type === "GET_TOKEN_USAGE") {
        return (await getTokenUsageStore()) as unknown as T;
      }
      if (req.type === "CLEAR_TOKEN_USAGE") {
        return (await clearTokenUsageStore()) as unknown as T;
      }
    }
    throw error;
  }
}

function isSafeHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function createChevronSvg(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "page-chevron");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "M6 3.5L10.5 8L6 12.5");
  svg.appendChild(path);
  return svg;
}

function getEffectivePageCounters(
  page: PageTokenUsageRecord,
  modelFilter: string
): {
  counters: TokenCounterSet;
  contextRequests: number;
  translationRequests: number;
  lastUsedAt: number;
} {
  if (modelFilter) {
    const m = page.byModel[modelFilter];
    if (m) {
      return {
        counters: m,
        contextRequests: m.contextRequests,
        translationRequests: m.translationRequests,
        lastUsedAt: m.lastUsedAt || page.lastUsedAt
      };
    }
  }
  return {
    counters: page.totals,
    contextRequests: page.stages.context.requestCount,
    translationRequests: page.stages.translation.requestCount,
    lastUsedAt: page.lastUsedAt
  };
}

function renderOverview(store: TokenUsageStore): void {
  const { totals } = store;
  const cacheRate = computeCacheHitRate(totals.inputTokens, totals.cachedInputTokens);

  kpiTotalTokensEl.textContent = formatCompactTokens(totals.totalTokens);
  kpiTotalTokensEl.title =
    totals.requestCount === 1
      ? t("usageKpiTotalTitleOne", formatExactTokens(totals.totalTokens))
      : t("usageKpiTotalTitleMany", [
          formatExactTokens(totals.totalTokens),
          formatExactTokens(totals.requestCount)
        ]);

  kpiInputTokensEl.textContent = formatCompactTokens(totals.inputTokens);
  kpiInputTokensEl.title = `${formatExactTokens(totals.inputTokens)} tokens`;

  kpiOutputTokensEl.textContent = formatCompactTokens(totals.outputTokens);
  kpiOutputTokensEl.title =
    totals.reasoningTokens > 0
      ? t("usageTokensWithReasoning", [
          formatExactTokens(totals.outputTokens),
          formatExactTokens(totals.reasoningTokens)
        ])
      : `${formatExactTokens(totals.outputTokens)} tokens`;

  kpiCacheRateEl.textContent = formatPercent(cacheRate);
  kpiCacheRateEl.title = t("usageCacheHitRatio", [
    formatExactTokens(totals.cachedInputTokens),
    formatExactTokens(totals.inputTokens)
  ]);
}

function renderModelsTable(store: TokenUsageStore): void {
  const models = Object.values(store.byModel).sort(
    (a, b) => b.totalTokens - a.totalTokens || b.requestCount - a.requestCount
  );

  modelsTbodyEl.textContent = "";
  const canFilter = models.length > 1;

  for (const m of models) {
    const isSelected = selectedModelFilter === m.modelId;
    const isFilterable = canFilter || isSelected;
    const tr = document.createElement("tr");
    if (isFilterable) {
      tr.classList.add("is-filterable");
    }
    if (isSelected) {
      tr.classList.add("is-selected");
    }

    const toggleFilter = (restoreFocus: boolean) => {
      if (!isFilterable) return;
      selectedModelFilter = isSelected ? "" : m.modelId;
      filterModelEl.value = selectedModelFilter;
      renderModelsTable(currentStore);
      renderPagesSection(currentStore);
      if (restoreFocus) {
        const nextBtn = modelsTbodyEl.querySelector<HTMLButtonElement>(
          `button.model-filter-btn[data-model-id="${CSS.escape(m.modelId)}"]`
        );
        nextBtn?.focus();
      }
    };

    if (isFilterable) {
      tr.addEventListener("click", () => toggleFilter(false));
    }

    const tdModel = document.createElement("td");
    if (isFilterable) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "model-filter-btn";
      btn.dataset.modelId = m.modelId;
      btn.setAttribute("aria-pressed", isSelected ? "true" : "false");
      btn.title = m.modelId;
      if (isSelected) {
        const dot = document.createElement("span");
        dot.className = "model-selected-dot";
        dot.setAttribute("aria-hidden", "true");
        btn.appendChild(dot);
      }
      btn.append(document.createTextNode(m.modelName || m.modelId));
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        toggleFilter(ev.detail === 0);
      });
      tdModel.appendChild(btn);
    } else {
      const label = document.createElement("span");
      label.textContent = m.modelName || m.modelId;
      label.title = m.modelId;
      tdModel.appendChild(label);
    }
    tr.appendChild(tdModel);

    const tdInput = document.createElement("td");
    tdInput.className = "num";
    tdInput.textContent = formatExactTokens(m.inputTokens);
    tr.appendChild(tdInput);

    const tdOutput = document.createElement("td");
    tdOutput.className = "num";
    tdOutput.textContent = formatExactTokens(m.outputTokens);
    if (m.reasoningTokens > 0) {
      tdOutput.title = t("usageInclReasoning", formatExactTokens(m.reasoningTokens));
    }
    tr.appendChild(tdOutput);

    const tdCache = document.createElement("td");
    tdCache.className = "num";
    if (m.cachedInputTokens > 0) {
      const rate = computeCacheHitRate(m.inputTokens, m.cachedInputTokens);
      tdCache.textContent = formatPercent(rate);
      tdCache.title = `${formatExactTokens(m.cachedInputTokens)} tokens`;
    } else {
      tdCache.textContent = "—";
      tdCache.classList.add("muted-value");
    }
    tr.appendChild(tdCache);

    const tdTotal = document.createElement("td");
    tdTotal.className = "num";
    const strong = document.createElement("strong");
    strong.textContent = formatExactTokens(m.totalTokens);
    tdTotal.appendChild(strong);
    tr.appendChild(tdTotal);

    modelsTbodyEl.appendChild(tr);
  }
}

function populateFilterOptions(store: TokenUsageStore): void {
  const models = Object.values(store.byModel).sort((a, b) => b.totalTokens - a.totalTokens);
  filterModelEl.textContent = "";
  const allModelOpt = document.createElement("option");
  allModelOpt.value = "";
  allModelOpt.textContent = t("usageFilterAllModels");
  filterModelEl.appendChild(allModelOpt);

  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m.modelId;
    opt.textContent = m.modelName || m.modelId;
    filterModelEl.appendChild(opt);
  }

  if (selectedModelFilter && !store.byModel[selectedModelFilter]) {
    selectedModelFilter = "";
  }
  filterModelEl.value = selectedModelFilter;
  filterModelEl.hidden = models.length <= 1;
}

function createStatItem(label: string, value: string, note?: string): HTMLDivElement {
  const item = document.createElement("div");
  item.className = "detail-stat";

  const labelEl = document.createElement("span");
  labelEl.className = "detail-stat-label";
  labelEl.textContent = label;

  const valueEl = document.createElement("span");
  valueEl.className = "detail-stat-value";
  valueEl.textContent = value;

  item.append(labelEl, valueEl);
  if (note) {
    const noteEl = document.createElement("span");
    noteEl.className = "detail-stat-note";
    noteEl.textContent = note;
    item.appendChild(noteEl);
  }
  return item;
}

function buildExpandedPageDetailRow(
  page: PageTokenUsageRecord,
  detailRowId: string
): HTMLTableRowElement {
  const detailTr = document.createElement("tr");
  detailTr.id = detailRowId;
  detailTr.className = "page-detail-row";
  const detailTd = document.createElement("td");
  detailTd.colSpan = 5;

  const panel = document.createElement("div");
  panel.className = "detail-panel";

  // Top row: full link + language / time
  const top = document.createElement("div");
  top.className = "detail-top";

  if (isSafeHttpUrl(page.url)) {
    const link = document.createElement("a");
    link.className = "detail-url";
    link.href = page.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = page.url;
    top.appendChild(link);
  } else {
    const span = document.createElement("span");
    span.className = "detail-meta";
    span.textContent = page.url;
    top.appendChild(span);
  }

  const meta = document.createElement("span");
  meta.className = "detail-meta";
  const langLabel = page.targetLanguage ? getTargetLanguageLabel(page.targetLanguage) : "";
  meta.textContent = [langLabel, formatDateTime(page.lastUsedAt)].filter(Boolean).join(" · ");
  top.appendChild(meta);
  panel.appendChild(top);

  // Compact stats strip for the active view of this page
  const eff = getEffectivePageCounters(page, selectedModelFilter);
  const stats = document.createElement("div");
  stats.className = "detail-stats";

  const cacheRate = computeCacheHitRate(eff.counters.inputTokens, eff.counters.cachedInputTokens);
  stats.append(
    createStatItem(t("usageMetricInput"), formatExactTokens(eff.counters.inputTokens)),
    createStatItem(
      t("usageMetricOutput"),
      formatExactTokens(eff.counters.outputTokens),
      eff.counters.reasoningTokens > 0
        ? t("usageInclReasoning", formatExactTokens(eff.counters.reasoningTokens))
        : undefined
    ),
    createStatItem(
      t("usageMetricCacheHit"),
      eff.counters.cachedInputTokens > 0 ? formatExactTokens(eff.counters.cachedInputTokens) : "0",
      eff.counters.cachedInputTokens > 0 ? formatPercent(cacheRate) : undefined
    ),
    createStatItem(
      t("usageMetricRequests"),
      formatExactTokens(eff.counters.requestCount),
      eff.contextRequests > 0
        ? t("usageRequestSplit", [eff.contextRequests, eff.translationRequests])
        : undefined
    )
  );
  panel.appendChild(stats);

  // Per-model breakdown only when multiple models were used on this page
  const pageModels: ModelTokenUsage[] = Object.values(page.byModel).sort(
    (a, b) => b.totalTokens - a.totalTokens
  );
  if (pageModels.length > 1) {
    const block = document.createElement("div");
    block.className = "detail-block";

    const heading = document.createElement("h3");
    heading.className = "detail-block-title";
    heading.textContent = t("usageModelBreakdown");
    block.appendChild(heading);

    const wrap = document.createElement("div");
    wrap.className = "detail-table-wrap";
    const table = document.createElement("table");
    table.className = "detail-table";

    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    const headers: Array<[string, boolean]> = [
      [t("usageColModel"), false],
      [t("usageMetricInput"), true],
      [t("usageMetricOutput"), true],
      [t("usageMetricTotal"), true]
    ];
    for (const [label, isNum] of headers) {
      const th = document.createElement("th");
      if (isNum) th.className = "num";
      th.textContent = label;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    for (const pm of pageModels) {
      const row = document.createElement("tr");
      const c1 = document.createElement("td");
      c1.textContent = pm.modelName || pm.modelId;
      c1.title = pm.modelId;

      const c2 = document.createElement("td");
      c2.className = "num";
      c2.textContent = formatExactTokens(pm.inputTokens);

      const c3 = document.createElement("td");
      c3.className = "num";
      c3.textContent = formatExactTokens(pm.outputTokens);

      const c4 = document.createElement("td");
      c4.className = "num";
      const strong = document.createElement("strong");
      strong.textContent = formatExactTokens(pm.totalTokens);
      c4.appendChild(strong);

      row.append(c1, c2, c3, c4);
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    block.appendChild(wrap);
    panel.appendChild(block);
  }

  // Recent translation sessions
  const sessions = selectedModelFilter
    ? page.recentSessions.filter((s) => s.modelId === selectedModelFilter)
    : page.recentSessions;
  if (sessions.length > 0) {
    const block = document.createElement("div");
    block.className = "detail-block";

    const heading = document.createElement("h3");
    heading.className = "detail-block-title";
    heading.textContent = t("usageRecentSessions");
    block.appendChild(heading);

    const wrap = document.createElement("div");
    wrap.className = "detail-table-wrap";
    const table = document.createElement("table");
    table.className = "detail-table";

    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    const headers: Array<[string, boolean]> = [
      [t("usageColTime"), false],
      [t("usageColModel"), false],
      [t("usageColInputOutput"), true],
      [t("usageMetricTotal"), true]
    ];
    for (const [label, isNum] of headers) {
      const th = document.createElement("th");
      if (isNum) th.className = "num";
      th.textContent = label;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    for (const s of sessions) {
      const row = document.createElement("tr");

      const cTime = document.createElement("td");
      cTime.textContent = formatDateTime(s.lastUsedAt || s.startedAt);

      const cModel = document.createElement("td");
      cModel.textContent = s.modelName || s.modelId;

      const cIo = document.createElement("td");
      cIo.className = "num";
      cIo.textContent = `${formatExactTokens(s.inputTokens)} / ${formatExactTokens(s.outputTokens)}`;
      if (s.cachedInputTokens > 0) {
        const rate = computeCacheHitRate(s.inputTokens, s.cachedInputTokens);
        cIo.title = t("usageCacheHitDetail", [
          formatExactTokens(s.cachedInputTokens),
          formatPercent(rate)
        ]);
      }

      const cTot = document.createElement("td");
      cTot.className = "num";
      const strong = document.createElement("strong");
      strong.textContent = formatExactTokens(s.totalTokens);
      cTot.appendChild(strong);

      row.append(cTime, cModel, cIo, cTot);
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    block.appendChild(wrap);
    panel.appendChild(block);
  }

  detailTd.appendChild(panel);
  detailTr.appendChild(detailTd);
  return detailTr;
}

function renderPagesSection(store: TokenUsageStore): void {
  const allPages = Object.values(store.pages);
  const q = searchQuery.trim().toLowerCase();

  const filtered = allPages.filter((page) => {
    if (selectedModelFilter && !page.byModel[selectedModelFilter]) {
      return false;
    }
    if (q) {
      const modelMatch = Object.values(page.byModel).some(
        (m) => m.modelId.toLowerCase().includes(q) || m.modelName.toLowerCase().includes(q)
      );
      const textMatch =
        page.title.toLowerCase().includes(q) ||
        page.url.toLowerCase().includes(q) ||
        page.hostname.toLowerCase().includes(q);
      if (!textMatch && !modelMatch) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    const ea = getEffectivePageCounters(a, selectedModelFilter);
    const eb = getEffectivePageCounters(b, selectedModelFilter);
    switch (currentSort) {
      case "total":
        return eb.counters.totalTokens - ea.counters.totalTokens || eb.lastUsedAt - ea.lastUsedAt;
      case "cache-rate": {
        const ra = computeCacheHitRate(ea.counters.inputTokens, ea.counters.cachedInputTokens);
        const rb = computeCacheHitRate(eb.counters.inputTokens, eb.counters.cachedInputTokens);
        return rb - ra || eb.counters.cachedInputTokens - ea.counters.cachedInputTokens;
      }
      case "recent":
      default:
        return eb.lastUsedAt - ea.lastUsedAt;
    }
  });

  const hasFilter = Boolean(selectedModelFilter || q);
  btnResetFiltersEl.hidden = !hasFilter;
  pagesCountEl.textContent = hasFilter
    ? `${filtered.length} / ${allPages.length}`
    : allPages.length === 1
      ? t("usagePageCountOne")
      : t("usagePageCountMany", allPages.length);

  pagesTbodyEl.textContent = "";
  if (filtered.length === 0) {
    pagesFilteredEmptyEl.hidden = false;
    pagesTableWrapEl.hidden = true;
    return;
  }

  pagesFilteredEmptyEl.hidden = true;
  pagesTableWrapEl.hidden = false;

  filtered.forEach((page, index) => {
    const eff = getEffectivePageCounters(page, selectedModelFilter);
    const isExpanded = expandedRouteKeys.has(page.routeKey);
    const detailRowId = `page-detail-${index}`;

    const tr = document.createElement("tr");
    tr.className = isExpanded ? "page-summary-row is-expanded" : "page-summary-row";

    const toggleExpand = (restoreFocus: boolean) => {
      if (expandedRouteKeys.has(page.routeKey)) {
        expandedRouteKeys.delete(page.routeKey);
      } else {
        expandedRouteKeys.add(page.routeKey);
      }
      renderPagesSection(currentStore);
      if (restoreFocus) {
        const nextBtn = pagesTbodyEl.querySelector<HTMLButtonElement>(
          `button.page-expand-btn[aria-controls="${detailRowId}"]`
        );
        nextBtn?.focus();
      }
    };

    tr.addEventListener("click", () => toggleExpand(false));

    // Col 1: Page title + hostname (native button for keyboard accessibility)
    const tdPage = document.createElement("td");
    const expandBtn = document.createElement("button");
    expandBtn.type = "button";
    expandBtn.className = "page-expand-btn";
    expandBtn.setAttribute("aria-expanded", isExpanded ? "true" : "false");
    expandBtn.setAttribute("aria-controls", detailRowId);
    expandBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleExpand(ev.detail === 0);
    });

    const pageMeta = document.createElement("span");
    pageMeta.className = "page-meta";

    const titleEl = document.createElement("span");
    titleEl.className = "page-title-text";
    titleEl.textContent = page.title || page.hostname || page.routeKey;
    titleEl.title = page.title || page.url;

    const hostEl = document.createElement("span");
    hostEl.className = "page-host-text";
    hostEl.textContent = page.hostname || page.url;

    pageMeta.append(titleEl, hostEl);
    expandBtn.append(createChevronSvg(), pageMeta);
    tdPage.appendChild(expandBtn);
    tr.appendChild(tdPage);

    // Col 2: Primary model (+N if multiple)
    const tdModel = document.createElement("td");
    const modelsOnPage = Object.values(page.byModel).sort((a, b) => b.totalTokens - a.totalTokens);
    const modelWrap = document.createElement("div");
    modelWrap.className = "page-model-cell";

    const primaryModel = selectedModelFilter
      ? page.byModel[selectedModelFilter] ?? modelsOnPage[0]
      : modelsOnPage[0];
    const primaryName = document.createElement("span");
    primaryName.className = "page-model-name";
    primaryName.textContent = primaryModel ? primaryModel.modelName || primaryModel.modelId : "—";
    if (primaryModel) {
      primaryName.title = primaryModel.modelId;
    }
    modelWrap.appendChild(primaryName);

    if (!selectedModelFilter && modelsOnPage.length > 1) {
      const moreTag = document.createElement("span");
      moreTag.className = "ui-tag";
      moreTag.textContent = `+${modelsOnPage.length - 1}`;
      modelWrap.appendChild(moreTag);
    }
    tdModel.appendChild(modelWrap);
    tr.appendChild(tdModel);

    // Col 3: Total tokens
    const tdTotal = document.createElement("td");
    tdTotal.className = "num";
    const strong = document.createElement("strong");
    strong.textContent = formatExactTokens(eff.counters.totalTokens);
    tdTotal.appendChild(strong);
    tr.appendChild(tdTotal);

    // Col 4: Cache hit rate
    const tdCache = document.createElement("td");
    tdCache.className = "num";
    if (eff.counters.cachedInputTokens > 0) {
      const rate = computeCacheHitRate(eff.counters.inputTokens, eff.counters.cachedInputTokens);
      tdCache.textContent = formatPercent(rate);
      tdCache.title = `${formatExactTokens(eff.counters.cachedInputTokens)} / ${formatExactTokens(eff.counters.inputTokens)}`;
    } else {
      tdCache.textContent = "—";
      tdCache.classList.add("muted-value");
    }
    tr.appendChild(tdCache);

    // Col 5: Relative last used time
    const tdTime = document.createElement("td");
    tdTime.className = "num muted-value";
    tdTime.title = formatDateTime(eff.lastUsedAt);
    tdTime.textContent = formatRelativeTime(eff.lastUsedAt);
    tr.appendChild(tdTime);

    pagesTbodyEl.appendChild(tr);

    if (isExpanded) {
      pagesTbodyEl.appendChild(buildExpandedPageDetailRow(page, detailRowId));
    }
  });
}

function resetFilters(): void {
  searchQuery = "";
  selectedModelFilter = "";
  filterSearchEl.value = "";
  filterModelEl.value = "";
  renderModelsTable(currentStore);
  renderPagesSection(currentStore);
}

function renderAll(store: TokenUsageStore): void {
  currentStore = store;
  usageLoadingEl.hidden = true;
  usageErrorEl.hidden = true;

  const hasData =
    store.totals.requestCount > 0 ||
    Object.keys(store.byModel).length > 0 ||
    Object.keys(store.pages).length > 0;

  usageActionsEl.hidden = !hasData;
  usageEmptyEl.hidden = hasData;
  usageContentEl.hidden = !hasData;

  if (!hasData) {
    expandedRouteKeys.clear();
    return;
  }

  renderOverview(store);
  populateFilterOptions(store);
  renderModelsTable(store);
  renderPagesSection(store);
}

async function loadUsage(): Promise<void> {
  try {
    const store = await callBackground<TokenUsageStore>({ type: "GET_TOKEN_USAGE" });
    renderAll(store);
  } catch (error) {
    usageLoadingEl.hidden = true;
    usageErrorEl.textContent = error instanceof Error ? error.message : String(error);
    usageErrorEl.hidden = false;
  }
}

filterSearchEl.addEventListener("input", () => {
  searchQuery = filterSearchEl.value;
  renderPagesSection(currentStore);
});

filterModelEl.addEventListener("change", () => {
  selectedModelFilter = filterModelEl.value;
  renderModelsTable(currentStore);
  renderPagesSection(currentStore);
});

sortPagesEl.addEventListener("change", () => {
  currentSort = sortPagesEl.value as PageSortKey;
  renderPagesSection(currentStore);
});

btnResetFiltersEl.addEventListener("click", resetFilters);
btnEmptyResetEl.addEventListener("click", resetFilters);

btnExportJsonEl.addEventListener("click", () => {
  const json = JSON.stringify(currentStore, null, 2);
  const blob = new Blob([json], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const d = new Date();
  const datePart = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const a = document.createElement("a");
  a.href = url;
  a.download = `youcanread-token-usage-${datePart}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

btnClearAllEl.addEventListener("click", () => {
  void (async () => {
    const confirmed = await openConfirmDialog(confirmDialogEl, {
      title: t("usageClearAllTitle"),
      description: t("usageClearAllDesc"),
      confirmLabel: t("actionClear"),
      destructive: true
    });
    if (!confirmed) return;
    btnClearAllEl.disabled = true;
    try {
      const empty = await callBackground<TokenUsageStore>({ type: "CLEAR_TOKEN_USAGE" });
      expandedRouteKeys.clear();
      renderAll(empty);
    } catch (error) {
      usageErrorEl.textContent = error instanceof Error ? error.message : String(error);
      usageErrorEl.hidden = false;
    } finally {
      btnClearAllEl.disabled = false;
    }
  })();
});

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName === "local" && changes[TOKEN_USAGE_STORAGE_KEY]) {
    void loadUsage();
  }
});

applyI18nToDocument(document);
void loadUsage();
