import { clampProgress } from "../shared/progress.js";
import type {
  PageTranslationState,
  TabProgressState,
  TabProgressStatus
} from "../shared/types.js";

export const TAB_PROGRESS_STORAGE_KEY = "youcanread_tab_progress_v1";

const DEFAULT_ACTION_TITLE = "YouCanRead";
const DEFAULT_INFO_AUTO_CLEAR_MS = 4000;

const BADGE_COLORS: Record<Exclude<TabProgressStatus, "idle" | "info">, string> = {
  progress: "#6366f1",
  done: "#16a34a",
  warning: "#d97706",
  error: "#dc2626"
};

export interface ActionBackend {
  setBadgeText(details: { tabId: number; text: string }): Promise<void>;
  setBadgeBackgroundColor(details: { tabId: number; color: string }): Promise<void>;
  setBadgeTextColor?(details: { tabId: number; color: string }): Promise<void>;
  setTitle(details: { tabId: number; title: string }): Promise<void>;
}

export interface SessionStorageBackend {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface TabProgressReport {
  tabId?: number;
  sessionId: string;
  status: Exclude<TabProgressStatus, "idle">;
  message: string;
  progress?: number;
  targetLanguage?: string;
  targetLanguageLabel?: string;
  pageState?: PageTranslationState;
  autoClearMs?: number;
}

export interface TabProgressTrackerOptions {
  action?: ActionBackend | null;
  storage?: SessionStorageBackend | null;
  now?: () => number;
  onStateChange?: (tabId: number, state: TabProgressState | null) => void | Promise<void>;
}

function createChromeActionBackend(): ActionBackend | null {
  if (typeof chrome === "undefined" || !chrome.action) {
    return null;
  }
  return {
    async setBadgeText(details) {
      await chrome.action.setBadgeText(details);
    },
    async setBadgeBackgroundColor(details) {
      await chrome.action.setBadgeBackgroundColor(details);
    },
    async setBadgeTextColor(details) {
      if (typeof chrome.action.setBadgeTextColor === "function") {
        await chrome.action.setBadgeTextColor(details);
      }
    },
    async setTitle(details) {
      await chrome.action.setTitle(details);
    }
  };
}

function createChromeSessionStorageBackend(): SessionStorageBackend | null {
  const session = typeof chrome !== "undefined" ? chrome.storage?.session : undefined;
  if (!session) {
    return null;
  }
  return {
    get: (key) => session.get(key),
    set: (items) => session.set(items)
  };
}

export function formatActionBadgeText(
  status: TabProgressStatus,
  progress?: number
): string {
  switch (status) {
    case "progress":
      if (typeof progress === "number" && Number.isFinite(progress)) {
        return `${clampProgress(progress)}%`;
      }
      return "…";
    case "done":
      return "✓";
    case "warning":
    case "error":
      return "!";
    case "info":
    case "idle":
      return "";
  }
}

export function formatActionTitle(status: TabProgressStatus, message?: string): string {
  const trimmed = message?.trim();
  if (status === "idle" || !trimmed) {
    return DEFAULT_ACTION_TITLE;
  }
  return `${DEFAULT_ACTION_TITLE} · ${trimmed}`;
}

export class TabProgressTracker {
  private readonly action: ActionBackend | null;
  private readonly storage: SessionStorageBackend | null;
  private readonly now: () => number;
  private readonly onStateChange?: (tabId: number, state: TabProgressState | null) => void | Promise<void>;
  private readonly statesByTab = new Map<number, TabProgressState>();
  private readonly clearTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly queues = new Map<number, Promise<void>>();
  private hydrated = false;
  private hydratePromise: Promise<void> | null = null;

  constructor(options: TabProgressTrackerOptions = {}) {
    this.action = options.action !== undefined ? options.action : createChromeActionBackend();
    this.storage =
      options.storage !== undefined ? options.storage : createChromeSessionStorageBackend();
    this.now = options.now ?? (() => Date.now());
    this.onStateChange = options.onStateChange;
  }

  private async notifyStateChange(tabId: number, state: TabProgressState | null): Promise<void> {
    if (!this.onStateChange) return;
    try {
      await this.onStateChange(tabId, state ? { ...state } : null);
    } catch {
      // Ignore state listener errors so tab tracking never stalls
    }
  }

  private async ensureHydrated(): Promise<void> {
    if (this.hydrated) return;
    if (this.hydratePromise) return this.hydratePromise;

    this.hydratePromise = (async () => {
      if (!this.storage) {
        this.hydrated = true;
        return;
      }
      try {
        const result = await this.storage.get(TAB_PROGRESS_STORAGE_KEY);
        const stored = result[TAB_PROGRESS_STORAGE_KEY];
        if (stored && typeof stored === "object" && !Array.isArray(stored)) {
          for (const [key, raw] of Object.entries(stored as Record<string, unknown>)) {
            const tabId = Number(key);
            if (!Number.isInteger(tabId) || this.statesByTab.has(tabId)) continue;
            if (isValidStoredTabState(raw, tabId)) {
              this.statesByTab.set(tabId, raw);
            }
          }
        }
      } catch {
        // Best-effort hydration from session storage
      } finally {
        this.hydrated = true;
      }
    })();

    return this.hydratePromise;
  }

  private enqueue(tabId: number, task: () => Promise<void>): Promise<void> {
    const prev = this.queues.get(tabId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    this.queues.set(tabId, next);
    void next.finally(() => {
      if (this.queues.get(tabId) === next) {
        this.queues.delete(tabId);
      }
    });
    return next;
  }

  private cancelClearTimer(tabId: number): void {
    const timer = this.clearTimers.get(tabId);
    if (timer) {
      clearTimeout(timer);
      this.clearTimers.delete(tabId);
    }
  }

  private async persistSnapshot(): Promise<void> {
    if (!this.storage) return;
    const serialized: Record<string, TabProgressState> = {};
    for (const [tabId, state] of this.statesByTab.entries()) {
      serialized[String(tabId)] = state;
    }
    try {
      await this.storage.set({ [TAB_PROGRESS_STORAGE_KEY]: serialized });
    } catch {
      // Ignore storage persistence errors
    }
  }

  private async syncActionUi(tabId: number, state: TabProgressState | null): Promise<void> {
    if (!this.action) return;
    const status: TabProgressStatus = state?.status ?? "idle";
    const text = formatActionBadgeText(status, state?.progress);
    const title = formatActionTitle(status, state?.message);

    try {
      await this.action.setBadgeText({ tabId, text });
      if (status === "progress" || status === "done" || status === "warning" || status === "error") {
        await this.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLORS[status] });
        if (this.action.setBadgeTextColor) {
          await this.action.setBadgeTextColor({ tabId, color: "#ffffff" });
        }
      }
      await this.action.setTitle({ tabId, title });
    } catch {
      // Tab may already be closed or restricted; ignore chrome.action errors
    }
  }

  async getTabState(tabId: number): Promise<TabProgressState | null> {
    await this.ensureHydrated();
    const state = this.statesByTab.get(tabId);
    return state ? { ...state } : null;
  }

  report(event: TabProgressReport): Promise<void> {
    if (typeof event.tabId !== "number") {
      return Promise.resolve();
    }
    const tabId = event.tabId;
    return this.enqueue(tabId, () => this.applyReport(tabId, event));
  }

  private async applyReport(tabId: number, event: TabProgressReport): Promise<void> {
    await this.ensureHydrated();

    const message = event.message.trim();
    if (!message) return;

    const normalizedProgress =
      typeof event.progress === "number" ? clampProgress(event.progress) : undefined;
    const existing = this.statesByTab.get(tabId);
    const resolvedPageState: PageTranslationState =
      event.pageState ??
      (event.status === "done" || event.status === "warning"
        ? "translated"
        : event.status === "progress"
          ? existing?.pageState === "translated"
            ? "translated"
            : "translating"
          : existing?.pageState === "translated"
            ? "translated"
            : "idle");

    if (
      existing &&
      event.status === "progress" &&
      existing.sessionId === event.sessionId &&
      existing.status === "progress" &&
      existing.message === message &&
      existing.progress === normalizedProgress &&
      existing.pageState === resolvedPageState
    ) {
      return;
    }

    this.cancelClearTimer(tabId);

    const nextState: TabProgressState = {
      tabId,
      sessionId: event.sessionId,
      status: event.status,
      message,
      ...(normalizedProgress !== undefined ? { progress: normalizedProgress } : {}),
      ...(event.targetLanguage || existing?.targetLanguage
        ? { targetLanguage: event.targetLanguage ?? existing?.targetLanguage }
        : {}),
      ...(event.targetLanguageLabel || existing?.targetLanguageLabel
        ? { targetLanguageLabel: event.targetLanguageLabel ?? existing?.targetLanguageLabel }
        : {}),
      pageState: resolvedPageState,
      updatedAt: this.now()
    };

    this.statesByTab.set(tabId, nextState);
    await Promise.all([
      this.syncActionUi(tabId, nextState),
      this.persistSnapshot(),
      this.notifyStateChange(tabId, nextState)
    ]);

    if (event.status === "info") {
      const delay = event.autoClearMs ?? DEFAULT_INFO_AUTO_CLEAR_MS;
      if (delay > 0) {
        const expectedSessionId = nextState.sessionId;
        const expectedUpdatedAt = nextState.updatedAt;
        const timer = setTimeout(() => {
          this.clearTimers.delete(tabId);
          void this.clearTabIfMatches(tabId, expectedSessionId, expectedUpdatedAt);
        }, delay);
        this.clearTimers.set(tabId, timer);
      }
    }
  }

  private clearTabIfMatches(
    tabId: number,
    sessionId: string,
    updatedAt: number
  ): Promise<void> {
    return this.enqueue(tabId, async () => {
      const existing = this.statesByTab.get(tabId);
      if (!existing || existing.sessionId !== sessionId || existing.updatedAt !== updatedAt) {
        return;
      }
      this.statesByTab.delete(tabId);
      await Promise.all([
        this.syncActionUi(tabId, null),
        this.persistSnapshot(),
        this.notifyStateChange(tabId, null)
      ]);
    });
  }

  clearTab(tabId?: number, sessionId?: string): Promise<void> {
    if (typeof tabId !== "number") {
      return Promise.resolve();
    }
    return this.enqueue(tabId, async () => {
      await this.ensureHydrated();
      const existing = this.statesByTab.get(tabId);
      if (sessionId && existing && existing.sessionId !== sessionId) {
        return;
      }
      this.cancelClearTimer(tabId);
      this.statesByTab.delete(tabId);
      await Promise.all([
        this.syncActionUi(tabId, null),
        this.persistSnapshot(),
        existing ? this.notifyStateChange(tabId, null) : Promise.resolve()
      ]);
    });
  }

  async clearSession(sessionId: string): Promise<void> {
    await this.ensureHydrated();
    const matchingTabs: number[] = [];
    for (const [tabId, state] of this.statesByTab.entries()) {
      if (state.sessionId === sessionId) {
        matchingTabs.push(tabId);
      }
    }
    await Promise.all(matchingTabs.map((tabId) => this.clearTab(tabId, sessionId)));
  }

  async clearAll(): Promise<void> {
    await this.ensureHydrated();
    const allTabs = Array.from(this.statesByTab.keys());
    await Promise.all(allTabs.map((tabId) => this.clearTab(tabId)));
  }
}

function isValidStoredTabState(raw: unknown, expectedTabId: number): raw is TabProgressState {
  if (!raw || typeof raw !== "object") return false;
  const candidate = raw as Partial<TabProgressState>;
  const validStatus =
    candidate.status === "progress" ||
    candidate.status === "done" ||
    candidate.status === "warning" ||
    candidate.status === "error" ||
    candidate.status === "info";
  return (
    validStatus &&
    candidate.tabId === expectedTabId &&
    typeof candidate.sessionId === "string" &&
    typeof candidate.message === "string" &&
    typeof candidate.updatedAt === "number"
  );
}
