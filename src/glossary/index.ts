import { openConfirmDialog } from "../shared/confirmDialog.js";
import { getGlossaryStore, humanizeContextSlug } from "../shared/glossaryStore.js";
import { applyI18nToDocument, t } from "../shared/i18n.js";
import {
  getTargetLanguageLabel,
  resolveDefaultTargetLanguage,
  TARGET_LANGUAGES
} from "../shared/languages.js";
import { getPersistentCache } from "../shared/persistentCache.js";
import { BackgroundTransportError, sendRuntimeMessage } from "../shared/runtimeMessaging.js";
import { getSettings } from "../shared/storage.js";
import { formatRelativeTime } from "../shared/tokenStats.js";
import type {
  BackgroundRequest,
  GlossaryContext,
  GlossaryContextSummary,
  GlossaryOriginLayer,
  GlossaryOverview,
  GlossarySortBy,
  GlossaryTermsPage,
  StoredGlossaryEntry
} from "../shared/types.js";
import {
  computePageRange,
  CONTEXT_PICKER_STEP,
  createDefaultGlossaryQueryState,
  DEFAULT_CONTEXT_PICKER_LIMIT,
  filterGlossaryContexts,
  GLOSSARY_PAGE_SIZE_OPTIONS,
  hasActiveToolbarFilters,
  parseInitialGlossaryParams,
  sliceContextList,
  sortGlossaryContexts,
  toggleColumnSort,
  type GlossaryOriginFilter,
  type GlossaryQueryState
} from "./glossaryView.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const SEARCH_DEBOUNCE_MS = 180;
const STATUS_AUTO_CLEAR_MS = 4500;

// ---- DOM References ----
const contextDatalistEl = document.getElementById("context-datalist") as HTMLDataListElement;
const staticTitleEl = document.getElementById("glossary-static-title") as HTMLHeadingElement;
const contextPickerEl = document.getElementById("context-picker") as HTMLDivElement;
const btnContextPickerEl = document.getElementById("btn-context-picker") as HTMLButtonElement;
const pickerTitleEl = document.getElementById("picker-title") as HTMLSpanElement;
const pickerCountEl = document.getElementById("picker-count") as HTMLSpanElement;
const paneAliasesEl = document.getElementById("pane-aliases") as HTMLParagraphElement;
const contextPopoverEl = document.getElementById("context-popover") as HTMLDivElement;
const pickerSearchInput = document.getElementById("context-picker-search") as HTMLInputElement;
const pickerScrollEl = document.getElementById("context-popover-scroll") as HTMLDivElement;
const btnContextAllEl = document.getElementById("btn-context-all") as HTMLButtonElement;
const ctxAllCountEl = document.getElementById("ctx-all-count") as HTMLSpanElement;
const popoverDividerEl = document.getElementById("context-popover-divider") as HTMLDivElement;
const ctxTotalCountEl = document.getElementById("ctx-total-count") as HTMLSpanElement;
const contextListEl = document.getElementById("context-list") as HTMLDivElement;
const contextListEmptyEl = document.getElementById("context-list-empty") as HTMLParagraphElement;
const btnPickerMoreEl = document.getElementById("btn-picker-more") as HTMLButtonElement;
const pickerSummaryEl = document.getElementById("picker-summary") as HTMLSpanElement;

const headerActionsEl = document.getElementById("glossary-header-actions") as HTMLDivElement;
const contextActionsEl = document.getElementById("context-actions") as HTMLDivElement;
const btnContextRenameEl = document.getElementById("btn-context-rename") as HTMLButtonElement;
const btnContextMergeEl = document.getElementById("btn-context-merge") as HTMLButtonElement;
const btnContextDeleteEl = document.getElementById("btn-context-delete") as HTMLButtonElement;
const btnAddTermEl = document.getElementById("btn-add-term") as HTMLButtonElement;

const errorEl = document.getElementById("glossary-error") as HTMLParagraphElement;
const statusEl = document.getElementById("glossary-status") as HTMLParagraphElement;
const loadingEl = document.getElementById("glossary-loading") as HTMLDivElement;
const emptyEl = document.getElementById("glossary-empty") as HTMLElement;
const btnEmptyAddEl = document.getElementById("btn-empty-add") as HTMLButtonElement;
const contentEl = document.getElementById("glossary-content") as HTMLDivElement;
const glossaryCardEl = document.getElementById("glossary-card") as HTMLElement;

// Query Toolbar
const filterSearchInput = document.getElementById("filter-search") as HTMLInputElement;
const originSegmentEl = document.getElementById("origin-segment") as HTMLDivElement;
const originSegPackBtn = document.getElementById("origin-seg-pack") as HTMLButtonElement;
const filterLanguageSelect = document.getElementById("filter-language") as HTMLSelectElement;
const btnResetFiltersEl = document.getElementById("btn-reset-filters") as HTMLButtonElement;

// Bulk Bar
const bulkBarEl = document.getElementById("bulk-bar") as HTMLDivElement;
const bulkCountEl = document.getElementById("bulk-count") as HTMLSpanElement;
const btnBulkMoveEl = document.getElementById("btn-bulk-move") as HTMLButtonElement;
const btnBulkDeleteEl = document.getElementById("btn-bulk-delete") as HTMLButtonElement;
const btnBulkClearEl = document.getElementById("btn-bulk-clear") as HTMLButtonElement;

// Grid
const filteredEmptyEl = document.getElementById("terms-filtered-empty") as HTMLDivElement;
const btnEmptyResetEl = document.getElementById("btn-empty-reset") as HTMLButtonElement;
const contextEmptyEl = document.getElementById("terms-context-empty") as HTMLDivElement;
const btnContextEmptyAddEl = document.getElementById("btn-context-empty-add") as HTMLButtonElement;
const termsTableEl = document.getElementById("terms-table") as HTMLTableElement;
const selectAllVisibleEl = document.getElementById("select-all-visible") as HTMLInputElement;
const termsTbodyEl = document.getElementById("terms-tbody") as HTMLTableSectionElement;

// Pagination Bar
const paginationRangeEl = document.getElementById("pagination-range") as HTMLSpanElement;
const pageSizeSelectEl = document.getElementById("page-size-select") as HTMLSelectElement;
const btnPageFirstEl = document.getElementById("btn-page-first") as HTMLButtonElement;
const btnPagePrevEl = document.getElementById("btn-page-prev") as HTMLButtonElement;
const pageJumpInputEl = document.getElementById("page-jump-input") as HTMLInputElement;
const paginationTotalPagesEl = document.getElementById("pagination-total-pages") as HTMLSpanElement;
const btnPageNextEl = document.getElementById("btn-page-next") as HTMLButtonElement;
const btnPageLastEl = document.getElementById("btn-page-last") as HTMLButtonElement;

// Unified Term Add/Edit Dialog
const termDialogEl = document.getElementById("term-dialog") as HTMLDialogElement;
const termFormEl = document.getElementById("term-form") as HTMLFormElement;
const termDialogTitleEl = document.getElementById("term-dialog-title") as HTMLHeadingElement;
const termSourceInput = document.getElementById("term-source") as HTMLInputElement;
const termTargetInput = document.getElementById("term-target") as HTMLInputElement;
const termContextInput = document.getElementById("term-context") as HTMLInputElement;
const termLanguageSelect = document.getElementById("term-language") as HTMLSelectElement;
const termNoteInput = document.getElementById("term-note") as HTMLInputElement;
const termFormErrorEl = document.getElementById("term-form-error") as HTMLParagraphElement;
const btnTermCancelEl = document.getElementById("btn-term-cancel") as HTMLButtonElement;
const btnTermSaveEl = document.getElementById("btn-term-save") as HTMLButtonElement;

// Context & Bulk Dialogs
const renameDialogEl = document.getElementById("rename-dialog") as HTMLDialogElement;
const renameFormEl = document.getElementById("rename-form") as HTMLFormElement;
const renameInputEl = document.getElementById("rename-input") as HTMLInputElement;
const btnRenameCancelEl = document.getElementById("btn-rename-cancel") as HTMLButtonElement;

const mergeDialogEl = document.getElementById("merge-dialog") as HTMLDialogElement;
const mergeFormEl = document.getElementById("merge-form") as HTMLFormElement;
const mergeDescEl = document.getElementById("merge-dialog-desc") as HTMLParagraphElement;
const mergeTargetSelectEl = document.getElementById("merge-target-select") as HTMLSelectElement;
const btnMergeCancelEl = document.getElementById("btn-merge-cancel") as HTMLButtonElement;

const moveDialogEl = document.getElementById("move-dialog") as HTMLDialogElement;
const moveFormEl = document.getElementById("move-form") as HTMLFormElement;
const moveTitleEl = document.getElementById("move-dialog-title") as HTMLHeadingElement;
const moveTargetInputEl = document.getElementById("move-target-input") as HTMLInputElement;
const btnMoveCancelEl = document.getElementById("btn-move-cancel") as HTMLButtonElement;

const confirmDialogEl = document.getElementById("confirm-dialog") as HTMLDialogElement;

// ---- State ----
let overview: GlossaryOverview = {
  contexts: [],
  stats: {
    totalTerms: 0,
    contextCount: 0,
    userTerms: 0,
    autoTerms: 0,
    packTerms: 0,
    languages: []
  }
};

let currentPage: GlossaryTermsPage = {
  items: [],
  totalMatching: 0,
  page: 1,
  pageSize: createDefaultGlossaryQueryState().pageSize,
  totalPages: 1,
  contextNames: {}
};

let queryState: GlossaryQueryState = createDefaultGlossaryQueryState();
let pickerOpen = false;
let pickerSearchQuery = "";
let pickerLimit = DEFAULT_CONTEXT_PICKER_LIMIT;
let defaultTargetLanguage = resolveDefaultTargetLanguage();

const selectedIds = new Set<string>();
let inlineEditingId: string | null = null;
let editingDialogEntry: StoredGlossaryEntry | null = null;
let initialized = false;
let busy = false;
let querySeq = 0;
let searchDebounceTimer: number | null = null;
let statusClearTimer: number | null = null;

// ---- Background Messaging + SW Fallback ----
async function callBackground<T>(req: BackgroundRequest): Promise<T> {
  try {
    return await sendRuntimeMessage<T>(req);
  } catch (error) {
    if (error instanceof BackgroundTransportError) {
      const store = getGlossaryStore();
      if (req.type === "GET_GLOSSARY_OVERVIEW") {
        try {
          const legacy = await getPersistentCache().exportAllDomainGlossaries();
          await store.migrateLegacyDomainGlossaries(legacy);
        } catch {
          // Ignore legacy migration error
        }
        return (await store.getOverview()) as unknown as T;
      }
      if (req.type === "QUERY_GLOSSARY_TERMS") {
        return (await store.queryTerms(req.query)) as unknown as T;
      }
      if (req.type === "UPSERT_GLOSSARY_TERM") {
        const res = await store.upsertUserTerm(req.entry);
        return { entry: res.entry, context: res.context } as unknown as T;
      }
      if (req.type === "DELETE_GLOSSARY_TERMS") {
        const res = await store.deleteTerms(req.ids);
        return { deletedIds: res.deletedIds } as unknown as T;
      }
      if (req.type === "MOVE_GLOSSARY_TERMS") {
        const res = await store.moveTerms(req.ids, {
          contextId: req.targetContextId,
          contextName: req.targetContextName
        });
        return {
          movedCount: res.movedCount,
          targetContext: res.targetContext
        } as unknown as T;
      }
      if (req.type === "RENAME_GLOSSARY_CONTEXT") {
        const ctx = await store.renameContext(req.contextId, req.displayName, req.aliases);
        return { context: ctx } as unknown as T;
      }
      if (req.type === "MERGE_GLOSSARY_CONTEXTS") {
        const res = await store.mergeContexts(req.sourceContextId, req.targetContextId);
        return {
          targetContext: res.targetContext,
          mergedCount: res.mergedCount
        } as unknown as T;
      }
      if (req.type === "DELETE_GLOSSARY_CONTEXT") {
        const res = await store.deleteContext(req.contextId);
        return { deletedCount: res.deletedCount } as unknown as T;
      }
    }
    throw error;
  }
}

// ---- Feedback Helpers ----
function showError(message: string): void {
  errorEl.textContent = message;
  errorEl.hidden = !message;
  if (message) {
    statusEl.hidden = true;
    statusEl.textContent = "";
  }
}

function showStatus(message: string): void {
  if (statusClearTimer !== null) {
    window.clearTimeout(statusClearTimer);
    statusClearTimer = null;
  }
  statusEl.textContent = message;
  statusEl.hidden = !message;
  if (message) {
    errorEl.hidden = true;
    errorEl.textContent = "";
    statusClearTimer = window.setTimeout(() => {
      statusEl.hidden = true;
      statusEl.textContent = "";
      statusClearTimer = null;
    }, STATUS_AUTO_CLEAR_MS);
  }
}

// ---- SVG Icon Builder (zero innerHTML) ----
function createSvgIcon(paths: readonly string[]): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.45");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    svg.appendChild(path);
  }
  return svg;
}

const EDIT_ICON_PATHS = [
  "M11.5 2.5L13.5 4.5L5.25 12.75L2.5 13.5L3.25 10.75L11.5 2.5Z"
];

const DELETE_ICON_PATHS = [
  "M3 4.5H13",
  "M6 4.5V3C6 2.72 6.22 2.5 6.5 2.5H9.5C9.78 2.5 10 2.72 10 3V4.5",
  "M4.5 4.5L5 12.75C5.03 13.17 5.38 13.5 5.8 13.5H10.2C10.62 13.5 10.97 13.17 11 12.75L11.5 4.5"
];

// ---- Helpers ----
function getActiveContext(): GlossaryContextSummary | null {
  if (!queryState.contextId) return null;
  return overview.contexts.find((c) => c.id === queryState.contextId) ?? null;
}

function getContextDisplayName(contextId: string): string {
  return (
    currentPage.contextNames[contextId] ??
    overview.contexts.find((c) => c.id === contextId)?.displayName ??
    humanizeContextSlug(contextId)
  );
}

function getOriginLabel(layer: GlossaryOriginLayer): string {
  if (layer === "user") return t("glossaryOriginManual");
  if (layer === "pack") return t("glossaryOriginPack");
  return t("glossaryOriginAuto");
}

function populateStaticSelects(): void {
  termLanguageSelect.textContent = "";
  for (const lang of TARGET_LANGUAGES) {
    const opt = document.createElement("option");
    opt.value = lang.code;
    opt.textContent = getTargetLanguageLabel(lang.code);
    termLanguageSelect.appendChild(opt);
  }
  termLanguageSelect.value = defaultTargetLanguage;

  pageSizeSelectEl.textContent = "";
  for (const size of GLOSSARY_PAGE_SIZE_OPTIONS) {
    const opt = document.createElement("option");
    opt.value = String(size);
    opt.textContent = t("glossaryPaginationPerPageOption", String(size));
    pageSizeSelectEl.appendChild(opt);
  }
  pageSizeSelectEl.value = String(queryState.pageSize);
}

function syncContextDatalist(): void {
  const sorted = sortGlossaryContexts(overview.contexts);

  contextDatalistEl.textContent = "";
  for (const ctx of sorted) {
    const opt = document.createElement("option");
    opt.value = ctx.displayName;
    contextDatalistEl.appendChild(opt);
  }
}

function syncToolbarControls(): void {
  // Segmented origin filter
  const showPack = overview.stats.packTerms > 0 || queryState.origin === "pack";
  originSegPackBtn.hidden = !showPack;
  const segButtons = originSegmentEl.querySelectorAll<HTMLButtonElement>(".origin-seg-btn");
  for (const btn of segButtons) {
    const isSelected = (btn.dataset.origin ?? "") === queryState.origin;
    btn.setAttribute("aria-pressed", String(isSelected));
  }

  // Language filter (only visible when >1 target language exists)
  const langs = overview.stats.languages;
  if (langs.length <= 1) {
    filterLanguageSelect.hidden = true;
    filterLanguageSelect.value = "";
  } else {
    filterLanguageSelect.textContent = "";
    const allOpt = document.createElement("option");
    allOpt.value = "";
    allOpt.textContent = t("glossaryFilterAllLangs");
    filterLanguageSelect.appendChild(allOpt);
    for (const code of langs) {
      const opt = document.createElement("option");
      opt.value = code;
      opt.textContent = getTargetLanguageLabel(code);
      filterLanguageSelect.appendChild(opt);
    }
    filterLanguageSelect.value = queryState.targetLanguage;
    filterLanguageSelect.hidden = false;
  }

  btnResetFiltersEl.hidden = !hasActiveToolbarFilters(queryState);
}

function reconcileQueryWithOverview(): void {
  if (
    queryState.contextId &&
    !overview.contexts.some((c) => c.id === queryState.contextId)
  ) {
    queryState.contextId = "";
    queryState.page = 1;
  }
  if (
    queryState.targetLanguage &&
    !overview.stats.languages.includes(queryState.targetLanguage)
  ) {
    queryState.targetLanguage = "";
    queryState.page = 1;
  }
  if (queryState.origin === "pack" && overview.stats.packTerms === 0) {
    queryState.origin = "";
    queryState.page = 1;
  }
}

function scrollCardIntoViewIfNeeded(): void {
  const rect = glossaryCardEl.getBoundingClientRect();
  if (rect.top < 72) {
    window.scrollTo({ top: 0, behavior: "instant" });
  }
}

// ---- Lazy Query Execution ----
async function fetchCurrentPage(options?: { scrollToTop?: boolean }): Promise<void> {
  const seq = ++querySeq;
  termsTableEl.classList.add("is-loading");

  try {
    const page = await callBackground<GlossaryTermsPage>({
      type: "QUERY_GLOSSARY_TERMS",
      query: {
        contextId: queryState.contextId || undefined,
        targetLanguage: queryState.targetLanguage || undefined,
        origin: queryState.origin || undefined,
        search: queryState.search.trim() || undefined,
        sortBy: queryState.sortBy,
        sortDir: queryState.sortDir,
        page: queryState.page,
        pageSize: queryState.pageSize
      }
    });
    if (seq !== querySeq) return;

    currentPage = page;
    queryState.page = page.page;
    inlineEditingId = null;

    // Keep selection strictly scoped to items present on the active page
    const activeIds = new Set(page.items.map((item) => item.id));
    for (const id of Array.from(selectedIds)) {
      if (!activeIds.has(id)) {
        selectedIds.delete(id);
      }
    }

    renderGridAndPagination();
    if (options?.scrollToTop) {
      scrollCardIntoViewIfNeeded();
    }
  } catch (error) {
    if (seq !== querySeq) return;
    showError(error instanceof Error ? error.message : String(error));
  } finally {
    if (seq === querySeq) {
      termsTableEl.classList.remove("is-loading");
    }
  }
}

async function refreshOverviewAndPage(options?: { scrollToTop?: boolean }): Promise<void> {
  const loadedOverview = await callBackground<GlossaryOverview>({
    type: "GET_GLOSSARY_OVERVIEW"
  });
  overview = loadedOverview;
  reconcileQueryWithOverview();
  renderShellAndHeader();

  if (overview.stats.totalTerms === 0 && overview.contexts.length === 0) {
    currentPage = {
      items: [],
      totalMatching: 0,
      page: 1,
      pageSize: queryState.pageSize,
      totalPages: 1,
      contextNames: {}
    };
    selectedIds.clear();
    inlineEditingId = null;
    renderGridAndPagination();
    return;
  }

  await fetchCurrentPage(options);
}

// ---- Rendering: Searchable Context Picker & Page Header ----
function getVisiblePickerItems(): HTMLButtonElement[] {
  const items: HTMLButtonElement[] = [];
  if (!btnContextAllEl.hidden) {
    items.push(btnContextAllEl);
  }
  const listButtons = contextListEl.querySelectorAll<HTMLButtonElement>(".ctx-item");
  for (const btn of listButtons) {
    items.push(btn);
  }
  return items;
}

function openContextPicker(): void {
  if (pickerOpen || busy) return;
  pickerSearchQuery = "";
  pickerSearchInput.value = "";
  pickerLimit = DEFAULT_CONTEXT_PICKER_LIMIT;
  pickerOpen = true;
  contextPopoverEl.hidden = false;
  btnContextPickerEl.setAttribute("aria-expanded", "true");
  renderContextPopover();
  pickerScrollEl.scrollTop = 0;
  pickerSearchInput.focus();
}

function closeContextPicker(options?: { restoreFocus?: boolean }): void {
  if (!pickerOpen) return;
  pickerOpen = false;
  contextPopoverEl.hidden = true;
  btnContextPickerEl.setAttribute("aria-expanded", "false");
  if (options?.restoreFocus) {
    btnContextPickerEl.focus();
  }
}

function renderContextPopover(): void {
  const hasQuery = pickerSearchQuery.trim().length > 0;
  btnContextAllEl.hidden = hasQuery;
  popoverDividerEl.hidden = hasQuery;
  ctxAllCountEl.textContent = overview.stats.totalTerms.toLocaleString();
  btnContextAllEl.setAttribute("aria-current", String(queryState.contextId === ""));

  const filtered = filterGlossaryContexts(overview.contexts, pickerSearchQuery);
  ctxTotalCountEl.textContent = filtered.length.toLocaleString();
  const slice = sliceContextList(filtered, pickerLimit, queryState.contextId);

  contextListEl.textContent = "";
  contextListEmptyEl.hidden = filtered.length > 0 || overview.contexts.length === 0;

  const fragment = document.createDocumentFragment();
  for (const ctx of slice.visible) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ctx-item";
    btn.setAttribute("role", "listitem");
    btn.setAttribute("aria-current", String(queryState.contextId === ctx.id));
    btn.title = ctx.displayName;

    const checkSpan = document.createElement("span");
    checkSpan.className = "ctx-item-check";
    checkSpan.setAttribute("aria-hidden", "true");

    const nameSpan = document.createElement("span");
    nameSpan.className = "ctx-item-name";
    nameSpan.textContent = ctx.displayName;

    const countSpan = document.createElement("span");
    countSpan.className = "ctx-item-count tabular";
    countSpan.textContent = ctx.termCount.toLocaleString();

    btn.append(checkSpan, nameSpan, countSpan);
    btn.addEventListener("click", () => {
      closeContextPicker({ restoreFocus: true });
      if (queryState.contextId === ctx.id) return;
      selectContext(ctx.id);
    });
    fragment.appendChild(btn);
  }
  contextListEl.appendChild(fragment);

  if (slice.hasMore) {
    btnPickerMoreEl.textContent = t("glossarySidebarShowMore", String(slice.remaining));
    btnPickerMoreEl.hidden = false;
  } else {
    btnPickerMoreEl.hidden = true;
  }

  pickerSummaryEl.textContent = t("glossarySidebarSummary", [
    overview.stats.totalTerms.toLocaleString(),
    overview.stats.userTerms.toLocaleString()
  ]);
}

function renderPaneHeader(): void {
  const activeCtx = getActiveContext();
  if (!activeCtx) {
    pickerTitleEl.textContent = t("glossaryContextAll");
    pickerCountEl.textContent = overview.stats.totalTerms.toLocaleString();
    btnContextPickerEl.title = t("glossaryContextPickerAria");
    paneAliasesEl.textContent = "";
    paneAliasesEl.hidden = true;
    contextActionsEl.hidden = true;
    btnContextPickerEl.disabled = busy;
    return;
  }

  pickerTitleEl.textContent = activeCtx.displayName;
  pickerCountEl.textContent = activeCtx.termCount.toLocaleString();
  btnContextPickerEl.title = `${activeCtx.displayName} — ${t("glossaryContextPickerAria")}`;
  if (activeCtx.aliases.length > 0) {
    paneAliasesEl.textContent = t(
      "glossaryContextAliases",
      activeCtx.aliases.slice(0, 6).join(", ")
    );
    paneAliasesEl.title = activeCtx.aliases.join(", ");
    paneAliasesEl.hidden = false;
  } else {
    paneAliasesEl.textContent = "";
    paneAliasesEl.hidden = true;
  }

  contextActionsEl.hidden = false;
  btnContextMergeEl.hidden = overview.contexts.length <= 1;
  btnContextPickerEl.disabled = busy;
  btnContextRenameEl.disabled = busy;
  btnContextMergeEl.disabled = busy;
  btnContextDeleteEl.disabled = busy;
}

function renderShellAndHeader(): void {
  if (!initialized) return;
  loadingEl.hidden = true;

  const hasContent = overview.stats.totalTerms > 0 || overview.contexts.length > 0;
  staticTitleEl.hidden = hasContent;
  contextPickerEl.hidden = !hasContent;
  headerActionsEl.hidden = !hasContent;
  emptyEl.hidden = hasContent;
  contentEl.hidden = !hasContent;

  syncContextDatalist();
  if (!hasContent) {
    closeContextPicker();
    return;
  }

  renderPaneHeader();
  if (pickerOpen) {
    renderContextPopover();
  }
  syncToolbarControls();
}

// ---- Rendering: Data Grid & Pagination ----
function syncSortHeaderIndicators(): void {
  const ths = termsTableEl.querySelectorAll<HTMLTableCellElement>("th[data-sort-col]");
  for (const th of ths) {
    const col = th.dataset.sortCol as GlossarySortBy | undefined;
    if (col === queryState.sortBy) {
      th.setAttribute(
        "aria-sort",
        queryState.sortDir === "asc" ? "ascending" : "descending"
      );
    } else {
      th.setAttribute("aria-sort", "none");
    }
  }
}

function renderBulkBarAndSelectAll(): void {
  const count = selectedIds.size;
  if (count === 0) {
    bulkBarEl.hidden = true;
  } else {
    bulkBarEl.hidden = false;
    bulkCountEl.textContent = t("glossaryBulkSelected", String(count));
    btnBulkMoveEl.disabled = busy;
    btnBulkDeleteEl.disabled = busy;
    btnBulkClearEl.disabled = busy;
  }

  const rows = currentPage.items;
  if (rows.length === 0) {
    selectAllVisibleEl.checked = false;
    selectAllVisibleEl.indeterminate = false;
    selectAllVisibleEl.disabled = true;
    return;
  }

  selectAllVisibleEl.disabled = busy;
  const selectedOnPage = rows.filter((item) => selectedIds.has(item.id)).length;
  selectAllVisibleEl.checked = selectedOnPage === rows.length;
  selectAllVisibleEl.indeterminate =
    selectedOnPage > 0 && selectedOnPage < rows.length;
}

function buildTargetCell(entry: StoredGlossaryEntry): HTMLTableCellElement {
  const targetTd = document.createElement("td");
  targetTd.className = "col-target";

  if (inlineEditingId === entry.id) {
    const input = document.createElement("input");
    input.type = "text";
    input.className = "ui-input inline-target-input";
    input.value = entry.target;
    input.setAttribute("aria-label", t("glossaryInlineEditAria", entry.source));

    let settled = false;
    const cancel = () => {
      if (settled) return;
      settled = true;
      inlineEditingId = null;
      renderGridAndPagination();
    };
    const commit = async () => {
      if (settled) return;
      settled = true;
      const nextTarget = input.value.trim();
      if (!nextTarget || nextTarget === entry.target) {
        inlineEditingId = null;
        renderGridAndPagination();
        return;
      }
      await saveGlossaryTerm({
        previousId: entry.id,
        targetLanguage: entry.targetLanguage,
        contextId: entry.contextId,
        contextName: getContextDisplayName(entry.contextId),
        source: entry.source,
        target: nextTarget,
        note: entry.note
      });
    };

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void commit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        cancel();
      }
    });
    input.addEventListener("blur", () => {
      void commit();
    });

    targetTd.appendChild(input);
    queueMicrotask(() => {
      input.focus();
      input.select();
    });
    return targetTd;
  }

  const targetBtn = document.createElement("button");
  targetBtn.type = "button";
  targetBtn.className = "term-target-btn";
  targetBtn.title = `${entry.target} — ${t("glossaryClickToEditTitle")}`;
  targetBtn.disabled = busy;

  const targetText = document.createElement("span");
  targetText.className = "term-target-text";
  targetText.textContent = entry.target;
  targetBtn.appendChild(targetText);

  targetBtn.addEventListener("click", () => {
    inlineEditingId = entry.id;
    renderGridAndPagination();
  });
  targetTd.appendChild(targetBtn);
  return targetTd;
}

function renderRow(entry: StoredGlossaryEntry): HTMLTableRowElement {
  const tr = document.createElement("tr");
  if (selectedIds.has(entry.id)) {
    tr.className = "is-selected";
  }

  // 1. Checkbox
  const checkTd = document.createElement("td");
  checkTd.className = "col-check";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = selectedIds.has(entry.id);
  checkbox.disabled = busy;
  checkbox.setAttribute("aria-label", t("glossarySelectRowAria", entry.source));
  checkbox.addEventListener("change", () => {
    if (checkbox.checked) {
      selectedIds.add(entry.id);
      tr.classList.add("is-selected");
    } else {
      selectedIds.delete(entry.id);
      tr.classList.remove("is-selected");
    }
    renderBulkBarAndSelectAll();
  });
  checkTd.appendChild(checkbox);

  // 2. Source term + secondary line (canonical / note / language)
  const termTd = document.createElement("td");
  termTd.className = "col-term";
  const termCell = document.createElement("div");
  termCell.className = "term-cell";

  const sourceSpan = document.createElement("span");
  sourceSpan.className = "term-source";
  sourceSpan.textContent = entry.source;
  sourceSpan.title = entry.source;
  termCell.appendChild(sourceSpan);

  const subParts: string[] = [];
  if (
    entry.canonicalName &&
    entry.canonicalName.toLowerCase() !== entry.source.toLowerCase()
  ) {
    subParts.push(entry.canonicalName);
  }
  if (entry.note) {
    subParts.push(entry.note);
  }
  if (overview.stats.languages.length > 1) {
    subParts.push(getTargetLanguageLabel(entry.targetLanguage));
  }
  if (subParts.length > 0) {
    const subSpan = document.createElement("span");
    subSpan.className = "term-sub";
    const subText = subParts.join(" · ");
    subSpan.textContent = subText;
    subSpan.title = subText;
    termCell.appendChild(subSpan);
  }
  termTd.appendChild(termCell);

  // 3. Translation (click directly for fast 1-cell inline edit)
  const targetTd = buildTargetCell(entry);

  // 4. Context badge (auto-hidden when viewing a single context)
  const contextTd = document.createElement("td");
  contextTd.className = "col-context";
  const ctxName = getContextDisplayName(entry.contextId);
  const ctxBtn = document.createElement("button");
  ctxBtn.type = "button";
  ctxBtn.className = "term-context-btn";
  ctxBtn.textContent = ctxName;
  ctxBtn.title = ctxName;
  ctxBtn.addEventListener("click", () => {
    selectContext(entry.contextId);
  });
  contextTd.appendChild(ctxBtn);

  // 5. Source tag + stacked muted relative timestamp
  const metaTd = document.createElement("td");
  metaTd.className = "col-meta";
  const metaCell = document.createElement("div");
  metaCell.className = "meta-cell";

  const originTag = document.createElement("span");
  originTag.className =
    entry.originLayer === "user" ? "ui-tag ui-tag--manual" : "ui-tag";
  originTag.textContent = getOriginLabel(entry.originLayer);

  const timeSpan = document.createElement("span");
  timeSpan.className = "meta-time tabular";
  timeSpan.textContent = formatRelativeTime(entry.updatedAt);
  timeSpan.title = new Date(entry.updatedAt).toLocaleString();

  metaCell.append(originTag, timeSpan);
  metaTd.appendChild(metaCell);

  // 6. Compact icon-only row actions
  const actionsTd = document.createElement("td");
  actionsTd.className = "col-actions";
  const actionsWrap = document.createElement("div");
  actionsWrap.className = "row-actions";

  const editBtn = document.createElement("button");
  editBtn.type = "button";
  editBtn.className = "icon-action-btn";
  const editLabel = t("glossaryActionEditAria", entry.source);
  editBtn.setAttribute("aria-label", editLabel);
  editBtn.title = t("glossaryActionEdit");
  editBtn.disabled = busy;
  editBtn.appendChild(createSvgIcon(EDIT_ICON_PATHS));
  editBtn.addEventListener("click", () => {
    openTermDialog(entry);
  });

  const deleteBtn = document.createElement("button");
  deleteBtn.type = "button";
  deleteBtn.className = "icon-action-btn icon-action-btn--danger";
  const deleteLabel = t("glossaryActionDeleteAria", entry.source);
  deleteBtn.setAttribute("aria-label", deleteLabel);
  deleteBtn.title = t("glossaryActionDelete");
  deleteBtn.disabled = busy;
  deleteBtn.appendChild(createSvgIcon(DELETE_ICON_PATHS));
  deleteBtn.addEventListener("click", () => {
    void confirmDeleteTerms([entry]);
  });

  actionsWrap.append(editBtn, deleteBtn);
  actionsTd.appendChild(actionsWrap);

  tr.append(checkTd, termTd, targetTd, contextTd, metaTd, actionsTd);
  return tr;
}

function renderPagination(): void {
  const range = computePageRange(
    currentPage.page,
    currentPage.pageSize,
    currentPage.totalMatching
  );

  if (range.total === 0) {
    paginationRangeEl.textContent = t("glossaryPaginationEmpty");
  } else {
    paginationRangeEl.textContent = t("glossaryPaginationRange", [
      range.start.toLocaleString(),
      range.end.toLocaleString(),
      range.total.toLocaleString()
    ]);
  }

  pageSizeSelectEl.value = String(queryState.pageSize);
  pageSizeSelectEl.disabled = busy;

  pageJumpInputEl.value = String(range.page);
  pageJumpInputEl.max = String(range.totalPages);
  pageJumpInputEl.disabled = busy || range.totalPages <= 1;
  paginationTotalPagesEl.textContent = t(
    "glossaryPaginationOfPages",
    range.totalPages.toLocaleString()
  );

  btnPageFirstEl.disabled = busy || !range.hasPrev;
  btnPagePrevEl.disabled = busy || !range.hasPrev;
  btnPageNextEl.disabled = busy || !range.hasNext;
  btnPageLastEl.disabled = busy || !range.hasNext;
}

function renderGridAndPagination(): void {
  termsTableEl.classList.toggle("is-context-scoped", Boolean(queryState.contextId));
  syncSortHeaderIndicators();

  const items = currentPage.items;
  const hasFilters = hasActiveToolbarFilters(queryState);

  if (items.length === 0) {
    termsTableEl.hidden = true;
    termsTbodyEl.textContent = "";
    if (hasFilters) {
      filteredEmptyEl.hidden = false;
      contextEmptyEl.hidden = true;
    } else {
      filteredEmptyEl.hidden = true;
      const titleEl = contextEmptyEl.querySelector<HTMLParagraphElement>(".ui-empty-title");
      const descEl = contextEmptyEl.querySelector<HTMLParagraphElement>(".ui-empty-desc");
      if (titleEl && descEl) {
        if (queryState.contextId) {
          titleEl.textContent = t("glossaryContextEmptyTitle");
          descEl.textContent = t("glossaryContextEmptyDesc");
        } else {
          titleEl.textContent = t("glossaryEmptyTitle");
          descEl.textContent = t("glossaryEmptyDesc");
        }
      }
      contextEmptyEl.hidden = false;
    }
  } else {
    filteredEmptyEl.hidden = true;
    contextEmptyEl.hidden = true;
    termsTableEl.hidden = false;

    const fragment = document.createDocumentFragment();
    for (const entry of items) {
      fragment.appendChild(renderRow(entry));
    }
    termsTbodyEl.textContent = "";
    termsTbodyEl.appendChild(fragment);
  }

  renderBulkBarAndSelectAll();
  renderPagination();
}

// ---- Navigation & Query Actions ----
function selectContext(contextId: string): void {
  closeContextPicker();
  queryState.contextId = contextId;
  queryState.page = 1;
  selectedIds.clear();
  inlineEditingId = null;
  renderShellAndHeader();
  void fetchCurrentPage({ scrollToTop: true });
}

function goToPage(nextPage: number): void {
  const range = computePageRange(
    nextPage,
    queryState.pageSize,
    currentPage.totalMatching
  );
  if (range.page === queryState.page) {
    pageJumpInputEl.value = String(range.page);
    return;
  }
  queryState.page = range.page;
  selectedIds.clear();
  inlineEditingId = null;
  void fetchCurrentPage({ scrollToTop: true });
}

function resetToolbarFilters(): void {
  if (searchDebounceTimer !== null) {
    window.clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
  }
  queryState.search = "";
  queryState.targetLanguage = "";
  queryState.origin = "";
  queryState.page = 1;
  filterSearchInput.value = "";
  filterLanguageSelect.value = "";
  selectedIds.clear();
  inlineEditingId = null;
  syncToolbarControls();
  void fetchCurrentPage({ scrollToTop: true });
}

// ---- Unified Add / Edit Term Dialog ----
function openTermDialog(entry?: StoredGlossaryEntry): void {
  editingDialogEntry = entry ?? null;
  termFormErrorEl.hidden = true;
  termFormErrorEl.textContent = "";

  if (entry) {
    termDialogTitleEl.textContent = t("glossaryEditTitle");
    termSourceInput.value = entry.source;
    termTargetInput.value = entry.target;
    termContextInput.value = getContextDisplayName(entry.contextId);
    termLanguageSelect.value = entry.targetLanguage || defaultTargetLanguage;
    termNoteInput.value = entry.note ?? "";
  } else {
    termDialogTitleEl.textContent = t("glossaryAddTitle");
    termSourceInput.value = "";
    termTargetInput.value = "";
    termContextInput.value = queryState.contextId
      ? getContextDisplayName(queryState.contextId)
      : "";
    termLanguageSelect.value = queryState.targetLanguage || defaultTargetLanguage;
    termNoteInput.value = "";
  }

  termDialogEl.showModal();
  if (entry) {
    termTargetInput.focus();
    termTargetInput.select();
  } else {
    termSourceInput.focus();
  }
}

// ---- Mutations ----
async function saveGlossaryTerm(input: {
  previousId?: string;
  targetLanguage: string;
  contextId?: string;
  contextName?: string;
  source: string;
  target: string;
  note?: string;
}): Promise<boolean> {
  if (busy) return false;
  busy = true;
  btnTermSaveEl.disabled = true;
  showError("");

  try {
    const res = await callBackground<{
      entry: StoredGlossaryEntry;
      context: GlossaryContext;
    }>({
      type: "UPSERT_GLOSSARY_TERM",
      entry: input
    });
    inlineEditingId = null;
    await refreshOverviewAndPage();
    showStatus(t("glossaryStatusSaved", res.entry.source));
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (termDialogEl.open) {
      termFormErrorEl.textContent = message;
      termFormErrorEl.hidden = false;
    } else {
      showError(message);
    }
    return false;
  } finally {
    busy = false;
    btnTermSaveEl.disabled = false;
    renderPaneHeader();
    renderGridAndPagination();
  }
}

async function confirmDeleteTerms(entries: StoredGlossaryEntry[]): Promise<void> {
  if (busy || entries.length === 0) return;
  const isSingle = entries.length === 1;
  const confirmed = await openConfirmDialog(confirmDialogEl, {
    title: isSingle
      ? t("glossaryDeleteTermTitle", entries[0]!.source)
      : t("glossaryDeleteBulkTitle", String(entries.length)),
    description: isSingle
      ? t("glossaryDeleteTermDesc")
      : t("glossaryDeleteBulkDesc"),
    confirmLabel: isSingle
      ? t("glossaryDeleteTermConfirm")
      : t("glossaryDeleteBulkConfirm", String(entries.length))
  });
  if (!confirmed) return;

  busy = true;
  showError("");
  try {
    const res = await callBackground<{ deletedIds: string[] }>({
      type: "DELETE_GLOSSARY_TERMS",
      ids: entries.map((e) => e.id)
    });
    for (const id of res.deletedIds) {
      selectedIds.delete(id);
    }
    await refreshOverviewAndPage();
    showStatus(
      isSingle
        ? t("glossaryStatusDeletedOne", entries[0]!.source)
        : t("glossaryStatusDeletedMany", String(res.deletedIds.length))
    );
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  } finally {
    busy = false;
    renderPaneHeader();
    renderGridAndPagination();
  }
}

async function handleDeleteActiveContext(): Promise<void> {
  const ctx = getActiveContext();
  if (busy || !ctx) return;

  const confirmed = await openConfirmDialog(confirmDialogEl, {
    title: t("glossaryDeleteContextTitle", ctx.displayName),
    description: t("glossaryDeleteContextDesc", String(ctx.termCount)),
    confirmLabel: t("glossaryDeleteContextConfirm")
  });
  if (!confirmed) return;

  busy = true;
  showError("");
  try {
    await callBackground<{ deletedCount: number }>({
      type: "DELETE_GLOSSARY_CONTEXT",
      contextId: ctx.id
    });
    queryState.contextId = "";
    queryState.page = 1;
    selectedIds.clear();
    await refreshOverviewAndPage({ scrollToTop: true });
    showStatus(t("glossaryStatusContextDeleted", ctx.displayName));
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  } finally {
    busy = false;
    renderPaneHeader();
    renderGridAndPagination();
  }
}

// ---- Event Listeners ----

// Searchable Context Picker Dropdown
btnContextPickerEl.addEventListener("click", () => {
  if (pickerOpen) {
    closeContextPicker();
  } else {
    openContextPicker();
  }
});

pickerSearchInput.addEventListener("input", () => {
  pickerSearchQuery = pickerSearchInput.value;
  pickerLimit = DEFAULT_CONTEXT_PICKER_LIMIT;
  renderContextPopover();
});

pickerSearchInput.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") {
    const items = getVisiblePickerItems();
    if (items.length > 0) {
      e.preventDefault();
      items[0]!.focus();
    }
  } else if (e.key === "Enter") {
    if (pickerSearchQuery.trim()) {
      const items = getVisiblePickerItems();
      if (items.length > 0) {
        e.preventDefault();
        items[0]!.click();
      }
    }
  } else if (e.key === "Escape") {
    e.preventDefault();
    if (pickerSearchInput.value) {
      pickerSearchInput.value = "";
      pickerSearchQuery = "";
      pickerLimit = DEFAULT_CONTEXT_PICKER_LIMIT;
      renderContextPopover();
    } else {
      closeContextPicker({ restoreFocus: true });
    }
  }
});

contextPopoverEl.addEventListener("keydown", (e) => {
  const target = e.target as HTMLElement | null;
  if (e.key === "Escape" && target !== pickerSearchInput) {
    e.preventDefault();
    closeContextPicker({ restoreFocus: true });
    return;
  }

  const activeItem = target?.closest<HTMLButtonElement>(".ctx-item");
  if (!activeItem) return;

  const items = getVisiblePickerItems();
  const idx = items.indexOf(activeItem);
  if (idx === -1) return;

  if (e.key === "ArrowDown") {
    e.preventDefault();
    const next = items[idx + 1];
    if (next) {
      next.focus();
    } else if (!btnPickerMoreEl.hidden) {
      btnPickerMoreEl.focus();
    }
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    if (idx === 0) {
      pickerSearchInput.focus();
    } else {
      items[idx - 1]!.focus();
    }
  } else if (e.key === "Home") {
    e.preventDefault();
    items[0]?.focus();
  } else if (e.key === "End") {
    e.preventDefault();
    items[items.length - 1]?.focus();
  }
});

document.addEventListener("pointerdown", (e) => {
  if (!pickerOpen) return;
  if (!contextPickerEl.contains(e.target as Node)) {
    closeContextPicker();
  }
});

contextPickerEl.addEventListener("focusout", (e) => {
  if (!pickerOpen) return;
  const next = e.relatedTarget as Node | null;
  if (next && !contextPickerEl.contains(next)) {
    closeContextPicker();
  }
});

btnContextAllEl.addEventListener("click", () => {
  closeContextPicker({ restoreFocus: true });
  if (!queryState.contextId) return;
  selectContext("");
});

btnPickerMoreEl.addEventListener("click", () => {
  pickerLimit += CONTEXT_PICKER_STEP;
  renderContextPopover();
});

// Add term triggers
btnAddTermEl.addEventListener("click", () => openTermDialog());
btnEmptyAddEl.addEventListener("click", () => openTermDialog());
btnContextEmptyAddEl.addEventListener("click", () => openTermDialog());

// Unified Term Dialog
btnTermCancelEl.addEventListener("click", () => {
  termDialogEl.close();
});

termFormEl.addEventListener("submit", (e) => {
  e.preventDefault();
  const source = termSourceInput.value.trim();
  const target = termTargetInput.value.trim();
  if (!source || !target) {
    termFormErrorEl.textContent = t("glossaryValidationRequired");
    termFormErrorEl.hidden = false;
    if (!source) termSourceInput.focus();
    else termTargetInput.focus();
    return;
  }
  termFormErrorEl.hidden = true;

  const rawContext = termContextInput.value.trim();
  const matchedCtx = rawContext
    ? overview.contexts.find(
        (c) => c.displayName.toLowerCase() === rawContext.toLowerCase()
      )
    : undefined;

  const editing = editingDialogEntry;
  void saveGlossaryTerm({
    previousId: editing?.id,
    targetLanguage: termLanguageSelect.value || defaultTargetLanguage,
    contextId: matchedCtx?.id,
    contextName: rawContext || undefined,
    source,
    target,
    note: termNoteInput.value.trim() || undefined
  }).then((ok) => {
    if (ok) {
      termDialogEl.close();
    }
  });
});

// Query Toolbar: debounced search, segmented origin, language, reset
filterSearchInput.addEventListener("input", () => {
  if (searchDebounceTimer !== null) {
    window.clearTimeout(searchDebounceTimer);
  }
  searchDebounceTimer = window.setTimeout(() => {
    searchDebounceTimer = null;
    queryState.search = filterSearchInput.value;
    queryState.page = 1;
    selectedIds.clear();
    syncToolbarControls();
    void fetchCurrentPage({ scrollToTop: true });
  }, SEARCH_DEBOUNCE_MS);
});

filterSearchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    if (searchDebounceTimer !== null) {
      window.clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    queryState.search = filterSearchInput.value;
    queryState.page = 1;
    selectedIds.clear();
    syncToolbarControls();
    void fetchCurrentPage({ scrollToTop: true });
  } else if (e.key === "Escape" && filterSearchInput.value) {
    e.preventDefault();
    if (searchDebounceTimer !== null) {
      window.clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    filterSearchInput.value = "";
    queryState.search = "";
    queryState.page = 1;
    selectedIds.clear();
    syncToolbarControls();
    void fetchCurrentPage({ scrollToTop: true });
  }
});

originSegmentEl.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(".origin-seg-btn");
  if (!btn) return;
  const nextOrigin = (btn.dataset.origin ?? "") as GlossaryOriginFilter;
  if (nextOrigin === queryState.origin) return;
  queryState.origin = nextOrigin;
  queryState.page = 1;
  selectedIds.clear();
  syncToolbarControls();
  void fetchCurrentPage({ scrollToTop: true });
});

filterLanguageSelect.addEventListener("change", () => {
  queryState.targetLanguage = filterLanguageSelect.value;
  queryState.page = 1;
  selectedIds.clear();
  syncToolbarControls();
  void fetchCurrentPage({ scrollToTop: true });
});

btnResetFiltersEl.addEventListener("click", resetToolbarFilters);
btnEmptyResetEl.addEventListener("click", resetToolbarFilters);

// Sortable column headers
termsTableEl.querySelector("thead")?.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(".th-sort-btn");
  if (!btn || busy) return;
  const clicked = btn.dataset.sort as GlossarySortBy | undefined;
  if (!clicked) return;
  const next = toggleColumnSort(queryState.sortBy, queryState.sortDir, clicked);
  queryState.sortBy = next.sortBy;
  queryState.sortDir = next.sortDir;
  queryState.page = 1;
  selectedIds.clear();
  inlineEditingId = null;
  syncSortHeaderIndicators();
  void fetchCurrentPage({ scrollToTop: true });
});

// Select all on current page
selectAllVisibleEl.addEventListener("change", () => {
  if (selectAllVisibleEl.checked) {
    for (const item of currentPage.items) {
      selectedIds.add(item.id);
    }
  } else {
    for (const item of currentPage.items) {
      selectedIds.delete(item.id);
    }
  }
  renderGridAndPagination();
});

// Pagination controls
pageSizeSelectEl.addEventListener("change", () => {
  const nextSize = Number(pageSizeSelectEl.value);
  if (!Number.isFinite(nextSize) || nextSize <= 0) return;
  queryState.pageSize = nextSize;
  queryState.page = 1;
  selectedIds.clear();
  inlineEditingId = null;
  void fetchCurrentPage({ scrollToTop: true });
});

btnPageFirstEl.addEventListener("click", () => goToPage(1));
btnPagePrevEl.addEventListener("click", () => goToPage(queryState.page - 1));
btnPageNextEl.addEventListener("click", () => goToPage(queryState.page + 1));
btnPageLastEl.addEventListener("click", () => goToPage(currentPage.totalPages));

function commitPageJump(): void {
  const parsed = Number.parseInt(pageJumpInputEl.value, 10);
  if (!Number.isFinite(parsed)) {
    pageJumpInputEl.value = String(currentPage.page);
    return;
  }
  goToPage(parsed);
}

pageJumpInputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    commitPageJump();
    pageJumpInputEl.blur();
  } else if (e.key === "Escape") {
    pageJumpInputEl.value = String(currentPage.page);
    pageJumpInputEl.blur();
  }
});

pageJumpInputEl.addEventListener("blur", commitPageJump);

// Bulk actions
btnBulkClearEl.addEventListener("click", () => {
  selectedIds.clear();
  renderGridAndPagination();
});

btnBulkDeleteEl.addEventListener("click", () => {
  const targets = currentPage.items.filter((e) => selectedIds.has(e.id));
  void confirmDeleteTerms(targets);
});

btnBulkMoveEl.addEventListener("click", () => {
  if (selectedIds.size === 0 || busy) return;
  moveTitleEl.textContent = t("glossaryMoveDialogTitle", String(selectedIds.size));
  moveTargetInputEl.value = "";
  moveDialogEl.showModal();
  moveTargetInputEl.focus();
});

btnMoveCancelEl.addEventListener("click", () => {
  moveDialogEl.close();
});

moveFormEl.addEventListener("submit", (e) => {
  e.preventDefault();
  const targetName = moveTargetInputEl.value.trim();
  if (!targetName || selectedIds.size === 0 || busy) return;
  const matched = overview.contexts.find(
    (c) => c.displayName.toLowerCase() === targetName.toLowerCase()
  );
  moveDialogEl.close();

  busy = true;
  showError("");
  void callBackground<{
    movedCount: number;
    targetContext: GlossaryContext;
  }>({
    type: "MOVE_GLOSSARY_TERMS",
    ids: Array.from(selectedIds),
    targetContextId: matched?.id,
    targetContextName: targetName
  })
    .then(async (res) => {
      selectedIds.clear();
      await refreshOverviewAndPage();
      showStatus(
        t("glossaryStatusMoved", [
          String(res.movedCount),
          res.targetContext.displayName
        ])
      );
    })
    .catch((error) => {
      showError(error instanceof Error ? error.message : String(error));
    })
    .finally(() => {
      busy = false;
      renderPaneHeader();
      renderGridAndPagination();
    });
});

// Context management dialogs
btnContextRenameEl.addEventListener("click", () => {
  const ctx = getActiveContext();
  if (!ctx || busy) return;
  renameInputEl.value = ctx.displayName;
  renameDialogEl.showModal();
  renameInputEl.focus();
  renameInputEl.select();
});

btnRenameCancelEl.addEventListener("click", () => {
  renameDialogEl.close();
});

renameFormEl.addEventListener("submit", (e) => {
  e.preventDefault();
  const nextName = renameInputEl.value.trim();
  const contextId = queryState.contextId;
  if (!nextName || !contextId || busy) return;
  renameDialogEl.close();

  busy = true;
  showError("");
  void callBackground<{ context: GlossaryContext }>({
    type: "RENAME_GLOSSARY_CONTEXT",
    contextId,
    displayName: nextName
  })
    .then(async (res) => {
      await refreshOverviewAndPage();
      showStatus(t("glossaryStatusRenamed", res.context.displayName));
    })
    .catch((error) => {
      showError(error instanceof Error ? error.message : String(error));
    })
    .finally(() => {
      busy = false;
      renderPaneHeader();
      renderGridAndPagination();
    });
});

btnContextMergeEl.addEventListener("click", () => {
  const sourceCtx = getActiveContext();
  if (!sourceCtx || busy) return;
  const targets = sortGlossaryContexts(overview.contexts).filter(
    (c) => c.id !== sourceCtx.id
  );
  if (targets.length === 0) return;

  mergeDescEl.textContent = t("glossaryMergeDialogDesc", sourceCtx.displayName);
  mergeTargetSelectEl.textContent = "";
  for (const target of targets) {
    const opt = document.createElement("option");
    opt.value = target.id;
    opt.textContent = `${target.displayName} (${target.termCount})`;
    mergeTargetSelectEl.appendChild(opt);
  }
  mergeDialogEl.showModal();
  mergeTargetSelectEl.focus();
});

btnMergeCancelEl.addEventListener("click", () => {
  mergeDialogEl.close();
});

mergeFormEl.addEventListener("submit", (e) => {
  e.preventDefault();
  const sourceContextId = queryState.contextId;
  const targetContextId = mergeTargetSelectEl.value;
  if (!sourceContextId || !targetContextId || sourceContextId === targetContextId || busy) {
    return;
  }
  mergeDialogEl.close();

  busy = true;
  showError("");
  void callBackground<{
    targetContext: GlossaryContext;
    mergedCount: number;
  }>({
    type: "MERGE_GLOSSARY_CONTEXTS",
    sourceContextId,
    targetContextId
  })
    .then(async (res) => {
      queryState.contextId = res.targetContext.id;
      queryState.page = 1;
      selectedIds.clear();
      await refreshOverviewAndPage({ scrollToTop: true });
      showStatus(t("glossaryStatusMerged", res.targetContext.displayName));
    })
    .catch((error) => {
      showError(error instanceof Error ? error.message : String(error));
    })
    .finally(() => {
      busy = false;
      renderPaneHeader();
      renderGridAndPagination();
    });
});

btnContextDeleteEl.addEventListener("click", () => {
  void handleDeleteActiveContext();
});

// ---- Initialization ----
async function init(): Promise<void> {
  applyI18nToDocument(document);

  const initialParams = parseInitialGlossaryParams(window.location.search);
  if (initialParams.contextId) {
    queryState.contextId = initialParams.contextId;
  }
  if (initialParams.query) {
    queryState.search = initialParams.query;
    filterSearchInput.value = initialParams.query;
  }

  try {
    const [settings, loadedOverview] = await Promise.all([
      getSettings().catch(() => null),
      callBackground<GlossaryOverview>({ type: "GET_GLOSSARY_OVERVIEW" })
    ]);
    if (settings?.targetLanguage) {
      defaultTargetLanguage = settings.targetLanguage;
    }
    overview = loadedOverview;
    reconcileQueryWithOverview();
    populateStaticSelects();

    initialized = true;
    renderShellAndHeader();

    if (overview.stats.totalTerms > 0 || overview.contexts.length > 0) {
      await fetchCurrentPage();
    }
  } catch (error) {
    initialized = true;
    populateStaticSelects();
    loadingEl.hidden = true;
    showError(error instanceof Error ? error.message : String(error));
  }
}

void init();
