import { TAB_PROGRESS_STORAGE_KEY } from "../background/tabProgressTracker.js";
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
  TabProgressState
} from "../shared/types.js";
import { extractDomainFromUrl, normalizeCacheDomain } from "../shared/urlRoute.js";
import {
  isTranslatableTabUrl,
  resolvePopupViewModel,
  type PopupActionId,
  type PopupButtonSpec
} from "./popupView.js";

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

let activeTabId: number | null = null;
let activeTabUrl: string | undefined = undefined;
let activeDomain = "";
let currentSettings: ExtensionSettings = {
  ...DEFAULT_SETTINGS,
  targetLanguage: resolveDefaultTargetLanguage()
};
let currentTabProgress: TabProgressState | null = null;
let currentDomainCache: DomainCacheSummary | null = null;
let siteCacheCleared = false;
let clearingSiteCache = false;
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
      await callBackground({
        type: "TRIGGER_TAB_TRANSLATION",
        tabId: activeTabId,
        mode: "start"
      });
    } else if (action === "retranslate") {
      siteCacheCleared = false;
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

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName === "session" && changes[TAB_PROGRESS_STORAGE_KEY] && activeTabId !== null) {
    const map = changes[TAB_PROGRESS_STORAGE_KEY].newValue as
      | Record<string, TabProgressState>
      | undefined;
    currentTabProgress = map?.[String(activeTabId)] ?? null;
    showActionError("");
    if (currentTabProgress?.status === "done") {
      siteCacheCleared = false;
      void refreshDomainCacheInfo().then(() => render());
      return;
    }
    render();
    return;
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
