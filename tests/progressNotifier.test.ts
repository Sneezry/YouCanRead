import { describe, expect, it } from "bun:test";
import {
  ProgressNotifier,
  type NotificationCreateOptions,
  type NotificationUpdateOptions,
  type NotificationsBackend
} from "../src/background/progressNotifier.js";
import {
  clampProgress,
  computeTranslationProgress,
  contextStageToProgress
} from "../src/shared/progress.js";
import { DEFAULT_SETTINGS } from "../src/shared/storage.js";

interface RecordedCall {
  op: "create" | "update" | "clear";
  id: string;
  options?: NotificationCreateOptions | NotificationUpdateOptions;
}

function createFakeBackend(options?: { updateResult?: boolean }) {
  const calls: RecordedCall[] = [];
  let updateResult = options?.updateResult ?? true;
  const backend: NotificationsBackend = {
    async create(id, opts) {
      calls.push({ op: "create", id, options: opts });
    },
    async update(id, opts) {
      calls.push({ op: "update", id, options: opts });
      return updateResult;
    },
    async clear(id) {
      calls.push({ op: "clear", id });
    }
  };
  return {
    backend,
    calls,
    setUpdateResult(value: boolean) {
      updateResult = value;
    }
  };
}

describe("Chrome native progress notifications", () => {
  it("defaults enableNotifications to false in ExtensionSettings", () => {
    expect(DEFAULT_SETTINGS.enableNotifications).toBe(false);
  });

  it("clamps and maps progress stages to integer 0..100 values", () => {
    expect(clampProgress(-5)).toBe(0);
    expect(clampProgress(42.6)).toBe(43);
    expect(clampProgress(140)).toBe(100);
    expect(clampProgress(Number.NaN)).toBe(0);

    expect(contextStageToProgress("analyzing")).toBe(10);
    expect(contextStageToProgress("searching")).toBe(18);
    expect(contextStageToProgress("refining")).toBe(26);

    expect(computeTranslationProgress(0, 10, "initial")).toBe(30);
    expect(computeTranslationProgress(5, 10, "initial")).toBe(64);
    expect(computeTranslationProgress(10, 10, "initial")).toBe(98);

    expect(computeTranslationProgress(0, 10, "incremental")).toBe(5);
    expect(computeTranslationProgress(10, 10, "incremental")).toBe(98);
  });

  it("emits nothing when notifications are disabled (default OFF)", async () => {
    const fake = createFakeBackend();
    const notifier = new ProgressNotifier({
      isEnabled: async () => false,
      backend: fake.backend,
      iconUrl: "chrome-extension://test/icons/icon-128.png"
    });

    await notifier.report({
      tabId: 7,
      sessionId: "s1",
      kind: "progress",
      message: "通读页面上下文与专有名词…",
      progress: 10
    });
    await notifier.report({
      tabId: 7,
      sessionId: "s1",
      kind: "done",
      message: "已翻译为简体中文",
      progress: 100
    });

    expect(fake.calls).toHaveLength(0);
  });

  it("creates a native type:'progress' notification and updates it in place across stages", async () => {
    const fake = createFakeBackend();
    const notifier = new ProgressNotifier({
      isEnabled: async () => true,
      backend: fake.backend,
      iconUrl: "chrome-extension://test/icons/icon-128.png"
    });

    await notifier.report({
      tabId: 12,
      sessionId: "s1",
      kind: "progress",
      message: "通读页面上下文与专有名词…",
      progress: 10.4
    });

    await notifier.report({
      tabId: 12,
      sessionId: "s1",
      kind: "progress",
      message: "翻译为简体中文 (4/10)",
      progress: 57.2
    });

    // Duplicate payload should be deduped
    await notifier.report({
      tabId: 12,
      sessionId: "s1",
      kind: "progress",
      message: "翻译为简体中文 (4/10)",
      progress: 57
    });

    await notifier.report({
      tabId: 12,
      sessionId: "s1",
      kind: "done",
      message: "已翻译为简体中文",
      autoClearMs: 0
    });

    expect(fake.calls).toEqual([
      {
        op: "create",
        id: "ycr-tab-12",
        options: {
          type: "progress",
          iconUrl: "chrome-extension://test/icons/icon-128.png",
          title: "YouCanRead",
          message: "通读页面上下文与专有名词…",
          progress: 10,
          silent: true
        }
      },
      {
        op: "update",
        id: "ycr-tab-12",
        options: {
          type: "progress",
          iconUrl: "chrome-extension://test/icons/icon-128.png",
          title: "YouCanRead",
          message: "翻译为简体中文 (4/10)",
          progress: 57,
          silent: true
        }
      },
      {
        op: "update",
        id: "ycr-tab-12",
        options: {
          type: "progress",
          iconUrl: "chrome-extension://test/icons/icon-128.png",
          title: "YouCanRead",
          message: "已翻译为简体中文",
          progress: 100,
          silent: true
        }
      }
    ]);
  });

  it("clears before creating when switching between progress and basic notification types", async () => {
    const fake = createFakeBackend();
    const notifier = new ProgressNotifier({
      isEnabled: async () => true,
      backend: fake.backend,
      iconUrl: "chrome-extension://test/icons/icon-128.png"
    });

    await notifier.report({
      tabId: 3,
      sessionId: "s1",
      kind: "progress",
      message: "正在翻译…",
      progress: 40
    });

    await notifier.report({
      tabId: 3,
      sessionId: "s1:error",
      kind: "error",
      message: "网络请求超时",
      autoClearMs: 0
    });

    expect(fake.calls.map((c) => `${c.op}:${c.options?.type ?? ""}`)).toEqual([
      "create:progress",
      "clear:",
      "create:basic"
    ]);
    expect(fake.calls[2]?.options).toEqual({
      type: "basic",
      iconUrl: "chrome-extension://test/icons/icon-128.png",
      title: "YouCanRead · 翻译出错",
      message: "网络请求超时",
      silent: false
    });
  });

  it("respects user dismissal for the same session and resumes on a new session", async () => {
    const fake = createFakeBackend();
    const notifier = new ProgressNotifier({
      isEnabled: async () => true,
      backend: fake.backend,
      iconUrl: "chrome-extension://test/icons/icon-128.png"
    });

    await notifier.report({
      tabId: 9,
      sessionId: "s1",
      kind: "progress",
      message: "分析上下文…",
      progress: 10
    });
    notifier.handleClosed("ycr-tab-9", true);

    // Same session updates must not re-pop after user closed the toast
    await notifier.report({
      tabId: 9,
      sessionId: "s1",
      kind: "progress",
      message: "翻译中 (3/10)",
      progress: 50
    });
    expect(fake.calls).toHaveLength(1);

    // A new session on the same tab creates a fresh notification
    await notifier.report({
      tabId: 9,
      sessionId: "s2",
      kind: "progress",
      message: "页面已切换，重新理解上下文…",
      progress: 8
    });
    expect(fake.calls.map((c) => c.op)).toEqual(["create", "clear", "create"]);
  });

  it("auto-clears completed notifications and supports clearing all when disabled", async () => {
    const fake = createFakeBackend();
    const notifier = new ProgressNotifier({
      isEnabled: async () => true,
      backend: fake.backend,
      iconUrl: "chrome-extension://test/icons/icon-128.png"
    });

    await notifier.report({
      tabId: 21,
      sessionId: "s1",
      kind: "done",
      message: "已翻译为简体中文",
      autoClearMs: 25
    });

    await new Promise((r) => setTimeout(r, 60));
    expect(fake.calls.map((c) => c.op)).toEqual(["create", "clear"]);

    // Recreate on two tabs and clearAll (e.g. user toggles option OFF)
    await notifier.report({
      tabId: 21,
      sessionId: "s2",
      kind: "progress",
      message: "翻译中…",
      progress: 35
    });
    await notifier.report({
      tabId: 22,
      sessionId: "s3",
      kind: "progress",
      message: "翻译中…",
      progress: 60
    });
    await notifier.clearAll();

    const clearedIds = fake.calls.filter((c) => c.op === "clear").map((c) => c.id);
    expect(clearedIds).toContain("ycr-tab-21");
    expect(clearedIds).toContain("ycr-tab-22");
  });
});
