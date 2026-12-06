import {
  formatContextMenuCancelTitle,
  formatContextMenuTitle,
  formatContextMenuViewOriginalTitle
} from "../shared/languages.js";
import type { TabProgressState } from "../shared/types.js";

export const CONTEXT_MENU_ID = "youcanread-translate-page";

const CONTEXT_MENU_CONTEXTS: chrome.contextMenus.ContextType[] = [
  "page",
  "selection",
  "link",
  "image",
  "frame"
];

export type ContextMenuMode = "translate" | "cancel" | "view-original";

export interface ContextMenuBackend {
  recreate(
    id: string,
    title: string,
    contexts: chrome.contextMenus.ContextType[]
  ): Promise<void>;
  update(id: string, title: string): Promise<boolean>;
}

export interface ContextMenuControllerOptions {
  menu?: ContextMenuBackend | null;
  getTargetLanguage: () => Promise<string>;
  getTabState: (tabId: number) => Promise<TabProgressState | null>;
  queryActiveTabId?: (windowId?: number) => Promise<number | null>;
}

export function resolveContextMenuMode(tabState: TabProgressState | null): ContextMenuMode {
  if (!tabState) return "translate";
  if (tabState.pageState === "translated") {
    return "view-original";
  }
  if (tabState.status === "done" || tabState.status === "warning") {
    return "view-original";
  }
  if (tabState.status === "progress") {
    return "cancel";
  }
  return "translate";
}

export function resolveContextMenuTitle(
  targetLanguage: string,
  tabState: TabProgressState | null
): string {
  const mode = resolveContextMenuMode(tabState);
  if (mode === "view-original") {
    return formatContextMenuViewOriginalTitle();
  }
  if (mode === "cancel") {
    return formatContextMenuCancelTitle();
  }
  return formatContextMenuTitle(targetLanguage);
}

function createChromeContextMenuBackend(): ContextMenuBackend | null {
  if (typeof chrome === "undefined" || !chrome.contextMenus) {
    return null;
  }
  return {
    recreate(id, title, contexts) {
      return new Promise<void>((resolve) => {
        chrome.contextMenus.removeAll(() => {
          void chrome.runtime.lastError;
          chrome.contextMenus.create({ id, title, contexts }, () => {
            void chrome.runtime.lastError;
            resolve();
          });
        });
      });
    },
    update(id, title) {
      return new Promise<boolean>((resolve) => {
        chrome.contextMenus.update(id, { title }, () => {
          if (chrome.runtime.lastError) {
            resolve(false);
          } else {
            resolve(true);
          }
        });
      });
    }
  };
}

async function defaultQueryActiveTabId(windowId?: number): Promise<number | null> {
  if (typeof chrome === "undefined" || !chrome.tabs?.query) {
    return null;
  }
  try {
    const queryInfo: chrome.tabs.QueryInfo =
      typeof windowId === "number"
        ? { active: true, windowId }
        : { active: true, lastFocusedWindow: true };
    const tabs = await chrome.tabs.query(queryInfo);
    const activeTab = tabs[0];
    if (typeof activeTab?.id === "number") {
      return activeTab.id;
    }
    if (typeof windowId !== "number") {
      const fallbackTabs = await chrome.tabs.query({ active: true, currentWindow: true });
      return typeof fallbackTabs[0]?.id === "number" ? fallbackTabs[0].id : null;
    }
    return null;
  } catch {
    return null;
  }
}

export class ContextMenuController {
  private readonly menu: ContextMenuBackend | null;
  private readonly getTargetLanguage: () => Promise<string>;
  private readonly getTabState: (tabId: number) => Promise<TabProgressState | null>;
  private readonly queryActiveTabId: (windowId?: number) => Promise<number | null>;
  private queue: Promise<void> = Promise.resolve();
  private activeSyncSeq = 0;
  private lastAppliedTitle: string | null = null;

  constructor(options: ContextMenuControllerOptions) {
    this.menu = options.menu !== undefined ? options.menu : createChromeContextMenuBackend();
    this.getTargetLanguage = options.getTargetLanguage;
    this.getTabState = options.getTabState;
    this.queryActiveTabId = options.queryActiveTabId ?? defaultQueryActiveTabId;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.queue.catch(() => {}).then(task);
    this.queue = next;
    return next;
  }

  private async computeTitleForTab(tabId: number | null): Promise<string> {
    const [targetLanguage, tabState] = await Promise.all([
      this.getTargetLanguage(),
      typeof tabId === "number" ? this.getTabState(tabId) : Promise.resolve(null)
    ]);
    return resolveContextMenuTitle(targetLanguage, tabState);
  }

  private async applyTitle(title: string): Promise<void> {
    if (!this.menu) return;
    if (title === this.lastAppliedTitle) return;
    const updated = await this.menu.update(CONTEXT_MENU_ID, title);
    if (!updated) {
      await this.menu.recreate(CONTEXT_MENU_ID, title, CONTEXT_MENU_CONTEXTS);
    }
    this.lastAppliedTitle = title;
  }

  initialize(): Promise<void> {
    this.activeSyncSeq++;
    return this.enqueue(async () => {
      if (!this.menu) return;
      const activeTabId = await this.queryActiveTabId();
      const title = await this.computeTitleForTab(activeTabId);
      await this.menu.recreate(CONTEXT_MENU_ID, title, CONTEXT_MENU_CONTEXTS);
      this.lastAppliedTitle = title;
    });
  }

  syncForActiveTab(windowId?: number): Promise<void> {
    const seq = ++this.activeSyncSeq;
    return this.enqueue(async () => {
      if (!this.menu || seq !== this.activeSyncSeq) return;
      const activeTabId = await this.queryActiveTabId(windowId);
      if (seq !== this.activeSyncSeq) return;
      const title = await this.computeTitleForTab(activeTabId);
      if (seq !== this.activeSyncSeq) return;
      await this.applyTitle(title);
    });
  }

  syncForActivatedTab(tabId: number): Promise<void> {
    const seq = ++this.activeSyncSeq;
    return this.enqueue(async () => {
      if (!this.menu || seq !== this.activeSyncSeq) return;
      const focusedActiveTabId = await this.queryActiveTabId();
      if (seq !== this.activeSyncSeq) return;
      const resolvedTabId = focusedActiveTabId ?? tabId;
      const title = await this.computeTitleForTab(resolvedTabId);
      if (seq !== this.activeSyncSeq) return;
      await this.applyTitle(title);
    });
  }

  syncForTab(tabId: number): Promise<void> {
    return this.enqueue(async () => {
      if (!this.menu) return;
      const activeTabId = await this.queryActiveTabId();
      if (activeTabId !== tabId) return;
      const title = await this.computeTitleForTab(tabId);
      await this.applyTitle(title);
    });
  }
}
