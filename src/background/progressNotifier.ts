import { clampProgress, computeTranslationProgress, contextStageToProgress } from "../shared/progress.js";
import type { ProgressNotificationKind } from "../shared/types.js";

export { clampProgress, computeTranslationProgress, contextStageToProgress };

export interface NotificationCreateOptions {
  type: "basic" | "progress";
  iconUrl: string;
  title: string;
  message: string;
  progress?: number;
  silent?: boolean;
}

export interface NotificationUpdateOptions {
  type?: "basic" | "progress";
  iconUrl?: string;
  title?: string;
  message?: string;
  progress?: number;
  silent?: boolean;
}

export interface NotificationsBackend {
  create(notificationId: string, options: NotificationCreateOptions): Promise<void>;
  update(notificationId: string, options: NotificationUpdateOptions): Promise<boolean>;
  clear(notificationId: string): Promise<void>;
}

export interface ProgressNotificationEvent {
  tabId?: number;
  sessionId: string;
  kind: ProgressNotificationKind;
  title?: string;
  message: string;
  progress?: number;
  autoClearMs?: number;
}

interface ActiveNotificationState {
  sessionId: string;
  type: "basic" | "progress";
  title: string;
  message: string;
  progress?: number;
  dismissedByUser: boolean;
  clearTimer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_TITLE = "YouCanRead";
const DEFAULT_ERROR_TITLE = "YouCanRead · 翻译出错";
const DONE_AUTO_CLEAR_MS = 3000;
const WARNING_AUTO_CLEAR_MS = 5000;
const INFO_AUTO_CLEAR_MS = 2500;
const ERROR_AUTO_CLEAR_MS = 6000;

function getDefaultIconUrl(): string {
  try {
    if (typeof chrome !== "undefined" && chrome.runtime?.getURL) {
      return chrome.runtime.getURL("icons/icon-128.png");
    }
  } catch {
    // Fallback below
  }
  return "icons/icon-128.png";
}

function createChromeNotificationsBackend(): NotificationsBackend | null {
  if (typeof chrome === "undefined" || !chrome.notifications) {
    return null;
  }
  return {
    create(notificationId, options) {
      return new Promise<void>((resolve) => {
        chrome.notifications.create(
          notificationId,
          options as chrome.notifications.NotificationCreateOptions,
          () => {
            void chrome.runtime.lastError;
            resolve();
          }
        );
      });
    },
    update(notificationId, options) {
      return new Promise<boolean>((resolve) => {
        chrome.notifications.update(
          notificationId,
          options as chrome.notifications.NotificationOptions,
          (wasUpdated) => {
            void chrome.runtime.lastError;
            resolve(Boolean(wasUpdated));
          }
        );
      });
    },
    clear(notificationId) {
      return new Promise<void>((resolve) => {
        chrome.notifications.clear(notificationId, () => {
          void chrome.runtime.lastError;
          resolve();
        });
      });
    }
  };
}

export class ProgressNotifier {
  private readonly backend: NotificationsBackend | null;
  private readonly iconUrl: string;
  private readonly isEnabledFn: () => Promise<boolean>;
  private readonly activeById = new Map<string, ActiveNotificationState>();
  private readonly queues = new Map<string, Promise<void>>();

  constructor(options: {
    isEnabled: () => Promise<boolean>;
    backend?: NotificationsBackend | null;
    iconUrl?: string;
  }) {
    this.isEnabledFn = options.isEnabled;
    this.backend =
      options.backend !== undefined ? options.backend : createChromeNotificationsBackend();
    this.iconUrl = options.iconUrl ?? getDefaultIconUrl();
  }

  getNotificationId(tabId?: number): string {
    return typeof tabId === "number" ? `ycr-tab-${tabId}` : "ycr-global";
  }

  private enqueue(notificationId: string, task: () => Promise<void>): Promise<void> {
    const prev = this.queues.get(notificationId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    this.queues.set(notificationId, next);
    void next.finally(() => {
      if (this.queues.get(notificationId) === next) {
        this.queues.delete(notificationId);
      }
    });
    return next;
  }

  report(event: ProgressNotificationEvent): Promise<void> {
    const notificationId = this.getNotificationId(event.tabId);
    return this.enqueue(notificationId, () => this.applyReport(notificationId, event));
  }

  private async applyReport(
    notificationId: string,
    event: ProgressNotificationEvent
  ): Promise<void> {
    if (!this.backend) return;
    const enabled = await this.isEnabledFn();
    if (!enabled) return;

    const existing = this.activeById.get(notificationId);

    // If the user explicitly dismissed this session's progress notification,
    // don't keep re-opening it for the same session.
    if (existing && existing.sessionId === event.sessionId && existing.dismissedByUser) {
      return;
    }

    const useProgressBar =
      event.kind === "progress" || event.kind === "done" || event.kind === "warning";
    const targetType: "basic" | "progress" = useProgressBar ? "progress" : "basic";
    const title =
      event.title || (event.kind === "error" ? DEFAULT_ERROR_TITLE : DEFAULT_TITLE);
    const message = event.message.trim();
    if (!message) return;

    const progress = useProgressBar
      ? event.kind === "done" || event.kind === "warning"
        ? 100
        : clampProgress(event.progress ?? 0)
      : undefined;

    // Deduplicate identical consecutive emissions for the same active notification
    if (
      existing &&
      !existing.dismissedByUser &&
      existing.sessionId === event.sessionId &&
      existing.type === targetType &&
      existing.title === title &&
      existing.message === message &&
      existing.progress === progress
    ) {
      this.scheduleAutoClearIfNeeded(notificationId, existing, event);
      return;
    }

    if (existing?.clearTimer) {
      clearTimeout(existing.clearTimer);
      existing.clearTimer = null;
    }

    const payload: NotificationCreateOptions = {
      type: targetType,
      iconUrl: this.iconUrl,
      title,
      message,
      silent: event.kind !== "error"
    };
    if (targetType === "progress" && progress !== undefined) {
      payload.progress = progress;
    }

    if (existing && existing.type === targetType && !existing.dismissedByUser) {
      const updated = await this.backend.update(notificationId, payload);
      if (!updated) {
        await this.backend.create(notificationId, payload);
      }
    } else {
      // Switching notification type (e.g., progress -> basic) is safest via clear + create
      if (existing) {
        await this.backend.clear(notificationId);
      }
      await this.backend.create(notificationId, payload);
    }

    const state: ActiveNotificationState = {
      sessionId: event.sessionId,
      type: targetType,
      title,
      message,
      progress,
      dismissedByUser: false,
      clearTimer: null
    };
    this.activeById.set(notificationId, state);
    this.scheduleAutoClearIfNeeded(notificationId, state, event);
  }

  handleClosed(notificationId: string, byUser: boolean): void {
    const existing = this.activeById.get(notificationId);
    if (!existing) return;
    if (existing.clearTimer) {
      clearTimeout(existing.clearTimer);
      existing.clearTimer = null;
    }
    if (byUser) {
      existing.dismissedByUser = true;
    } else {
      this.activeById.delete(notificationId);
    }
  }

  clearTab(tabId?: number, onlyIfSessionId?: string): Promise<void> {
    const notificationId = this.getNotificationId(tabId);
    return this.enqueue(notificationId, async () => {
      const existing = this.activeById.get(notificationId);
      if (onlyIfSessionId && existing && existing.sessionId !== onlyIfSessionId) {
        return;
      }
      if (existing?.clearTimer) {
        clearTimeout(existing.clearTimer);
      }
      this.activeById.delete(notificationId);
      if (this.backend) {
        await this.backend.clear(notificationId);
      }
    });
  }

  async clearSession(sessionId: string): Promise<void> {
    const ids = new Set<string>([...this.activeById.keys(), ...this.queues.keys()]);
    await Promise.all(
      Array.from(ids).map((notificationId) =>
        this.enqueue(notificationId, async () => {
          const state = this.activeById.get(notificationId);
          if (!state || state.sessionId !== sessionId) return;
          if (state.clearTimer) clearTimeout(state.clearTimer);
          this.activeById.delete(notificationId);
          if (this.backend) {
            await this.backend.clear(notificationId);
          }
        })
      )
    );
  }

  async clearAll(): Promise<void> {
    const ids = new Set<string>([...this.activeById.keys(), ...this.queues.keys()]);
    await Promise.all(
      Array.from(ids).map((notificationId) =>
        this.enqueue(notificationId, async () => {
          const state = this.activeById.get(notificationId);
          if (state?.clearTimer) clearTimeout(state.clearTimer);
          this.activeById.delete(notificationId);
          if (this.backend) {
            await this.backend.clear(notificationId);
          }
        })
      )
    );
  }

  private scheduleAutoClearIfNeeded(
    notificationId: string,
    state: ActiveNotificationState,
    event: ProgressNotificationEvent
  ): void {
    if (state.clearTimer) {
      clearTimeout(state.clearTimer);
      state.clearTimer = null;
    }

    let delayMs: number | undefined = event.autoClearMs;
    if (delayMs === undefined) {
      if (event.kind === "done") delayMs = DONE_AUTO_CLEAR_MS;
      else if (event.kind === "warning") delayMs = WARNING_AUTO_CLEAR_MS;
      else if (event.kind === "info") delayMs = INFO_AUTO_CLEAR_MS;
      else if (event.kind === "error") delayMs = ERROR_AUTO_CLEAR_MS;
    }

    if (typeof delayMs === "number" && delayMs > 0) {
      const targetSession = state.sessionId;
      state.clearTimer = setTimeout(() => {
        void this.clearTabByIdIfSame(notificationId, targetSession);
      }, delayMs);
    }
  }

  private clearTabByIdIfSame(notificationId: string, sessionId: string): Promise<void> {
    return this.enqueue(notificationId, async () => {
      const existing = this.activeById.get(notificationId);
      if (!existing || existing.sessionId !== sessionId) return;
      this.activeById.delete(notificationId);
      if (this.backend) {
        await this.backend.clear(notificationId);
      }
    });
  }
}
