import { describe, expect, test } from "bun:test";
import {
  formatActionBadgeText,
  TAB_PROGRESS_STORAGE_KEY,
  TabProgressTracker,
  type ActionBackend,
  type SessionStorageBackend
} from "../src/background/tabProgressTracker.js";
import {
  FaviconProgressIndicator,
  PageProgressIndicator,
  TopProgressBar
} from "../src/content/progressIndicator.js";
import {
  extractTabDisplayHost,
  isTranslatableTabUrl,
  resolvePopupViewModel
} from "../src/popup/popupView.js";
import { contextStageToProgress } from "../src/shared/progress.js";
import { DEFAULT_SETTINGS } from "../src/shared/storage.js";
import type { ExtensionSettings } from "../src/shared/types.js";

function createMockActionBackend() {
  const calls: Array<{ method: string; tabId: number; value: string }> = [];
  const badgeByTab = new Map<number, string>();
  const bgByTab = new Map<number, string>();
  const titleByTab = new Map<number, string>();

  const backend: ActionBackend = {
    async setBadgeText({ tabId, text }) {
      calls.push({ method: "setBadgeText", tabId, value: text });
      badgeByTab.set(tabId, text);
    },
    async setBadgeBackgroundColor({ tabId, color }) {
      calls.push({ method: "setBadgeBackgroundColor", tabId, value: color });
      bgByTab.set(tabId, color);
    },
    async setBadgeTextColor({ tabId, color }) {
      calls.push({ method: "setBadgeTextColor", tabId, value: color });
    },
    async setTitle({ tabId, title }) {
      calls.push({ method: "setTitle", tabId, value: title });
      titleByTab.set(tabId, title);
    }
  };

  return { backend, calls, badgeByTab, bgByTab, titleByTab };
}

function createMemorySessionStorage(): SessionStorageBackend & {
  data: Record<string, unknown>;
} {
  const data: Record<string, unknown> = {};
  return {
    data,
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

const SIGNED_IN_SETTINGS: ExtensionSettings = {
  ...DEFAULT_SETTINGS,
  auth: {
    accessToken: "ghu_test",
    provider: "copilot",
    apiBaseUrl: "https://api.githubcopilot.com",
    user: { login: "octocat", avatarUrl: "https://example.com/a.png" }
  },
  selectedModel: "gpt-4.1",
  targetLanguage: "zh-CN"
};

describe("TabProgressTracker", () => {
  test("updates per-tab badge, title, and session storage without cross-tab leakage", async () => {
    const action = createMockActionBackend();
    const storage = createMemorySessionStorage();
    const tracker = new TabProgressTracker({ action: action.backend, storage });

    await tracker.report({
      tabId: 10,
      sessionId: "s1",
      status: "progress",
      message: "翻译为简体中文 (6/12)",
      progress: 64,
      targetLanguage: "zh-CN",
      targetLanguageLabel: "简体中文"
    });

    await tracker.report({
      tabId: 20,
      sessionId: "s2",
      status: "done",
      message: "已翻译为English",
      progress: 100,
      targetLanguage: "en",
      targetLanguageLabel: "English"
    });

    expect(action.badgeByTab.get(10)).toBe("64%");
    expect(action.bgByTab.get(10)).toBe("#6366f1");
    expect(action.titleByTab.get(10)).toBe("YouCanRead · 翻译为简体中文 (6/12)");

    expect(action.badgeByTab.get(20)).toBe("✓");
    expect(action.bgByTab.get(20)).toBe("#16a34a");
    expect(action.titleByTab.get(20)).toBe("YouCanRead · 已翻译为English");

    // Clearing tab 10 must leave tab 20 intact
    await tracker.clearTab(10);
    expect(action.badgeByTab.get(10)).toBe("");
    expect(action.titleByTab.get(10)).toBe("YouCanRead");
    expect(await tracker.getTabState(10)).toBeNull();
    expect((await tracker.getTabState(20))?.status).toBe("done");
    expect(action.badgeByTab.get(20)).toBe("✓");
  });

  test("deduplicates identical consecutive progress updates", async () => {
    const action = createMockActionBackend();
    const storage = createMemorySessionStorage();
    const tracker = new TabProgressTracker({ action: action.backend, storage });

    await tracker.report({
      tabId: 5,
      sessionId: "s1",
      status: "progress",
      message: "翻译中 (1/4)",
      progress: 45
    });
    const callCountAfterFirst = action.calls.length;

    await tracker.report({
      tabId: 5,
      sessionId: "s1",
      status: "progress",
      message: "翻译中 (1/4)",
      progress: 45
    });
    expect(action.calls.length).toBe(callCountAfterFirst);
  });

  test("hydrates persisted tab state across service worker restarts", async () => {
    const action = createMockActionBackend();
    const storage = createMemorySessionStorage();
    const tracker1 = new TabProgressTracker({ action: action.backend, storage });

    await tracker1.report({
      tabId: 42,
      sessionId: "s42",
      status: "warning",
      message: "已翻译 8/10（2 处未译出）",
      progress: 100,
      targetLanguage: "zh-CN",
      targetLanguageLabel: "简体中文"
    });

    expect(storage.data[TAB_PROGRESS_STORAGE_KEY]).toBeDefined();

    // Fresh instance simulates MV3 Service Worker cold restart
    const tracker2 = new TabProgressTracker({ action: action.backend, storage });
    const restored = await tracker2.getTabState(42);
    expect(restored?.status).toBe("warning");
    expect(restored?.message).toBe("已翻译 8/10（2 处未译出）");
    expect(restored?.targetLanguageLabel).toBe("简体中文");
  });

  test("clearSession only clears matching session and auto-clears info notices", async () => {
    const action = createMockActionBackend();
    const storage = createMemorySessionStorage();
    const tracker = new TabProgressTracker({ action: action.backend, storage });

    await tracker.report({
      tabId: 1,
      sessionId: "sess-a",
      status: "progress",
      message: "正在分析…",
      progress: 10
    });
    await tracker.report({
      tabId: 2,
      sessionId: "sess-b",
      status: "done",
      message: "已翻译为简体中文",
      progress: 100
    });

    await tracker.clearSession("sess-a");
    expect(await tracker.getTabState(1)).toBeNull();
    expect((await tracker.getTabState(2))?.status).toBe("done");

    await tracker.report({
      tabId: 3,
      sessionId: "sess-info",
      status: "info",
      message: "当前页面无需翻译",
      autoClearMs: 25
    });
    expect(action.badgeByTab.get(3)).toBe("");
    expect((await tracker.getTabState(3))?.status).toBe("info");

    await new Promise((r) => setTimeout(r, 60));
    expect(await tracker.getTabState(3)).toBeNull();
    expect(action.titleByTab.get(3)).toBe("YouCanRead");
  });

  test("formats badge text and context stage progress cleanly", () => {
    expect(formatActionBadgeText("progress", 47.6)).toBe("48%");
    expect(formatActionBadgeText("progress")).toBe("…");
    expect(formatActionBadgeText("done")).toBe("✓");
    expect(formatActionBadgeText("warning")).toBe("!");
    expect(formatActionBadgeText("error")).toBe("!");
    expect(formatActionBadgeText("info")).toBe("");
    expect(formatActionBadgeText("idle")).toBe("");

    expect(contextStageToProgress("analyzing")).toBeLessThan(contextStageToProgress("searching"));
    expect(contextStageToProgress("searching")).toBeLessThan(contextStageToProgress("refining"));
  });
});

class FakeElement {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly children: FakeElement[] = [];
  readonly attrs = new Map<string, string>();
  readonly style: Record<string, string> = {};
  readonly classList: {
    add: (cls: string) => void;
    remove: (cls: string) => void;
    toggle: (cls: string, force?: boolean) => void;
    contains: (cls: string) => boolean;
  };
  private classes = new Set<string>();
  parentNode: FakeElement | null = null;
  textContent = "";

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    this.classList = {
      add: (cls) => {
        this.classes.add(cls);
      },
      remove: (cls) => {
        this.classes.delete(cls);
      },
      toggle: (cls, force) => {
        if (force === true) this.classes.add(cls);
        else if (force === false) this.classes.delete(cls);
        else if (this.classes.has(cls)) this.classes.delete(cls);
        else this.classes.add(cls);
      },
      contains: (cls) => this.classes.has(cls)
    };
  }

  get isConnected(): boolean {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.tagName === "HTML") return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get nextSibling(): FakeElement | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    if (idx < 0 || idx + 1 >= this.parentNode.children.length) return null;
    return this.parentNode.children[idx + 1] ?? null;
  }

  get rel(): string {
    return this.attrs.get("rel") ?? "";
  }
  set rel(v: string) {
    this.attrs.set("rel", v);
  }

  get type(): string {
    return this.attrs.get("type") ?? "";
  }
  set type(v: string) {
    this.attrs.set("type", v);
  }

  get href(): string {
    return this.attrs.get("href") ?? "";
  }
  set href(v: string) {
    this.attrs.set("href", v);
  }

  set className(v: string) {
    this.classes = new Set(v.split(/\s+/).filter(Boolean));
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  appendChild(child: FakeElement): FakeElement {
    child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: FakeElement, ref: FakeElement | null): FakeElement {
    child.remove();
    child.parentNode = this;
    if (!ref) {
      this.children.push(child);
      return child;
    }
    const idx = this.children.indexOf(ref);
    if (idx < 0) {
      this.children.push(child);
    } else {
      this.children.splice(idx, 0, child);
    }
    return child;
  }

  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const child of node.children) {
        if (matchesFakeSelector(child, selector)) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesFakeSelector(el: FakeElement, selector: string): boolean {
  if (selector === "link") return el.tagName === "LINK";
  if (selector === '[data-youcanread-ui="true"]') {
    return el.getAttribute("data-youcanread-ui") === "true";
  }
  if (selector === 'link[data-youcanread-ui="true"]') {
    return el.tagName === "LINK" && el.getAttribute("data-youcanread-ui") === "true";
  }
  const hrefMatch = selector.match(/^link\[href="(.+)"\]$/);
  if (hrefMatch) {
    return el.tagName === "LINK" && el.getAttribute("href") === hrefMatch[1];
  }
  return false;
}

function createFakeDocument(url = "https://example.com/article") {
  const html = new FakeElement("html");
  const head = new FakeElement("head");
  const body = new FakeElement("body");
  html.appendChild(head);
  html.appendChild(body);

  const listeners = new Map<string, Set<() => void>>();
  let visibilityState: DocumentVisibilityState = "visible";

  const doc = {
    documentElement: html,
    head,
    body,
    baseURI: url,
    location: { href: url },
    get visibilityState(): DocumentVisibilityState {
      return visibilityState;
    },
    setVisibility(next: DocumentVisibilityState) {
      visibilityState = next;
    },
    createElement(tag: string) {
      return new FakeElement(tag);
    },
    querySelector(selector: string) {
      if (selector === "head") return head;
      return html.querySelector(selector);
    },
    addEventListener(event: string, fn: () => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
    },
    removeEventListener(event: string, fn: () => void) {
      listeners.get(event)?.delete(fn);
    },
    dispatch(event: string) {
      for (const fn of listeners.get(event) ?? []) {
        fn();
      }
    }
  };

  return { doc: doc as unknown as Document, control: doc, head, html, body };
}

describe("PageProgressIndicator (TopProgressBar + FaviconProgressIndicator)", () => {
  test("TopProgressBar mounts marked host on documentElement, switches state classes, and removes on reset", () => {
    const { doc, html } = createFakeDocument();
    const bar = new TopProgressBar(doc);

    bar.update({ status: "progress", progress: 42 });
    const host = html.querySelector('[data-youcanread-ui="true"]');
    expect(host).not.toBeNull();
    expect(host?.getAttribute("aria-hidden")).toBe("true");
    const fill = host?.children[0]?.children[0];
    expect(fill?.classList.contains("fill--progress")).toBe(true);
    expect(fill?.style.background).toContain("linear-gradient");

    bar.update({ status: "done", progress: 100 });
    expect(fill?.classList.contains("fill--done")).toBe(true);
    expect(fill?.classList.contains("fill--progress")).toBe(false);

    bar.reset();
    expect(html.querySelector('[data-youcanread-ui="true"]')).toBeNull();
  });

  test("FaviconProgressIndicator animates phase during progress and stops cleanly on done/reset", async () => {
    const { doc, head } = createFakeDocument();
    const siteIcon = new FakeElement("link");
    siteIcon.rel = "icon";
    siteIcon.href = "/site.ico";
    head.appendChild(siteIcon);

    const renderedPhases: number[] = [];
    const favicon = new FaviconProgressIndicator(doc, {
      frameIntervalMs: 12,
      renderer: (req) => {
        if (req.kind === "progress") {
          renderedPhases.push(req.phase ?? 0);
        }
        return `data:image/png;base64,${req.kind}:${req.progress}:${(req.phase ?? 0).toFixed(2)}`;
      }
    });

    favicon.update({ status: "progress", progress: 40 });
    await new Promise((r) => setTimeout(r, 55));

    const uniquePhases = new Set(renderedPhases);
    expect(uniquePhases.size).toBeGreaterThanOrEqual(2);

    // Terminal state stops animation timer cleanly
    favicon.update({ status: "done", progress: 100 });
    const countAfterDone = renderedPhases.length;
    await new Promise((r) => setTimeout(r, 40));
    expect(renderedPhases.length).toBe(countAfterDone);

    favicon.reset();
    expect(head.querySelector('link[href="/site.ico"]')).not.toBeNull();
  });

  test("FaviconProgressIndicator snapshots, replaces, and restores multiple icon links in exact order", () => {
    const { doc, head } = createFakeDocument();
    const meta = new FakeElement("meta");
    const linkA = new FakeElement("link");
    linkA.rel = "shortcut icon";
    linkA.href = "/a.ico";
    const linkB = new FakeElement("link");
    linkB.rel = "icon";
    linkB.type = "image/svg+xml";
    linkB.href = "/b.svg";
    const title = new FakeElement("title");
    head.appendChild(meta);
    head.appendChild(linkA);
    head.appendChild(linkB);
    head.appendChild(title);

    const renderedKeys: string[] = [];
    const favicon = new FaviconProgressIndicator(doc, (req) => {
      const key = `${req.kind}:${req.progress}`;
      renderedKeys.push(key);
      return `data:image/png;base64,${key}`;
    });

    favicon.update({ status: "progress", progress: 25 });
    const activeLinks = head.querySelectorAll("link");
    expect(activeLinks.length).toBe(1);
    expect(activeLinks[0]?.getAttribute("data-youcanread-ui")).toBe("true");
    expect(activeLinks[0]?.href).toBe("data:image/png;base64,progress:26");

    // Quantized identical step should reuse cached icon without re-rendering
    favicon.update({ status: "progress", progress: 26 });
    expect(renderedKeys.length).toBe(1);

    // Restore original icon links in exact original order before <title>
    favicon.reset();
    const restoredLinks = head.querySelectorAll("link");
    expect(restoredLinks.length).toBe(2);
    expect(restoredLinks[0]?.href).toBe("/a.ico");
    expect(restoredLinks[1]?.href).toBe("/b.svg");
    expect(restoredLinks[1]?.nextSibling?.tagName).toBe("TITLE");
  });

  test("FaviconProgressIndicator keeps completion checkmark while tab is hidden until visible again", async () => {
    const { doc, control, head } = createFakeDocument();
    const siteIcon = new FakeElement("link");
    siteIcon.rel = "icon";
    siteIcon.href = "/site.ico";
    head.appendChild(siteIcon);

    control.setVisibility("hidden");
    const favicon = new FaviconProgressIndicator(doc, (req) => `data:image/png;base64,${req.kind}`);

    favicon.update({ status: "progress", progress: 50 });
    favicon.update({ status: "done", progress: 100 });

    const managedDuringHidden = head.querySelector('link[data-youcanread-ui="true"]');
    expect(managedDuringHidden?.href).toBe("data:image/png;base64,done");
    expect(head.querySelector('link[href="/site.ico"]')).toBeNull();

    // Still hidden: checkmark remains
    await new Promise((r) => setTimeout(r, 30));
    expect(head.querySelector('link[data-youcanread-ui="true"]')).not.toBeNull();

    // Switch back to tab -> visibilitychange schedules restoration; reset cleans up immediately
    control.setVisibility("visible");
    control.dispatch("visibilitychange");
    favicon.reset();
    expect(head.querySelector('link[href="/site.ico"]')).not.toBeNull();
  });

  test("FaviconProgressIndicator falls back to /favicon.ico when page originally had no icon link", () => {
    const { doc, head } = createFakeDocument("https://docs.example.org/guide");
    head.appendChild(new FakeElement("title"));
    const favicon = new FaviconProgressIndicator(doc, (req) => `data:image/png;base64,${req.kind}`);

    favicon.update({ status: "progress", progress: 20 });
    expect(head.querySelector('link[data-youcanread-ui="true"]')?.href).toBe(
      "data:image/png;base64,progress"
    );

    favicon.reset();
    const fallbackLink = head.querySelector('link[data-youcanread-ui="true"]');
    expect(fallbackLink?.href).toBe("https://docs.example.org/favicon.ico");
  });

  test("PageProgressIndicator no-ops inside subframes", () => {
    const { doc, html, head } = createFakeDocument();
    const frameIcon = new FakeElement("link");
    frameIcon.rel = "icon";
    frameIcon.href = "/frame.ico";
    head.appendChild(frameIcon);

    const indicator = new PageProgressIndicator({
      doc,
      isTopFrame: () => false,
      faviconRenderer: () => "data:image/png;base64,x"
    });

    indicator.update({ status: "progress", progress: 50 });
    expect(html.querySelector('[data-youcanread-ui="true"]')).toBeNull();
    expect(head.querySelector('link[href="/frame.ico"]')).not.toBeNull();
  });
});

describe("Popup view model", () => {
  test("classifies supported vs restricted tab URLs accurately", () => {
    expect(isTranslatableTabUrl("https://github.com/Sneezry/YouCanRead")).toBe(true);
    expect(isTranslatableTabUrl("file:///C:/docs/index.html")).toBe(true);
    expect(isTranslatableTabUrl("chrome://extensions/")).toBe(false);
    expect(isTranslatableTabUrl("edge://settings/")).toBe(false);
    expect(isTranslatableTabUrl("https://chromewebstore.google.com/detail/abc")).toBe(false);
    expect(isTranslatableTabUrl("https://chrome.google.com/webstore/detail/abc")).toBe(false);
    expect(isTranslatableTabUrl("https://microsoftedge.microsoft.com/addons/detail/abc")).toBe(
      false
    );
    expect(extractTabDisplayHost("https://developer.mozilla.org/en-US/")).toBe(
      "developer.mozilla.org"
    );
    expect(extractTabDisplayHost("file:///tmp/a.html")).toBe("Local file");
  });

  test("resolves every tab status to the exact minimal action set", () => {
    const unauth = resolvePopupViewModel({
      tabUrl: "https://github.com",
      settings: DEFAULT_SETTINGS,
      tabProgress: null
    });
    expect(unauth.phase).toBe("unauthenticated");
    expect(unauth.primaryButton?.id).toBe("open-options");

    const unsupported = resolvePopupViewModel({
      tabUrl: "chrome://settings",
      settings: SIGNED_IN_SETTINGS,
      tabProgress: null
    });
    expect(unsupported.phase).toBe("unsupported");
    expect(unsupported.primaryButton).toBeNull();
    expect(unsupported.secondaryButton).toBeNull();

    const idle = resolvePopupViewModel({
      tabUrl: "https://example.com/post",
      settings: SIGNED_IN_SETTINGS,
      tabProgress: null
    });
    expect(idle.phase).toBe("idle");
    expect(idle.host).toBe("example.com");
    expect(idle.primaryButton).toEqual({
      id: "translate",
      label: "Translate to Simplified Chinese",
      tone: "primary"
    });

    const translating = resolvePopupViewModel({
      tabUrl: "https://example.com/post",
      settings: SIGNED_IN_SETTINGS,
      tabProgress: {
        tabId: 1,
        sessionId: "s1",
        status: "progress",
        message: "Checking proper noun translations",
        progress: 18,
        updatedAt: Date.now()
      }
    });
    expect(translating.phase).toBe("progress");
    expect(translating.title).toBe("Translating");
    expect(translating.message).toBe("Checking proper noun translations");
    expect(translating.progress).toBe(18);
    expect(translating.secondaryButton?.id).toBe("cancel");
    expect(translating.primaryButton).toBeNull();

    const done = resolvePopupViewModel({
      tabUrl: "https://example.com/post",
      settings: SIGNED_IN_SETTINGS,
      tabProgress: {
        tabId: 1,
        sessionId: "s1",
        status: "done",
        message: "Translated to Simplified Chinese",
        progress: 100,
        targetLanguageLabel: "Simplified Chinese",
        updatedAt: Date.now()
      }
    });
    expect(done.phase).toBe("done");
    expect(done.message).toBe("");
    expect(done.primaryButton).toBeNull();
    expect(done.secondaryButton?.id).toBe("restore");

    const doneAfterClear = resolvePopupViewModel({
      tabUrl: "https://example.com/post",
      settings: SIGNED_IN_SETTINGS,
      tabProgress: {
        tabId: 1,
        sessionId: "s1",
        status: "done",
        message: "Translated to Simplified Chinese",
        progress: 100,
        targetLanguageLabel: "Simplified Chinese",
        updatedAt: Date.now()
      },
      siteCacheCleared: true
    });
    expect(doneAfterClear.phase).toBe("done");
    expect(doneAfterClear.primaryButton?.id).toBe("retranslate");
    expect(doneAfterClear.secondaryButton?.id).toBe("restore");

    const warning = resolvePopupViewModel({
      tabUrl: "https://example.com/post",
      settings: SIGNED_IN_SETTINGS,
      tabProgress: {
        tabId: 1,
        sessionId: "s1",
        status: "warning",
        message: "Some content could not be translated",
        progress: 100,
        updatedAt: Date.now()
      }
    });
    expect(warning.phase).toBe("warning");
    expect(warning.title).toBe("Partially translated");
    expect(warning.primaryButton?.id).toBe("retranslate");
    expect(warning.secondaryButton?.id).toBe("restore");

    const authErr = resolvePopupViewModel({
      tabUrl: "https://example.com/post",
      settings: SIGNED_IN_SETTINGS,
      tabProgress: {
        tabId: 1,
        sessionId: "s1",
        status: "error",
        message: "Please select a model in extension settings first",
        updatedAt: Date.now()
      }
    });
    expect(authErr.phase).toBe("error");
    expect(authErr.primaryButton?.id).toBe("open-options");
    expect(authErr.secondaryButton?.id).toBe("translate");
  });
});
