import { TAB_PROGRESS_STORAGE_KEY } from "../background/tabProgressTracker.js";
import { getGlossaryStore, TAB_GLOSSARY_STORAGE_KEY } from "../shared/glossaryStore.js";
import { applyI18nToDocument, t } from "../shared/i18n.js";
import { resolveDefaultTargetLanguage } from "../shared/languages.js";
import { formatCacheBytes, getPersistentCache } from "../shared/persistentCache.js";
import { BackgroundTransportError, sendRuntimeMessage } from "../shared/runtimeMessaging.js";
import {
  clearSessionCachesForDomain,
  DEFAULT_SETTINGS,
  getSettings,
  SETTINGS_KEY
} from "../shared/storage.js";
import type {
  BackgroundRequest,
  ClearDomainCacheResult,
  DomainCacheSummary,
  ExtensionSettings,
  TabGlossaryContext,
  TabGlossaryTermItem,
  TabProgressState
} from "../shared/types.js";
import { extractDomainFromUrl, normalizeCacheDomain } from "../shared/urlRoute.js";
import {
  isTranslatableTabUrl,
  resolvePopupViewModel,
  type PopupActionId,
  type PopupButtonSpec
} from "./popupView.js";

const MAX_POPUP_TERMS = 6;

const stageEl = document.getElementById("popup-stage") as HTMLElement;
const statusDotEl = document.getElementById("status-dot") as HTMLSpanElement;
const statusTitleEl = document.getElementById("status-title") as HTMLSpanElement;
const statusPercentEl = document.getElementById("status-percent") as HTMLSpanElement;
const tabHostEl = document.getElementById("tab-host") as HTMLParagraphElement;
const progressTrackEl = document.getElementById("progress-track") as HTMLDivElement;
const progressFillEl = document.getElementById("progress-fill") as HTMLDivElement;
const statusMessageEl = document.getElementById("status-message") as HTMLParagraphElement;
const actionErrorEl = document.getElementById("action-error") as HTMLParagraphElement;
const actionsWrapEl = document.getElementById("popup-actions") as HTMLDivElement;
const btnPrimaryEl = document.getElementById("btn-primary") as HTMLButtonElement;
const btnSecondaryEl = document.getElementById("btn-secondary") as HTMLButtonElement;
const btnOpenOptionsEl = document.getElementById("btn-open-options") as HTMLButtonElement;
const siteCacheRowEl = document.getElementById("popup-site-cache") as HTMLDivElement;
const siteCacheTextEl = document.getElementById("site-cache-text") as HTMLSpanElement;
const btnClearSiteCacheEl = document.getElementById("btn-clear-site-cache") as HTMLButtonElement;

const glossarySectionEl = document.getElementById("popup-glossary") as HTMLElement;
const glossaryContextEl = document.getElementById("popup-glossary-context") as HTMLSpanElement;
const btnGlossaryAddEl = document.getElementById("btn-popup-glossary-add") as HTMLButtonElement;
const glossaryAddFormEl = document.getElementById("popup-glossary-add-form") as HTMLFormElement;
const glossarySourceInput = document.getElementById("popup-glossary-source") as HTMLInputElement;
const glossaryTargetInput = document.getElementById("popup-glossary-target") as HTMLInputElement;
const btnGlossaryAddCancelEl = document.getElementById("btn-popup-add-cancel") as HTMLButtonElement;
const btnGlossaryAddSaveEl = document.getElementById("btn-popup-add-save") as HTMLButtonElement;
const glossaryListEl = document.getElementById("popup-glossary-list") as HTMLUListElement;
const glossaryDirtyEl = document.getElementById("popup-glossary-dirty") as HTMLDivElement;
const btnGlossaryRetranslateEl = document.getElementById(
  "btn-popup-glossary-retranslate"
) as HTMLButtonElement;
const linkGlossaryManageEl = document.getElementById(
  "link-popup-glossary-manage"
) as HTMLAnchorElement;

let activeTabId: number | null = null;
let activeTabUrl: string | undefined = undefined;
let activeDomain = "";
let currentSettings: ExtensionSettings = {
  ...DEFAULT_SETTINGS,
  targetLanguage: resolveDefaultTargetLanguage()
};
let currentTabProgress: TabProgressState | null = null;
let currentDomainCache: DomainCacheSummary | null = null;
let currentTabGlossary: TabGlossaryContext | null = null;
let siteCacheCleared = false;
let clearingSiteCache = false;
let glossaryDirty = false;
let glossaryBusy = false;
let editingGlossaryKey: string | null = null;
let primaryAction: PopupActionId | null = null;
let secondaryAction: PopupActionId | null = null;
let busy = false;

async function callBackground<T>(req: BackgroundRequest): Promise<T> {
  try {
    return await sendRuntimeMessage<T>(req);
  } catch (error) {
    if (error instanceof BackgroundTransportError) {
      if (req.type === "GET_SETTINGS") {
        return (await getSettings()) as unknown as T;
      }
      if (req.type === "GET_TAB_PROGRESS") {
        const stored = await readTabProgressFromSession(req.tabId);
        return stored as unknown as T;
      }
      if (req.type === "GET_TAB_GLOSSARY_CONTEXT") {
        const stored = await readTabGlossaryFromSession(req.tabId);
        return stored as unknown as T;
      }
      if (req.type === "UPSERT_GLOSSARY_TERM") {
        const store = getGlossaryStore();
        const res = await store.upsertUserTerm(req.entry);
        const snapshot = await store.getSnapshot();
        return { entry: res.entry, context: res.context, snapshot } as unknown as T;
      }
      if (req.type === "DELETE_GLOSSARY_TERMS") {
        const store = getGlossaryStore();
        const res = await store.deleteTerms(req.ids);
        const snapshot = await store.getSnapshot();
        return { deletedIds: res.deletedIds, snapshot } as unknown as T;
      }
      if (req.type === "GET_DOMAIN_CACHE_INFO") {
        return (await getPersistentCache().getDomainSummary(req.domain)) as unknown as T;
      }
      if (req.type === "CLEAR_DOMAIN_CACHE") {
        const target = normalizeCacheDomain(req.domain);
        const s = await getSettings();
        const persistent = getPersistentCache();
        const [sessionRemoved, result] = await Promise.all([
          clearSessionCachesForDomain(target),
          persistent.clearDomain(target, s.cacheMaxSizeMb)
        ]);
        const domains = await persistent.listDomains();
        return {
          domain: target,
          deletedCount: result.deletedCount + sessionRemoved,
          stats: result.stats,
          domains
        } as unknown as T;
      }
    }
    throw error;
  }
}

async function readTabProgressFromSession(tabId: number): Promise<TabProgressState | null> {
  try {
    if (!chrome.storage?.session) return null;
    const result = await chrome.storage.session.get(TAB_PROGRESS_STORAGE_KEY);
    const map = result[TAB_PROGRESS_STORAGE_KEY] as Record<string, TabProgressState> | undefined;
    return map?.[String(tabId)] ?? null;
  } catch {
    return null;
  }
}

async function readTabGlossaryFromSession(tabId: number): Promise<TabGlossaryContext | null> {
  try {
    if (!chrome.storage?.session) return null;
    const result = await chrome.storage.session.get(TAB_GLOSSARY_STORAGE_KEY);
    const map = result[TAB_GLOSSARY_STORAGE_KEY] as Record<string, TabGlossaryContext> | undefined;
    return map?.[String(tabId)] ?? null;
  } catch {
    return null;
  }
}

function showActionError(message: string): void {
  actionErrorEl.textContent = message;
  actionErrorEl.hidden = !message;
}

function applyButton(el: HTMLButtonElement, spec: PopupButtonSpec | null): PopupActionId | null {
  if (!spec) {
    el.hidden = true;
    el.textContent = "";
    el.disabled = false;
    return null;
  }
  el.hidden = false;
  el.textContent = spec.label;
  el.className = `ui-btn ui-btn--${spec.tone} popup-action-btn`;
  el.disabled = busy;
  return spec.id;
}

function render(): void {
  const vm = resolvePopupViewModel({
    tabUrl: activeTabUrl,
    settings: currentSettings,
    tabProgress: currentTabProgress,
    siteCacheCleared
  });

  stageEl.dataset.state = vm.phase;
  statusDotEl.className = `status-dot status-dot--${vm.dotTone}`;
  statusTitleEl.textContent = vm.title;

  if (vm.host) {
    tabHostEl.textContent = vm.host;
    tabHostEl.hidden = false;
  } else {
    tabHostEl.textContent = "";
    tabHostEl.hidden = true;
  }

  if (vm.progress !== null) {
    const pct = Math.max(0, Math.min(100, vm.progress));
    statusPercentEl.textContent = `${pct}%`;
    statusPercentEl.hidden = false;
    progressTrackEl.hidden = false;
    progressTrackEl.setAttribute("aria-valuenow", String(pct));
    progressFillEl.style.width = `${Math.max(4, pct)}%`;
  } else {
    statusPercentEl.textContent = "";
    statusPercentEl.hidden = true;
    progressTrackEl.hidden = true;
    progressFillEl.style.width = "0%";
  }

  if (vm.message) {
    statusMessageEl.textContent = vm.message;
    statusMessageEl.className =
      vm.messageTone === "error" ? "popup-message popup-message--error" : "popup-message";
    statusMessageEl.hidden = false;
  } else {
    statusMessageEl.textContent = "";
    statusMessageEl.hidden = true;
  }

  secondaryAction = applyButton(btnSecondaryEl, vm.secondaryButton);
  primaryAction = applyButton(btnPrimaryEl, vm.primaryButton);

  if (vm.secondaryButton && vm.primaryButton) {
    actionsWrapEl.append(btnSecondaryEl, btnPrimaryEl);
  }
  actionsWrapEl.hidden = !vm.primaryButton && !vm.secondaryButton;

  const canShowSiteCache = isTranslatableTabUrl(activeTabUrl) && Boolean(activeDomain);
  const hasDomainCache =
    Boolean(currentDomainCache) &&
    ((currentDomainCache?.totalBytes ?? 0) > 0 || (currentDomainCache?.entryCount ?? 0) > 0);

  if (!canShowSiteCache || (!hasDomainCache && !siteCacheCleared)) {
    siteCacheRowEl.hidden = true;
  } else if (siteCacheCleared) {
    siteCacheRowEl.hidden = false;
    siteCacheTextEl.textContent = t("popupSiteCacheCleared");
    siteCacheTextEl.className = "popup-site-cache-text popup-site-cache-text--cleared";
    btnClearSiteCacheEl.hidden = true;
  } else {
    siteCacheRowEl.hidden = false;
    siteCacheTextEl.textContent = t(
      "popupSiteCacheSize",
      formatCacheBytes(currentDomainCache!.totalBytes)
    );
    siteCacheTextEl.className = "popup-site-cache-text tabular";
    btnClearSiteCacheEl.hidden = false;
    btnClearSiteCacheEl.disabled = busy || clearingSiteCache || vm.phase === "progress";
  }

  renderPopupGlossary(vm.phase === "progress");
}

function getPopupTermKey(item: TabGlossaryTermItem): string {
  return item.id ?? `src:${item.source.toLowerCase()}`;
}

function sortPopupTerms(terms: readonly TabGlossaryTermItem[]): TabGlossaryTermItem[] {
  return [...terms].sort((a, b) => {
    const aManual = a.originLayer === "user" ? 1 : 0;
    const bManual = b.originLayer === "user" ? 1 : 0;
    return bManual - aManual;
  });
}

function renderPopupGlossary(isTranslating: boolean): void {
  const canShow =
    isTranslatableTabUrl(activeTabUrl) &&
    (Boolean(currentTabGlossary) || currentTabProgress?.status === "done");

  if (!canShow) {
    glossarySectionEl.hidden = true;
    return;
  }

  glossarySectionEl.hidden = false;

  const contextName = currentTabGlossary?.contextDisplayName?.trim() ?? "";
  if (contextName) {
    glossaryContextEl.textContent = contextName;
    glossaryContextEl.title = contextName;
    glossaryContextEl.hidden = false;
  } else {
    glossaryContextEl.textContent = "";
    glossaryContextEl.hidden = true;
  }

  btnGlossaryAddEl.disabled = busy || glossaryBusy;
  btnGlossaryAddSaveEl.disabled = busy || glossaryBusy;
  btnGlossaryAddCancelEl.disabled = busy || glossaryBusy;

  const sortedTerms = sortPopupTerms(currentTabGlossary?.terms ?? []);
  const visibleTerms = sortedTerms.slice(0, MAX_POPUP_TERMS);

  glossaryListEl.textContent = "";
  const fragment = document.createDocumentFragment();
  for (const item of visibleTerms) {
    const key = getPopupTermKey(item);
    const li = document.createElement("li");

    if (editingGlossaryKey === key) {
      li.className = "popup-glossary-item popup-glossary-item--editing";

      const labelRow = document.createElement("div");
      labelRow.className = "popup-glossary-source";
      labelRow.style.maxWidth = "100%";
      labelRow.textContent = item.source;

      const input = document.createElement("input");
      input.type = "text";
      input.className = "ui-input popup-glossary-input";
      input.value = item.target;
      input.setAttribute("aria-label", t("glossaryFieldTarget"));

      const actions = document.createElement("div");
      actions.className = "popup-glossary-form-actions";

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "ui-btn ui-btn--ghost popup-mini-btn";
      cancelBtn.textContent = t("actionCancel");
      cancelBtn.addEventListener("click", () => {
        editingGlossaryKey = null;
        render();
      });

      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "ui-btn ui-btn--primary popup-mini-btn";
      saveBtn.textContent = t("glossaryActionSave");
      saveBtn.disabled = glossaryBusy;

      const commit = async () => {
        const nextTarget = input.value.trim();
        if (!nextTarget) {
          input.focus();
          return;
        }
        await upsertPopupTerm({
          previousId: item.id,
          source: item.source,
          target: nextTarget
        });
      };

      saveBtn.addEventListener("click", () => {
        void commit();
      });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void commit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          editingGlossaryKey = null;
          render();
        }
      });

      actions.append(cancelBtn, saveBtn);
      li.append(labelRow, input, actions);
      queueMicrotask(() => {
        input.focus();
        input.select();
      });
    } else {
      li.className = "popup-glossary-item";

      const pair = document.createElement("div");
      pair.className = "popup-glossary-pair";

      const sourceSpan = document.createElement("span");
      sourceSpan.className = "popup-glossary-source";
      sourceSpan.textContent = item.source;
      sourceSpan.title = item.source;

      const arrow = document.createElement("span");
      arrow.className = "popup-glossary-arrow";
      arrow.textContent = "→";
      arrow.setAttribute("aria-hidden", "true");

      const targetBtn = document.createElement("button");
      targetBtn.type = "button";
      targetBtn.className =
        item.originLayer === "user"
          ? "popup-glossary-target-btn popup-glossary-target-btn--manual"
          : "popup-glossary-target-btn";
      targetBtn.textContent = item.target;
      targetBtn.title = t("glossaryClickToEditTitle");
      targetBtn.disabled = busy || glossaryBusy;
      targetBtn.addEventListener("click", () => {
        editingGlossaryKey = key;
        glossaryAddFormEl.hidden = true;
        btnGlossaryAddEl.setAttribute("aria-expanded", "false");
        render();
      });

      pair.append(sourceSpan, arrow, targetBtn);

      const rowActions = document.createElement("div");
      rowActions.className = "popup-glossary-row-actions";

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "popup-glossary-icon-btn";
      editBtn.textContent = "✎";
      editBtn.setAttribute("aria-label", t("popupGlossaryEditAria", item.source));
      editBtn.title = t("glossaryActionEdit");
      editBtn.disabled = busy || glossaryBusy;
      editBtn.addEventListener("click", () => {
        editingGlossaryKey = key;
        glossaryAddFormEl.hidden = true;
        btnGlossaryAddEl.setAttribute("aria-expanded", "false");
        render();
      });
      rowActions.appendChild(editBtn);

      if (item.id) {
        const deleteBtn = document.createElement("button");
        deleteBtn.type = "button";
        deleteBtn.className = "popup-glossary-icon-btn popup-glossary-icon-btn--danger";
        deleteBtn.textContent = "×";
        deleteBtn.setAttribute("aria-label", t("popupGlossaryDeleteAria", item.source));
        deleteBtn.title = t("glossaryActionDelete");
        deleteBtn.disabled = busy || glossaryBusy;
        deleteBtn.addEventListener("click", () => {
          void deletePopupTerm(item.id!);
        });
        rowActions.appendChild(deleteBtn);
      }

      li.append(pair, rowActions);
    }

    fragment.appendChild(li);
  }
  glossaryListEl.appendChild(fragment);
  glossaryListEl.hidden = visibleTerms.length === 0;

  glossaryDirtyEl.hidden = !glossaryDirty || isTranslating;
  btnGlossaryRetranslateEl.disabled = busy || glossaryBusy;

  const manageUrl = currentTabGlossary?.contextId
    ? `glossary.html?context=${encodeURIComponent(currentTabGlossary.contextId)}`
    : "glossary.html";
  linkGlossaryManageEl.href = manageUrl;

  const overflowCount = Math.max(0, sortedTerms.length - MAX_POPUP_TERMS);
  linkGlossaryManageEl.textContent =
    overflowCount > 0
      ? t("popupGlossaryMoreCount", String(overflowCount))
      : t("popupGlossaryManage");
}

async function refreshTabGlossary(): Promise<void> {
  if (activeTabId === null || !isTranslatableTabUrl(activeTabUrl)) {
    currentTabGlossary = null;
    return;
  }
  try {
    currentTabGlossary = await callBackground<TabGlossaryContext | null>({
      type: "GET_TAB_GLOSSARY_CONTEXT",
      tabId: activeTabId
    });
  } catch {
    // Non-fatal
  }
}

async function upsertPopupTerm(params: {
  previousId?: string;
  source: string;
  target: string;
}): Promise<boolean> {
  if (glossaryBusy || busy) return false;
  glossaryBusy = true;
  showActionError("");
  render();
  try {
    const targetLanguage =
      currentTabGlossary?.targetLanguage ?? currentSettings.targetLanguage;
    const res = await callBackground<{
      entry: { id: string; source: string; target: string; originLayer: "user" | "auto" | "pack" };
      context: { id: string; displayName: string };
    }>({
      type: "UPSERT_GLOSSARY_TERM",
      entry: {
        previousId: params.previousId,
        targetLanguage,
        contextId: currentTabGlossary?.contextId,
        contextName: currentTabGlossary?.contextDisplayName,
        source: params.source,
        target: params.target
      }
    });
    editingGlossaryKey = null;
    glossaryDirty = true;
    await refreshTabGlossary();
    if (!currentTabGlossary) {
      currentTabGlossary = {
        tabId: activeTabId ?? 0,
        url: activeTabUrl ?? "",
        domain: activeDomain,
        targetLanguage,
        contextId: res.context.id,
        contextDisplayName: res.context.displayName,
        terms: [
          {
            id: res.entry.id,
            contextId: res.context.id,
            contextDisplayName: res.context.displayName,
            source: res.entry.source,
            target: res.entry.target,
            originLayer: res.entry.originLayer
          }
        ],
        updatedAt: Date.now()
      };
    } else if (
      !currentTabGlossary.terms.some(
        (item) =>
          item.id === res.entry.id ||
          item.source.toLowerCase() === res.entry.source.toLowerCase()
      )
    ) {
      currentTabGlossary = {
        ...currentTabGlossary,
        terms: [
          {
            id: res.entry.id,
            contextId: res.context.id,
            contextDisplayName: res.context.displayName,
            source: res.entry.source,
            target: res.entry.target,
            originLayer: res.entry.originLayer
          },
          ...currentTabGlossary.terms
        ]
      };
    }
    return true;
  } catch (error) {
    showActionError(error instanceof Error ? error.message : String(error));
    return false;
  } finally {
    glossaryBusy = false;
    render();
  }
}

async function deletePopupTerm(entryId: string): Promise<void> {
  if (glossaryBusy || busy) return;
  glossaryBusy = true;
  showActionError("");
  render();
  try {
    await callBackground({
      type: "DELETE_GLOSSARY_TERMS",
      ids: [entryId]
    });
    editingGlossaryKey = null;
    glossaryDirty = true;
    await refreshTabGlossary();
    if (currentTabGlossary) {
      currentTabGlossary = {
        ...currentTabGlossary,
        terms: currentTabGlossary.terms.filter((item) => item.id !== entryId)
      };
    }
  } catch (error) {
    showActionError(error instanceof Error ? error.message : String(error));
  } finally {
    glossaryBusy = false;
    render();
  }
}

async function refreshDomainCacheInfo(): Promise<void> {
  if (!activeDomain || !isTranslatableTabUrl(activeTabUrl)) {
    currentDomainCache = null;
    return;
  }
  try {
    currentDomainCache = await callBackground<DomainCacheSummary | null>({
      type: "GET_DOMAIN_CACHE_INFO",
      domain: activeDomain
    });
  } catch {
    // Non-fatal
  }
}

async function clearCurrentSiteCache(): Promise<void> {
  if (!activeDomain || clearingSiteCache || busy) return;
  clearingSiteCache = true;
  showActionError("");
  render();
  try {
    await callBackground<ClearDomainCacheResult>({
      type: "CLEAR_DOMAIN_CACHE",
      domain: activeDomain
    });
    currentDomainCache = null;
    siteCacheCleared = true;
  } catch (error) {
    showActionError(error instanceof Error ? error.message : String(error));
  } finally {
    clearingSiteCache = false;
    render();
  }
}

async function openOptions(): Promise<void> {
  if (typeof chrome.runtime?.openOptionsPage === "function") {
    await chrome.runtime.openOptionsPage();
  } else {
    window.open("options.html", "_blank", "noopener");
  }
  window.close();
}

async function runAction(action: PopupActionId | null): Promise<void> {
  if (!action || busy) return;
  if (action === "open-options") {
    await openOptions();
    return;
  }
  if (activeTabId === null) return;

  busy = true;
  showActionError("");
  render();

  try {
    if (action === "translate") {
      siteCacheCleared = false;
      glossaryDirty = false;
      await callBackground({
        type: "TRIGGER_TAB_TRANSLATION",
        tabId: activeTabId,
        mode: "start"
      });
    } else if (action === "retranslate") {
      siteCacheCleared = false;
      glossaryDirty = false;
      await callBackground({
        type: "TRIGGER_TAB_TRANSLATION",
        tabId: activeTabId,
        mode: "restart"
      });
    } else if (action === "cancel") {
      await callBackground({
        type: "CANCEL_TAB_TRANSLATION",
        tabId: activeTabId
      });
      currentTabProgress = null;
    } else if (action === "restore") {
      await callBackground({
        type: "RESTORE_TAB_ORIGINAL",
        tabId: activeTabId
      });
      currentTabProgress = null;
    }
  } catch (error) {
    showActionError(error instanceof Error ? error.message : String(error));
  } finally {
    busy = false;
    render();
  }
}

btnPrimaryEl.addEventListener("click", () => {
  void runAction(primaryAction);
});

btnSecondaryEl.addEventListener("click", () => {
  void runAction(secondaryAction);
});

btnOpenOptionsEl.addEventListener("click", () => {
  void openOptions();
});

btnClearSiteCacheEl.addEventListener("click", () => {
  void clearCurrentSiteCache();
});

btnGlossaryAddEl.addEventListener("click", () => {
  const nextHidden = !glossaryAddFormEl.hidden;
  glossaryAddFormEl.hidden = nextHidden;
  btnGlossaryAddEl.setAttribute("aria-expanded", String(!nextHidden));
  if (!nextHidden) {
    editingGlossaryKey = null;
    render();
    glossarySourceInput.focus();
  }
});

btnGlossaryAddCancelEl.addEventListener("click", () => {
  glossaryAddFormEl.hidden = true;
  btnGlossaryAddEl.setAttribute("aria-expanded", "false");
});

glossaryAddFormEl.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    glossaryAddFormEl.hidden = true;
    btnGlossaryAddEl.setAttribute("aria-expanded", "false");
  }
});

glossaryAddFormEl.addEventListener("submit", (e) => {
  e.preventDefault();
  const source = glossarySourceInput.value.trim();
  const target = glossaryTargetInput.value.trim();
  if (!source || !target) {
    showActionError(t("glossaryValidationRequired"));
    if (!source) glossarySourceInput.focus();
    else glossaryTargetInput.focus();
    return;
  }
  void upsertPopupTerm({ source, target }).then((ok) => {
    if (ok) {
      glossarySourceInput.value = "";
      glossaryTargetInput.value = "";
      glossaryAddFormEl.hidden = true;
      btnGlossaryAddEl.setAttribute("aria-expanded", "false");
    }
  });
});

btnGlossaryRetranslateEl.addEventListener("click", () => {
  void runAction("retranslate");
});

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName === "session" && activeTabId !== null) {
    if (changes[TAB_GLOSSARY_STORAGE_KEY]) {
      void refreshTabGlossary().then(() => render());
    }
    if (changes[TAB_PROGRESS_STORAGE_KEY]) {
      const map = changes[TAB_PROGRESS_STORAGE_KEY].newValue as
        | Record<string, TabProgressState>
        | undefined;
      currentTabProgress = map?.[String(activeTabId)] ?? null;
      showActionError("");
      if (currentTabProgress?.status === "done") {
        siteCacheCleared = false;
        void Promise.all([refreshDomainCacheInfo(), refreshTabGlossary()]).then(() =>
          render()
        );
        return;
      }
      render();
      return;
    }
  }
  if (areaName === "local" && changes[SETTINGS_KEY]) {
    void getSettings().then((settings) => {
      currentSettings = settings;
      render();
    });
  }
});

async function init(): Promise<void> {
  applyI18nToDocument(document);
  try {
    const [tabs, settings] = await Promise.all([
      chrome.tabs.query({ active: true, currentWindow: true }),
      callBackground<ExtensionSettings>({ type: "GET_SETTINGS" })
    ]);
    const tab = tabs[0];
    activeTabId = typeof tab?.id === "number" ? tab.id : null;
    activeTabUrl = tab?.url;
    activeDomain = (activeTabUrl ? extractDomainFromUrl(activeTabUrl) : null) ?? "";
    currentSettings = settings;

    const tasks: Promise<unknown>[] = [];
    if (activeTabId !== null) {
      tasks.push(
        callBackground<TabProgressState | null>({
          type: "GET_TAB_PROGRESS",
          tabId: activeTabId
        }).then((progress) => {
          currentTabProgress = progress;
        })
      );
      if (isTranslatableTabUrl(activeTabUrl)) {
        tasks.push(refreshTabGlossary());
      }
    }
    if (activeDomain && isTranslatableTabUrl(activeTabUrl)) {
      tasks.push(refreshDomainCacheInfo());
    }
    await Promise.all(tasks);
  } catch (error) {
    showActionError(error instanceof Error ? error.message : String(error));
  } finally {
    render();
  }
}

void init();
