import { afterEach, describe, expect, test } from "bun:test";
import {
  CONTEXT_MENU_ID,
  ContextMenuController,
  resolveContextMenuMode,
  resolveContextMenuTitle,
  type ContextMenuBackend
} from "../src/background/contextMenuController.js";
import {
  TabProgressTracker,
  type SessionStorageBackend
} from "../src/background/tabProgressTracker.js";
import { setLocaleOverride } from "../src/shared/i18n.js";
import type { TabProgressState } from "../src/shared/types.js";

afterEach(() => {
  setLocaleOverride(null);
});

function createMockMenuBackend(options?: { updateMissingOnce?: boolean }) {
  const operations: Array<{ op: "recreate" | "update"; id: string; title: string }> = [];
  let currentTitle: string | null = null;
  let missingOnce = options?.updateMissingOnce ?? false;

  const backend: ContextMenuBackend = {
    async recreate(id, title) {
      operations.push({ op: "recreate", id, title });
      currentTitle = title;
    },
    async update(id, title) {
      operations.push({ op: "update", id, title });
      if (missingOnce) {
        missingOnce = false;
        return false;
      }
      currentTitle = title;
      return true;
    }
  };

  return {
    backend,
    operations,
    get currentTitle() {
      return currentTitle;
    }
  };
}

function createMemorySessionStorage(): SessionStorageBackend {
  const data: Record<string, unknown> = {};
  return {
    async get(key: string) {
      return key in data ? { [key]: structuredClone(data[key]) } : {};
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) {
        data[k] = structuredClone(v);
      }
    }
  };
}

describe("resolveContextMenuMode & resolveContextMenuTitle", () => {
  test("maps untranslated, translating, and translated tab states across locales", () => {
    setLocaleOverride("zh_CN");
    expect(resolveContextMenuMode(null)).toBe("translate");
    expect(resolveContextMenuTitle("zh-CN", null)).toBe("YouCanRead：翻译为简体中文");

    const infoState: TabProgressState = {
      tabId: 1,
      sessionId: "s1",
      status: "info",
      message: "当前页面无需翻译",
      pageState: "idle",
      updatedAt: 1
    };
    expect(resolveContextMenuMode(infoState)).toBe("translate");
    expect(resolveContextMenuTitle("zh-CN", infoState)).toBe("YouCanRead：翻译为简体中文");

    const initialErrorState: TabProgressState = {
      tabId: 1,
      sessionId: "s1",
      status: "error",
      message: "网络错误",
      pageState: "idle",
      updatedAt: 2
    };
    expect(resolveContextMenuMode(initialErrorState)).toBe("translate");

    const translatingState: TabProgressState = {
      tabId: 1,
      sessionId: "s1",
      status: "progress",
      message: "正在翻译",
      progress: 40,
      pageState: "translating",
      updatedAt: 3
    };
    expect(resolveContextMenuMode(translatingState)).toBe("cancel");
    expect(resolveContextMenuTitle("zh-CN", translatingState)).toBe("YouCanRead：取消翻译");

    const doneState: TabProgressState = {
      tabId: 1,
      sessionId: "s1",
      status: "done",
      message: "已翻译为简体中文",
      progress: 100,
      pageState: "translated",
      updatedAt: 4
    };
    expect(resolveContextMenuMode(doneState)).toBe("view-original");
    expect(resolveContextMenuTitle("zh-CN", doneState)).toBe("YouCanRead：查看原文");

    const lazyProgressOnTranslatedPage: TabProgressState = {
      tabId: 1,
      sessionId: "s1:lazy:1",
      status: "progress",
      message: "正在翻译更多内容",
      progress: 50,
      pageState: "translated",
      updatedAt: 5
    };
    expect(resolveContextMenuMode(lazyProgressOnTranslatedPage)).toBe("view-original");
    expect(resolveContextMenuTitle("zh-CN", lazyProgressOnTranslatedPage)).toBe("YouCanRead：查看原文");

    setLocaleOverride("en");
    expect(resolveContextMenuTitle("en", doneState)).toBe("YouCanRead: View original");
    expect(resolveContextMenuTitle("en", translatingState)).toBe("YouCanRead: Cancel translation");
    expect(resolveContextMenuTitle("ja", null)).toBe("YouCanRead: Translate to Japanese");

    setLocaleOverride("zh_TW");
    expect(resolveContextMenuTitle("zh-TW", doneState)).toBe("YouCanRead：檢視原文");
    expect(resolveContextMenuTitle("zh-TW", translatingState)).toBe("YouCanRead：取消翻譯");
  });
});

describe("ContextMenuController", () => {
  test("updates title through translate -> cancel -> view original -> restore lifecycle", async () => {
    setLocaleOverride("zh_CN");
    const menu = createMockMenuBackend();
    let targetLanguage = "zh-CN";
    let activeTabId: number | null = 10;

    let controller!: ContextMenuController;
    const tracker = new TabProgressTracker({
      action: null,
      storage: createMemorySessionStorage(),
      onStateChange: (tabId) => controller.syncForTab(tabId)
    });

    controller = new ContextMenuController({
      menu: menu.backend,
      getTargetLanguage: async () => targetLanguage,
      getTabState: (tabId) => tracker.getTabState(tabId),
      queryActiveTabId: async () => activeTabId
    });

    await controller.initialize();
    expect(menu.currentTitle).toBe("YouCanRead：翻译为简体中文");
    expect(menu.operations.at(-1)).toEqual({
      op: "recreate",
      id: CONTEXT_MENU_ID,
      title: "YouCanRead：翻译为简体中文"
    });

    // Initial translation starts -> Cancel translation
    await tracker.report({
      tabId: 10,
      sessionId: "s1",
      status: "progress",
      message: "正在理解页面内容",
      progress: 12,
      pageState: "translating"
    });
    expect(menu.currentTitle).toBe("YouCanRead：取消翻译");

    // Repeated progress updates do not spam contextMenus.update
    const opsAfterProgressStart = menu.operations.length;
    await tracker.report({
      tabId: 10,
      sessionId: "s1",
      status: "progress",
      message: "翻译为简体中文",
      progress: 65,
      pageState: "translating"
    });
    expect(menu.operations.length).toBe(opsAfterProgressStart);

    // Translation completes -> View original
    await tracker.report({
      tabId: 10,
      sessionId: "s1",
      status: "done",
      message: "已翻译为简体中文",
      progress: 100,
      pageState: "translated"
    });
    expect(menu.currentTitle).toBe("YouCanRead：查看原文");

    // Lazy scroll translation on an already-translated tab keeps View original
    await tracker.report({
      tabId: 10,
      sessionId: "s1:lazy:1",
      status: "progress",
      message: "翻译更多内容",
      progress: 50,
      pageState: "translated"
    });
    expect(menu.currentTitle).toBe("YouCanRead：查看原文");

    // Restoring original clears tab progress -> back to Translate to ...
    await tracker.clearTab(10);
    expect(menu.currentTitle).toBe("YouCanRead：翻译为简体中文");

    // Changing target language updates untranslated tab menu
    targetLanguage = "ja";
    await controller.syncForActiveTab();
    expect(menu.currentTitle).toBe("YouCanRead：翻译为日语");
  });

  test("isolates active tab from background tab updates and syncs across tab/window switches", async () => {
    setLocaleOverride("zh_CN");
    const menu = createMockMenuBackend();
    let targetLanguage = "zh-CN";
    const activeByWindow = new Map<number, number>([
      [1, 100],
      [2, 200]
    ]);
    let focusedWindowId = 1;

    let controller!: ContextMenuController;
    const tracker = new TabProgressTracker({
      action: null,
      storage: createMemorySessionStorage(),
      onStateChange: (tabId) => controller.syncForTab(tabId)
    });

    controller = new ContextMenuController({
      menu: menu.backend,
      getTargetLanguage: async () => targetLanguage,
      getTabState: (tabId) => tracker.getTabState(tabId),
      queryActiveTabId: async (windowId) =>
        activeByWindow.get(windowId ?? focusedWindowId) ?? null
    });

    await controller.initialize();
    expect(menu.currentTitle).toBe("YouCanRead：翻译为简体中文");

    // Background tab 200 finishes translating while tab 100 is active -> menu stays untranslated
    await tracker.report({
      tabId: 200,
      sessionId: "s200",
      status: "done",
      message: "已翻译为简体中文",
      progress: 100,
      pageState: "translated"
    });
    expect(menu.currentTitle).toBe("YouCanRead：翻译为简体中文");

    // Switching focus to window 2 (active tab 200) -> menu becomes View original
    focusedWindowId = 2;
    await controller.syncForActiveTab(2);
    expect(menu.currentTitle).toBe("YouCanRead：查看原文");

    // Changing target language while viewing translated tab 200 preserves View original
    targetLanguage = "en";
    await controller.syncForActiveTab();
    expect(menu.currentTitle).toBe("YouCanRead：查看原文");

    // Switching back to tab 100 shows Translate to English
    focusedWindowId = 1;
    await controller.syncForActivatedTab(100);
    expect(menu.currentTitle).toBe("YouCanRead：翻译为英语");
  });

  test("recreates menu item automatically when chrome.contextMenus.update reports missing item", async () => {
    setLocaleOverride("en");
    const menu = createMockMenuBackend({ updateMissingOnce: true });
    const tracker = new TabProgressTracker({
      action: null,
      storage: createMemorySessionStorage()
    });
    const controller = new ContextMenuController({
      menu: menu.backend,
      getTargetLanguage: async () => "en",
      getTabState: (tabId) => tracker.getTabState(tabId),
      queryActiveTabId: async () => 7
    });

    await tracker.report({
      tabId: 7,
      sessionId: "s7",
      status: "done",
      message: "Translated to English",
      progress: 100,
      pageState: "translated"
    });

    await controller.syncForTab(7);
    expect(menu.currentTitle).toBe("YouCanRead: View original");
    expect(menu.operations.map((entry) => entry.op)).toEqual(["update", "recreate"]);
  });
});
