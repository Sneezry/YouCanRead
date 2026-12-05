import { getTargetLanguage } from "../shared/languages.js";
import { BackgroundTransportError, sendRuntimeMessage } from "../shared/runtimeMessaging.js";
import {
  clearTokenUsageStore,
  computeCacheHitRate,
  countPagesPerModel,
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

type PageSortKey = "recent" | "total" | "input" | "output" | "cache-rate" | "requests";

const btnExportJsonEl = document.getElementById("btn-export-json") as HTMLButtonElement;
const btnClearAllEl = document.getElementById("btn-clear-all") as HTMLButtonElement;

const kpiTotalTokensEl = document.getElementById("kpi-total-tokens") as HTMLElement;
const kpiTotalSubEl = document.getElementById("kpi-total-sub") as HTMLSpanElement;
const kpiInputTokensEl = document.getElementById("kpi-input-tokens") as HTMLElement;
const kpiUncachedSubEl = document.getElementById("kpi-uncached-sub") as HTMLSpanElement;
const kpiCachedTokensEl = document.getElementById("kpi-cached-tokens") as HTMLElement;
const kpiCacheRateSubEl = document.getElementById("kpi-cache-rate-sub") as HTMLSpanElement;
const kpiOutputTokensEl = document.getElementById("kpi-output-tokens") as HTMLElement;
const kpiReasoningSubEl = document.getElementById("kpi-reasoning-sub") as HTMLSpanElement;
const kpiPagesCountEl = document.getElementById("kpi-pages-count") as HTMLElement;
const kpiScopeSubEl = document.getElementById("kpi-scope-sub") as HTMLSpanElement;

const usageUpdatedAtEl = document.getElementById("usage-updated-at") as HTMLSpanElement;
const modelsEmptyEl = document.getElementById("models-empty") as HTMLDivElement;
const modelsTableWrapEl = document.getElementById("models-table-wrap") as HTMLDivElement;
const modelsTbodyEl = document.getElementById("models-tbody") as HTMLTableSectionElement;

const pagesCountBadgeEl = document.getElementById("pages-count-badge") as HTMLSpanElement;
const filterSearchEl = document.getElementById("filter-search") as HTMLInputElement;
const filterModelEl = document.getElementById("filter-model") as HTMLSelectElement;
const filterHostEl = document.getElementById("filter-host") as HTMLSelectElement;
const sortPagesEl = document.getElementById("sort-pages") as HTMLSelectElement;
const btnResetFiltersEl = document.getElementById("btn-reset-filters") as HTMLButtonElement;
const activeFilterBannerEl = document.getElementById("active-filter-banner") as HTMLDivElement;
const pagesEmptyEl = document.getElementById("pages-empty") as HTMLDivElement;
const pagesTableWrapEl = document.getElementById("pages-table-wrap") as HTMLDivElement;
const pagesTbodyEl = document.getElementById("pages-tbody") as HTMLTableSectionElement;

let currentStore: TokenUsageStore = createEmptyTokenUsageStore();
let selectedModelFilter = new URLSearchParams(location.search).get("model") ?? "";
let selectedHostFilter = "";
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
  const pages = Object.values(store.pages);
  const models = Object.values(store.byModel);
  const hosts = new Set(pages.map((p) => p.hostname).filter(Boolean));
  const hasData = totals.requestCount > 0 || models.length > 0 || pages.length > 0;

  btnExportJsonEl.disabled = !hasData;
  btnClearAllEl.disabled = !hasData;

  kpiTotalTokensEl.textContent = formatCompactTokens(totals.totalTokens);
  kpiTotalTokensEl.title = `${formatExactTokens(totals.totalTokens)} tokens`;
  kpiTotalSubEl.textContent = `${formatExactTokens(totals.requestCount)} 次 API 请求`;

  const uncachedInput = Math.max(0, totals.inputTokens - totals.cachedInputTokens);
  kpiInputTokensEl.textContent = formatCompactTokens(totals.inputTokens);
  kpiInputTokensEl.title = `${formatExactTokens(totals.inputTokens)} input tokens`;
  kpiUncachedSubEl.textContent = `未命中缓存 ${formatExactTokens(uncachedInput)}`;

  const cacheRate = computeCacheHitRate(totals.inputTokens, totals.cachedInputTokens);
  kpiCachedTokensEl.textContent = formatCompactTokens(totals.cachedInputTokens);
  kpiCachedTokensEl.title = `${formatExactTokens(totals.cachedInputTokens)} cached input tokens`;
  kpiCacheRateSubEl.textContent =
    totals.cacheCreationTokens > 0
      ? `命中率 ${formatPercent(cacheRate)} · 写入 ${formatCompactTokens(totals.cacheCreationTokens)}`
      : `命中率 ${formatPercent(cacheRate)}`;

  kpiOutputTokensEl.textContent = formatCompactTokens(totals.outputTokens);
  kpiOutputTokensEl.title = `${formatExactTokens(totals.outputTokens)} output tokens`;
  kpiReasoningSubEl.textContent =
    totals.reasoningTokens > 0
      ? `含思考 ${formatExactTokens(totals.reasoningTokens)}`
      : "正文与摘要输出";

  kpiPagesCountEl.textContent = formatExactTokens(pages.length);
  kpiScopeSubEl.textContent = `${hosts.size} 个站点 · ${models.length} 个模型`;

  usageUpdatedAtEl.textContent =
    hasData && store.updatedAt > 0
      ? `最近更新：${formatDateTime(store.updatedAt)}`
      : "尚未产生统计记录";
}

function renderModelsTable(store: TokenUsageStore): void {
  const models = Object.values(store.byModel).sort(
    (a, b) => b.totalTokens - a.totalTokens || b.requestCount - a.requestCount
  );
  const pageCountByModel = countPagesPerModel(store);
  const grandTotal = Math.max(1, store.totals.totalTokens);

  const hasModels = models.length > 0;
  modelsEmptyEl.hidden = hasModels;
  modelsTableWrapEl.hidden = !hasModels;
  modelsTbodyEl.textContent = "";
  if (!hasModels) return;

  for (const m of models) {
    const tr = document.createElement("tr");
    tr.tabIndex = 0;
    if (selectedModelFilter === m.modelId) {
      tr.classList.add("selected");
    }
    const toggleModelFilter = () => {
      selectedModelFilter = selectedModelFilter === m.modelId ? "" : m.modelId;
      filterModelEl.value = selectedModelFilter;
      renderModelsTable(currentStore);
      renderPagesSection(currentStore);
    };
    tr.addEventListener("click", toggleModelFilter);
    tr.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        toggleModelFilter();
      }
    });

    // Col 1: Model
    const tdModel = document.createElement("td");
    const cell = document.createElement("div");
    cell.className = "model-cell";

    const top = document.createElement("div");
    top.className = "model-top";
    const nameSpan = document.createElement("span");
    nameSpan.className = "model-name";
    nameSpan.textContent = m.modelName || m.modelId;
    top.appendChild(nameSpan);

    if (m.modelName && m.modelName !== m.modelId) {
      const code = document.createElement("span");
      code.className = "code-tag";
      code.textContent = m.modelId;
      top.appendChild(code);
    }

    const badge = document.createElement("span");
    badge.className = "provider-badge";
    badge.textContent = m.vendor || (m.provider === "copilot" ? "Copilot" : "GitHub Models");
    top.appendChild(badge);
    cell.appendChild(top);

    const sharePct = Math.min(100, Math.max(0, (m.totalTokens / grandTotal) * 100));
    const shareBar = document.createElement("div");
    shareBar.className = "share-bar";
    shareBar.title = `占总消耗 ${formatPercent(sharePct)}`;
    const shareFill = document.createElement("div");
    shareFill.className = "share-bar-fill";
    shareFill.style.width = `${Math.max(m.totalTokens > 0 ? 2 : 0, sharePct)}%`;
    shareBar.appendChild(shareFill);
    cell.appendChild(shareBar);
    tdModel.appendChild(cell);
    tr.appendChild(tdModel);

    // Col 2: Page count
    const tdPages = document.createElement("td");
    tdPages.className = "num";
    tdPages.textContent = formatExactTokens(pageCountByModel.get(m.modelId) ?? 0);
    tr.appendChild(tdPages);

    // Col 3: Requests (context / translation)
    const tdReqs = document.createElement("td");
    tdReqs.className = "num";
    tdReqs.append(document.createTextNode(formatExactTokens(m.requestCount)));
    const reqSub = document.createElement("span");
    reqSub.className = "cell-sub";
    reqSub.textContent = `上下文 ${m.contextRequests} / 翻译 ${m.translationRequests}`;
    tdReqs.appendChild(reqSub);
    tr.appendChild(tdReqs);

    // Col 4: Input
    const tdInput = document.createElement("td");
    tdInput.className = "num";
    tdInput.append(document.createTextNode(formatExactTokens(m.inputTokens)));
    const uncached = Math.max(0, m.inputTokens - m.cachedInputTokens);
    const inputSub = document.createElement("span");
    inputSub.className = "cell-sub";
    inputSub.textContent = `未缓存 ${formatExactTokens(uncached)}`;
    tdInput.appendChild(inputSub);
    tr.appendChild(tdInput);

    // Col 5: Cached input + hit rate
    const tdCached = document.createElement("td");
    tdCached.className = "num";
    const rate = computeCacheHitRate(m.inputTokens, m.cachedInputTokens);
    const cachedSpan = document.createElement("span");
    cachedSpan.className = m.cachedInputTokens > 0 ? "cache-text" : "";
    cachedSpan.textContent = formatExactTokens(m.cachedInputTokens);
    tdCached.appendChild(cachedSpan);
    if (m.cachedInputTokens > 0) {
      const pill = document.createElement("span");
      pill.className = "cache-pill";
      pill.textContent = formatPercent(rate);
      tdCached.appendChild(pill);
    }
    if (m.cacheCreationTokens > 0) {
      const writeSub = document.createElement("span");
      writeSub.className = "cell-sub";
      writeSub.textContent = `写入 ${formatExactTokens(m.cacheCreationTokens)}`;
      tdCached.appendChild(writeSub);
    }
    tr.appendChild(tdCached);

    // Col 6: Output (+ reasoning)
    const tdOutput = document.createElement("td");
    tdOutput.className = "num";
    tdOutput.append(document.createTextNode(formatExactTokens(m.outputTokens)));
    if (m.reasoningTokens > 0) {
      const reasonSub = document.createElement("span");
      reasonSub.className = "cell-sub";
      reasonSub.textContent = `含思考 ${formatExactTokens(m.reasoningTokens)}`;
      tdOutput.appendChild(reasonSub);
    }
    tr.appendChild(tdOutput);

    // Col 7: Total + share
    const tdTotal = document.createElement("td");
    tdTotal.className = "num";
    const strong = document.createElement("strong");
    strong.textContent = formatExactTokens(m.totalTokens);
    tdTotal.appendChild(strong);
    const pctSub = document.createElement("span");
    pctSub.className = "cell-sub";
    pctSub.textContent = formatPercent(sharePct);
    tdTotal.appendChild(pctSub);
    tr.appendChild(tdTotal);

    // Col 8: Last used
    const tdTime = document.createElement("td");
    tdTime.className = "num";
    tdTime.title = formatDateTime(m.lastUsedAt);
    tdTime.textContent = formatRelativeTime(m.lastUsedAt);
    tr.appendChild(tdTime);

    modelsTbodyEl.appendChild(tr);
  }
}

function populateFilterOptions(store: TokenUsageStore): void {
  const models = Object.values(store.byModel).sort((a, b) => b.totalTokens - a.totalTokens);
  filterModelEl.textContent = "";
  const allModelOpt = document.createElement("option");
  allModelOpt.value = "";
  allModelOpt.textContent = "全部模型";
  filterModelEl.appendChild(allModelOpt);
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m.modelId;
    opt.textContent =
      m.modelName && m.modelName !== m.modelId ? `${m.modelName} (${m.modelId})` : m.modelId;
    filterModelEl.appendChild(opt);
  }
  if (selectedModelFilter && !store.byModel[selectedModelFilter]) {
    selectedModelFilter = "";
  }
  filterModelEl.value = selectedModelFilter;

  // Group hostnames by total tokens desc
  const hostTotals = new Map<string, { tokens: number; count: number }>();
  for (const page of Object.values(store.pages)) {
    const host = page.hostname || "unknown";
    const prev = hostTotals.get(host) ?? { tokens: 0, count: 0 };
    prev.tokens += page.totals.totalTokens;
    prev.count += 1;
    hostTotals.set(host, prev);
  }
  const sortedHosts = Array.from(hostTotals.entries()).sort((a, b) => b[1].tokens - a[1].tokens);

  filterHostEl.textContent = "";
  const allHostOpt = document.createElement("option");
  allHostOpt.value = "";
  allHostOpt.textContent = "全部站点";
  filterHostEl.appendChild(allHostOpt);
  for (const [host, meta] of sortedHosts) {
    const opt = document.createElement("option");
    opt.value = host;
    opt.textContent = `${host} (${meta.count})`;
    filterHostEl.appendChild(opt);
  }
  if (selectedHostFilter && !hostTotals.has(selectedHostFilter)) {
    selectedHostFilter = "";
  }
  filterHostEl.value = selectedHostFilter;
}

function createStackedBar(counters: TokenCounterSet): HTMLDivElement {
  const bar = document.createElement("div");
  bar.className = "stacked-bar";
  const total = Math.max(1, counters.totalTokens);
  const cachedPct = (counters.cachedInputTokens / total) * 100;
  const uncachedInputPct =
    (Math.max(0, counters.inputTokens - counters.cachedInputTokens) / total) * 100;
  const outputPct = (counters.outputTokens / total) * 100;

  bar.title = `缓存命中 ${formatPercent(cachedPct)} · 未缓存输入 ${formatPercent(uncachedInputPct)} · 输出 ${formatPercent(outputPct)}`;

  if (cachedPct > 0) {
    const seg = document.createElement("div");
    seg.className = "seg-cached";
    seg.style.width = `${cachedPct}%`;
    bar.appendChild(seg);
  }
  if (uncachedInputPct > 0) {
    const seg = document.createElement("div");
    seg.className = "seg-input";
    seg.style.width = `${uncachedInputPct}%`;
    bar.appendChild(seg);
  }
  if (outputPct > 0) {
    const seg = document.createElement("div");
    seg.className = "seg-output";
    seg.style.width = `${outputPct}%`;
    bar.appendChild(seg);
  }
  return bar;
}

function buildExpandedPageDetailRow(page: PageTokenUsageRecord): HTMLTableRowElement {
  const detailTr = document.createElement("tr");
  detailTr.className = "page-detail-row";
  const detailTd = document.createElement("td");
  detailTd.colSpan = 7;

  const panel = document.createElement("div");
  panel.className = "detail-panel";

  // Top metadata line
  const metaBar = document.createElement("div");
  metaBar.className = "detail-meta-bar";

  if (isSafeHttpUrl(page.url)) {
    const link = document.createElement("a");
    link.className = "detail-url-full";
    link.href = page.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = page.url;
    metaBar.appendChild(link);
  } else {
    const span = document.createElement("span");
    span.textContent = page.url;
    metaBar.appendChild(span);
  }

  const timeMeta = document.createElement("span");
  const langLabel = page.targetLanguage ? getTargetLanguage(page.targetLanguage).menuLabel : "";
  timeMeta.textContent = [
    langLabel ? `目标语言：${langLabel}` : "",
    `首次：${formatDateTime(page.firstUsedAt)}`,
    `最近：${formatDateTime(page.lastUsedAt)}`
  ]
    .filter(Boolean)
    .join(" · ");
  metaBar.appendChild(timeMeta);
  panel.appendChild(metaBar);

  // Two-column detail grid: Stage breakdown + Model breakdown on this page
  const grid = document.createElement("div");
  grid.className = "detail-grid";

  // Box 1: Stage breakdown
  const stageBox = document.createElement("div");
  stageBox.className = "detail-box";
  const stageTitle = document.createElement("h3");
  stageTitle.className = "detail-box-title";
  stageTitle.textContent = "阶段消耗拆分（整页汇总）";
  stageBox.appendChild(stageTitle);

  const ctx = page.stages.context;
  const trn = page.stages.translation;
  const stageSum = Math.max(1, ctx.totalTokens + trn.totalTokens);
  const ctxPct = (ctx.totalTokens / stageSum) * 100;
  const trnPct = (trn.totalTokens / stageSum) * 100;

  const stageBar = document.createElement("div");
  stageBar.className = "stage-bar";
  if (ctxPct > 0) {
    const s1 = document.createElement("div");
    s1.className = "stage-bar-context";
    s1.style.width = `${ctxPct}%`;
    stageBar.appendChild(s1);
  }
  if (trnPct > 0) {
    const s2 = document.createElement("div");
    s2.className = "stage-bar-translation";
    s2.style.width = `${trnPct}%`;
    stageBar.appendChild(s2);
  }
  stageBox.appendChild(stageBar);

  const stageLegend = document.createElement("div");
  stageLegend.className = "stage-legend";
  const l1 = document.createElement("span");
  l1.className = "legend-item";
  const d1 = document.createElement("i");
  d1.className = "dot dot-context";
  l1.append(d1, document.createTextNode(`上下文分析 ${formatPercent(ctxPct)}`));
  const l2 = document.createElement("span");
  l2.className = "legend-item";
  const d2 = document.createElement("i");
  d2.className = "dot dot-translation";
  l2.append(d2, document.createTextNode(`正文翻译 ${formatPercent(trnPct)}`));
  stageLegend.append(l1, l2);
  stageBox.appendChild(stageLegend);

  const stageTable = document.createElement("table");
  stageTable.className = "mini-table";
  const stageThead = document.createElement("thead");
  stageThead.innerHTML =
    '<tr><th>阶段</th><th class="num">请求</th><th class="num">输入 (缓存)</th><th class="num">输出</th><th class="num">总计</th></tr>';
  stageTable.appendChild(stageThead);

  const stageTbody = document.createElement("tbody");
  const stageRows: Array<{ label: string; data: TokenCounterSet }> = [
    { label: "上下文分析与检索", data: ctx },
    { label: "正文批次翻译", data: trn }
  ];
  for (const sr of stageRows) {
    const row = document.createElement("tr");
    const c1 = document.createElement("td");
    c1.textContent = sr.label;
    const c2 = document.createElement("td");
    c2.className = "num";
    c2.textContent = formatExactTokens(sr.data.requestCount);
    const c3 = document.createElement("td");
    c3.className = "num";
    const rRate = computeCacheHitRate(sr.data.inputTokens, sr.data.cachedInputTokens);
    c3.textContent =
      sr.data.cachedInputTokens > 0
        ? `${formatExactTokens(sr.data.inputTokens)} (${formatPercent(rRate)})`
        : formatExactTokens(sr.data.inputTokens);
    const c4 = document.createElement("td");
    c4.className = "num";
    c4.textContent = formatExactTokens(sr.data.outputTokens);
    const c5 = document.createElement("td");
    c5.className = "num";
    const b = document.createElement("strong");
    b.textContent = formatExactTokens(sr.data.totalTokens);
    c5.appendChild(b);
    row.append(c1, c2, c3, c4, c5);
    stageTbody.appendChild(row);
  }
  stageTable.appendChild(stageTbody);
  stageBox.appendChild(stageTable);
  grid.appendChild(stageBox);

  // Box 2: Per-model breakdown on this page
  const modelBox = document.createElement("div");
  modelBox.className = "detail-box";
  const modelTitle = document.createElement("h3");
  modelTitle.className = "detail-box-title";
  modelTitle.textContent = "该网页按模型消耗明细";
  modelBox.appendChild(modelTitle);

  const pageModels: ModelTokenUsage[] = Object.values(page.byModel).sort(
    (a, b) => b.totalTokens - a.totalTokens
  );
  const modelTable = document.createElement("table");
  modelTable.className = "mini-table";
  const modelThead = document.createElement("thead");
  modelThead.innerHTML =
    '<tr><th>模型</th><th class="num">请求</th><th class="num">输入 (缓存)</th><th class="num">输出</th><th class="num">总计</th></tr>';
  modelTable.appendChild(modelThead);

  const modelTbody = document.createElement("tbody");
  for (const pm of pageModels) {
    const row = document.createElement("tr");
    const c1 = document.createElement("td");
    c1.textContent = pm.modelName || pm.modelId;
    c1.title = pm.modelId;

    const c2 = document.createElement("td");
    c2.className = "num";
    c2.title = `上下文 ${pm.contextRequests} / 翻译 ${pm.translationRequests}`;
    c2.textContent = formatExactTokens(pm.requestCount);

    const c3 = document.createElement("td");
    c3.className = "num";
    const mRate = computeCacheHitRate(pm.inputTokens, pm.cachedInputTokens);
    c3.textContent =
      pm.cachedInputTokens > 0
        ? `${formatExactTokens(pm.inputTokens)} (${formatPercent(mRate)})`
        : formatExactTokens(pm.inputTokens);

    const c4 = document.createElement("td");
    c4.className = "num";
    c4.textContent = formatExactTokens(pm.outputTokens);

    const c5 = document.createElement("td");
    c5.className = "num";
    const b = document.createElement("strong");
    b.textContent = formatExactTokens(pm.totalTokens);
    c5.appendChild(b);

    row.append(c1, c2, c3, c4, c5);
    modelTbody.appendChild(row);
  }
  modelTable.appendChild(modelTbody);
  modelBox.appendChild(modelTable);
  grid.appendChild(modelBox);
  panel.appendChild(grid);

  // Box 3: Recent sessions on this page (if any)
  const sessions = selectedModelFilter
    ? page.recentSessions.filter((s) => s.modelId === selectedModelFilter)
    : page.recentSessions;
  if (sessions.length > 0) {
    const sessBox = document.createElement("div");
    sessBox.className = "detail-box";
    const sessTitle = document.createElement("h3");
    sessTitle.className = "detail-box-title";
    sessTitle.textContent = `最近翻译会话（最近 ${sessions.length} 次）`;
    sessBox.appendChild(sessTitle);

    const sessTable = document.createElement("table");
    sessTable.className = "mini-table";
    const sessThead = document.createElement("thead");
    sessThead.innerHTML =
      '<tr><th>时间</th><th>模型</th><th>语言</th><th class="num">请求 (上/译)</th><th class="num">输入 (缓存命中)</th><th class="num">输出</th><th class="num">总计</th></tr>';
    sessTable.appendChild(sessThead);

    const sessTbody = document.createElement("tbody");
    for (const s of sessions) {
      const row = document.createElement("tr");
      const cTime = document.createElement("td");
      cTime.textContent = formatDateTime(s.lastUsedAt || s.startedAt);

      const cModel = document.createElement("td");
      cModel.textContent = s.modelName || s.modelId;

      const cLang = document.createElement("td");
      cLang.textContent = s.targetLanguage ? getTargetLanguage(s.targetLanguage).menuLabel : "—";

      const cReq = document.createElement("td");
      cReq.className = "num";
      cReq.textContent = `${s.requestCount} (${s.contextRequests}/${s.translationRequests})`;

      const cIn = document.createElement("td");
      cIn.className = "num";
      const sRate = computeCacheHitRate(s.inputTokens, s.cachedInputTokens);
      cIn.textContent =
        s.cachedInputTokens > 0
          ? `${formatExactTokens(s.inputTokens)} (${formatExactTokens(s.cachedInputTokens)} · ${formatPercent(sRate)})`
          : formatExactTokens(s.inputTokens);

      const cOut = document.createElement("td");
      cOut.className = "num";
      cOut.textContent =
        s.reasoningTokens > 0
          ? `${formatExactTokens(s.outputTokens)} (思考 ${formatCompactTokens(s.reasoningTokens)})`
          : formatExactTokens(s.outputTokens);

      const cTot = document.createElement("td");
      cTot.className = "num";
      const b = document.createElement("strong");
      b.textContent = formatExactTokens(s.totalTokens);
      cTot.appendChild(b);

      row.append(cTime, cModel, cLang, cReq, cIn, cOut, cTot);
      sessTbody.appendChild(row);
    }
    sessTable.appendChild(sessTbody);
    sessBox.appendChild(sessTable);
    panel.appendChild(sessBox);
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
    if (selectedHostFilter && page.hostname !== selectedHostFilter) {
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
      case "input":
        return eb.counters.inputTokens - ea.counters.inputTokens || eb.lastUsedAt - ea.lastUsedAt;
      case "output":
        return eb.counters.outputTokens - ea.counters.outputTokens || eb.lastUsedAt - ea.lastUsedAt;
      case "cache-rate": {
        const ra = computeCacheHitRate(ea.counters.inputTokens, ea.counters.cachedInputTokens);
        const rb = computeCacheHitRate(eb.counters.inputTokens, eb.counters.cachedInputTokens);
        return rb - ra || eb.counters.cachedInputTokens - ea.counters.cachedInputTokens;
      }
      case "requests":
        return eb.counters.requestCount - ea.counters.requestCount || eb.lastUsedAt - ea.lastUsedAt;
      case "recent":
      default:
        return eb.lastUsedAt - ea.lastUsedAt;
    }
  });

  const hasFilter = Boolean(selectedModelFilter || selectedHostFilter || q);
  btnResetFiltersEl.hidden = !hasFilter;
  pagesCountBadgeEl.textContent = hasFilter
    ? `显示 ${filtered.length} / ${allPages.length} 个网页`
    : `${allPages.length} 个网页`;

  const selectedModel = selectedModelFilter ? store.byModel[selectedModelFilter] : undefined;
  if (selectedModel) {
    activeFilterBannerEl.hidden = false;
    activeFilterBannerEl.textContent = "";
    const msg = document.createElement("span");
    msg.textContent = `当前仅统计模型「${selectedModel.modelName || selectedModel.modelId}」在各网页的 Token 消耗`;
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "btn btn-secondary btn-sm";
    clearBtn.textContent = "查看全部模型";
    clearBtn.addEventListener("click", () => {
      selectedModelFilter = "";
      filterModelEl.value = "";
      renderModelsTable(currentStore);
      renderPagesSection(currentStore);
    });
    activeFilterBannerEl.append(msg, clearBtn);
  } else {
    activeFilterBannerEl.hidden = true;
  }

  pagesTbodyEl.textContent = "";
  if (filtered.length === 0) {
    pagesEmptyEl.hidden = false;
    pagesEmptyEl.textContent =
      allPages.length === 0
        ? "暂无网页 Token 消耗记录。右键翻译任意网页后，将在此展示每个网页的详细消耗。"
        : "没有匹配当前筛选条件的网页记录。";
    pagesTableWrapEl.hidden = true;
    return;
  }

  pagesEmptyEl.hidden = true;
  pagesTableWrapEl.hidden = false;

  for (const page of filtered) {
    const eff = getEffectivePageCounters(page, selectedModelFilter);
    const isExpanded = expandedRouteKeys.has(page.routeKey);

    const tr = document.createElement("tr");
    tr.className = isExpanded ? "page-summary-row expanded" : "page-summary-row";

    const toggleExpand = () => {
      if (expandedRouteKeys.has(page.routeKey)) {
        expandedRouteKeys.delete(page.routeKey);
      } else {
        expandedRouteKeys.add(page.routeKey);
      }
      renderPagesSection(currentStore);
    };
    tr.addEventListener("click", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest("a")) return;
      toggleExpand();
    });

    // Col 1: Webpage title + link
    const tdPage = document.createElement("td");
    const pageCell = document.createElement("div");
    pageCell.className = "page-cell";

    const expandBtn = document.createElement("button");
    expandBtn.type = "button";
    expandBtn.className = "expand-btn";
    expandBtn.setAttribute("aria-expanded", isExpanded ? "true" : "false");
    expandBtn.title = isExpanded ? "收起明细" : "展开查看阶段、模型与会话明细";
    expandBtn.textContent = isExpanded ? "▾" : "▸";
    expandBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleExpand();
    });

    const pageInfo = document.createElement("div");
    pageInfo.className = "page-info";

    const titleEl = document.createElement("div");
    titleEl.className = "page-title";
    titleEl.textContent = page.title || page.hostname || page.routeKey;
    titleEl.title = page.title || page.url;
    pageInfo.appendChild(titleEl);

    const urlLine = document.createElement("div");
    urlLine.className = "page-url-line";
    if (isSafeHttpUrl(page.url)) {
      const a = document.createElement("a");
      a.className = "page-link";
      a.href = page.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.title = page.url;
      a.textContent = page.url.replace(/^https?:\/\//i, "");
      urlLine.appendChild(a);
    } else {
      const span = document.createElement("span");
      span.className = "page-link";
      span.textContent = page.url;
      urlLine.appendChild(span);
    }
    if (page.targetLanguage) {
      const langPill = document.createElement("span");
      langPill.className = "lang-pill";
      langPill.textContent = getTargetLanguage(page.targetLanguage).menuLabel;
      urlLine.appendChild(langPill);
    }
    pageInfo.appendChild(urlLine);

    pageCell.append(expandBtn, pageInfo);
    tdPage.appendChild(pageCell);
    tr.appendChild(tdPage);

    // Col 2: Models used on this page
    const tdModels = document.createElement("td");
    const pills = document.createElement("div");
    pills.className = "model-pills";
    const modelsOnPage = Object.values(page.byModel).sort(
      (a, b) => b.totalTokens - a.totalTokens
    );
    for (const m of modelsOnPage) {
      const pill = document.createElement("span");
      pill.className = "model-pill";
      pill.textContent = m.modelName || m.modelId;
      pill.title = `${m.modelId}: ${formatExactTokens(m.totalTokens)} tokens`;
      pills.appendChild(pill);
    }
    tdModels.appendChild(pills);
    tr.appendChild(tdModels);

    // Col 3: Input / Cached
    const tdInput = document.createElement("td");
    tdInput.className = "num";
    tdInput.append(document.createTextNode(formatExactTokens(eff.counters.inputTokens)));
    const rate = computeCacheHitRate(eff.counters.inputTokens, eff.counters.cachedInputTokens);
    const inSub = document.createElement("span");
    inSub.className = eff.counters.cachedInputTokens > 0 ? "cell-sub cache-text" : "cell-sub";
    inSub.textContent =
      eff.counters.cachedInputTokens > 0
        ? `缓存 ${formatCompactTokens(eff.counters.cachedInputTokens)} (${formatPercent(rate)})`
        : "缓存 0";
    tdInput.appendChild(inSub);
    tr.appendChild(tdInput);

    // Col 4: Output
    const tdOutput = document.createElement("td");
    tdOutput.className = "num";
    tdOutput.append(document.createTextNode(formatExactTokens(eff.counters.outputTokens)));
    if (eff.counters.reasoningTokens > 0) {
      const rSub = document.createElement("span");
      rSub.className = "cell-sub";
      rSub.textContent = `思考 ${formatCompactTokens(eff.counters.reasoningTokens)}`;
      tdOutput.appendChild(rSub);
    }
    tr.appendChild(tdOutput);

    // Col 5: Total + stacked bar
    const tdTotal = document.createElement("td");
    tdTotal.className = "num";
    const strong = document.createElement("strong");
    strong.textContent = formatExactTokens(eff.counters.totalTokens);
    tdTotal.appendChild(strong);
    tdTotal.appendChild(createStackedBar(eff.counters));
    tr.appendChild(tdTotal);

    // Col 6: Requests
    const tdReqs = document.createElement("td");
    tdReqs.className = "num";
    tdReqs.append(document.createTextNode(formatExactTokens(eff.counters.requestCount)));
    const reqSub = document.createElement("span");
    reqSub.className = "cell-sub";
    reqSub.textContent = `上 ${eff.contextRequests} / 译 ${eff.translationRequests}`;
    tdReqs.appendChild(reqSub);
    tr.appendChild(tdReqs);

    // Col 7: Last translated
    const tdTime = document.createElement("td");
    tdTime.className = "num";
    tdTime.title = formatDateTime(eff.lastUsedAt);
    tdTime.textContent = formatRelativeTime(eff.lastUsedAt);
    tr.appendChild(tdTime);

    pagesTbodyEl.appendChild(tr);

    if (isExpanded) {
      pagesTbodyEl.appendChild(buildExpandedPageDetailRow(page));
    }
  }
}

function renderAll(store: TokenUsageStore): void {
  currentStore = store;
  renderOverview(store);
  populateFilterOptions(store);
  renderModelsTable(store);
  renderPagesSection(store);
}

async function loadUsage(): Promise<void> {
  const store = await callBackground<TokenUsageStore>({ type: "GET_TOKEN_USAGE" });
  renderAll(store);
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

filterHostEl.addEventListener("change", () => {
  selectedHostFilter = filterHostEl.value;
  renderPagesSection(currentStore);
});

sortPagesEl.addEventListener("change", () => {
  currentSort = sortPagesEl.value as PageSortKey;
  renderPagesSection(currentStore);
});

btnResetFiltersEl.addEventListener("click", () => {
  searchQuery = "";
  selectedModelFilter = "";
  selectedHostFilter = "";
  filterSearchEl.value = "";
  filterModelEl.value = "";
  filterHostEl.value = "";
  renderModelsTable(currentStore);
  renderPagesSection(currentStore);
});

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
    const confirmed = window.confirm(
      "确定要清空所有模型与网页的 Token 消耗统计吗？此操作不可撤销。"
    );
    if (!confirmed) return;
    btnClearAllEl.disabled = true;
    try {
      const empty = await callBackground<TokenUsageStore>({ type: "CLEAR_TOKEN_USAGE" });
      expandedRouteKeys.clear();
      renderAll(empty);
    } finally {
      btnClearAllEl.disabled = Object.keys(currentStore.byModel).length === 0;
    }
  })();
});

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName === "local" && changes[TOKEN_USAGE_STORAGE_KEY]) {
    void loadUsage();
  }
});

void loadUsage();
