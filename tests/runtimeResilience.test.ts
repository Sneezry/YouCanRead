import { afterEach, describe, expect, it } from "bun:test";
import {
  DYNAMIC_MAX_BLOCKS_PER_ROUTE,
  DYNAMIC_MAX_CHARS_PER_ROUTE,
  PageTranslationController,
  partitionBlocksForViewport
} from "../src/content/pageController.js";
import type { ExtractedTextBlock } from "../src/content/domExtractor.js";
import {
  BackgroundTransportError,
  classifyTransportError,
  KEEPALIVE_PORT_NAME,
  sendRuntimeMessage,
  ServiceWorkerKeepalive
} from "../src/shared/runtimeMessaging.js";
import type { BackgroundRequest, TranslationBrief } from "../src/shared/types.js";

const origChrome = (globalThis as any).chrome;
const origMutationObserver = (globalThis as any).MutationObserver;
const origIntersectionObserver = (globalThis as any).IntersectionObserver;
const origWindow = (globalThis as any).window;
const origDocument = (globalThis as any).document;
const origLocation = (globalThis as any).location;

afterEach(() => {
  (globalThis as any).chrome = origChrome;
  (globalThis as any).MutationObserver = origMutationObserver;
  (globalThis as any).IntersectionObserver = origIntersectionObserver;
  (globalThis as any).window = origWindow;
  (globalThis as any).document = origDocument;
  (globalThis as any).location = origLocation;
});

function createFakePort(name: string) {
  const disconnectListeners: Array<() => void> = [];
  const messageListeners: Array<(msg: any) => void> = [];
  const posted: any[] = [];
  let disconnected = false;

  const port = {
    name,
    posted,
    get isDisconnected() {
      return disconnected;
    },
    postMessage(msg: any) {
      if (disconnected) throw new Error("Attempting to use a disconnected port object");
      posted.push(msg);
    },
    disconnect() {
      disconnected = true;
    },
    triggerRemoteDisconnect() {
      disconnected = true;
      for (const fn of [...disconnectListeners]) fn();
    },
    onMessage: {
      addListener(fn: (msg: any) => void) {
        messageListeners.push(fn);
      },
      removeListener(fn: (msg: any) => void) {
        const idx = messageListeners.indexOf(fn);
        if (idx >= 0) messageListeners.splice(idx, 1);
      }
    },
    onDisconnect: {
      addListener(fn: () => void) {
        disconnectListeners.push(fn);
      },
      removeListener(fn: () => void) {
        const idx = disconnectListeners.indexOf(fn);
        if (idx >= 0) disconnectListeners.splice(idx, 1);
      }
    }
  };
  return port;
}

describe("runtimeMessaging transport resilience", () => {
  it("classifies context invalidation, disconnect, and non-transport errors accurately", () => {
    expect(classifyTransportError(new Error("Extension context invalidated."))?.code).toBe(
      "context_invalidated"
    );
    expect(
      classifyTransportError(
        new Error("Could not establish connection. Receiving end does not exist.")
      )?.code
    ).toBe("disconnected");
    expect(
      classifyTransportError(
        new Error("The message port closed before a response was received.")
      )?.code
    ).toBe("disconnected");
    expect(classifyTransportError(new Error("random failure"))).toBeNull();
  });

  it("retries transient SW disconnect with a keepalive wake poke and succeeds", async () => {
    let attempts = 0;
    let wakeConnects = 0;

    (globalThis as any).chrome = {
      runtime: {
        id: "test-ext-id",
        connect(info?: { name?: string }) {
          if (info?.name === KEEPALIVE_PORT_NAME) wakeConnects++;
          return createFakePort(info?.name ?? "");
        },
        async sendMessage() {
          attempts++;
          if (attempts < 3) {
            throw new Error("Could not establish connection. Receiving end does not exist.");
          }
          return { ok: true, data: { value: 42 } };
        }
      }
    };

    const res = await sendRuntimeMessage<{ value: number }>(
      { type: "GET_SETTINGS" },
      { retries: 2, baseDelayMs: 5, timeoutMs: 200 }
    );
    expect(res).toEqual({ value: 42 });
    expect(attempts).toBe(3);
    expect(wakeConnects).toBe(2);
  });

  it("fails fast without retrying when extension context is invalidated", async () => {
    let attempts = 0;
    (globalThis as any).chrome = {
      runtime: {
        id: undefined,
        async sendMessage() {
          attempts++;
          return { ok: true, data: {} };
        }
      }
    };

    let caught: unknown;
    try {
      await sendRuntimeMessage({ type: "GET_SETTINGS" }, { retries: 2, baseDelayMs: 5 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BackgroundTransportError);
    expect((caught as BackgroundTransportError).code).toBe("context_invalidated");
    expect(attempts).toBe(0);
  });

  it("times out a hung zombie-SW promise without double-sending TRANSLATE_BATCH", async () => {
    let batchCalls = 0;
    let settingsCalls = 0;
    (globalThis as any).chrome = {
      runtime: {
        id: "test-ext-id",
        connect: (info?: { name?: string }) => createFakePort(info?.name ?? ""),
        sendMessage(req: { type: string }) {
          if (req.type === "TRANSLATE_BATCH") {
            batchCalls++;
          } else {
            settingsCalls++;
          }
          return new Promise(() => {
            // Never resolves — simulates Chrome wedged/zombie SW
          });
        }
      }
    };

    // LLM batch call must NOT retry on timeout (avoid duplicate billing)
    let batchErr: unknown;
    try {
      await sendRuntimeMessage(
        {
          type: "TRANSLATE_BATCH",
          payload: {
            sessionId: "s1",
            targetLanguage: "zh-CN",
            brief: {
              summary: "",
              domain: "",
              tone: "",
              glossary: [],
              styleGuide: ""
            },
            items: []
          }
        },
        { timeoutMs: 25, retries: 2, baseDelayMs: 5 }
      );
    } catch (err) {
      batchErr = err;
    }
    expect(batchErr).toBeInstanceOf(BackgroundTransportError);
    expect((batchErr as BackgroundTransportError).code).toBe("timeout");
    expect(batchCalls).toBe(1);

    // Fast metadata call retries on timeout
    let settingsErr: unknown;
    try {
      await sendRuntimeMessage(
        { type: "GET_SETTINGS" },
        { timeoutMs: 20, retries: 1, baseDelayMs: 5 }
      );
    } catch (err) {
      settingsErr = err;
    }
    expect(settingsErr).toBeInstanceOf(BackgroundTransportError);
    expect((settingsErr as BackgroundTransportError).code).toBe("timeout");
    expect(settingsCalls).toBe(2);
  });

  it("throws plain Error (not BackgroundTransportError) for application-level errors", async () => {
    let attempts = 0;
    (globalThis as any).chrome = {
      runtime: {
        id: "test-ext-id",
        async sendMessage() {
          attempts++;
          return { ok: false, error: "模型返回格式错误" };
        }
      }
    };

    let caught: unknown;
    try {
      await sendRuntimeMessage({ type: "GET_SETTINGS" }, { retries: 2, baseDelayMs: 5 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(BackgroundTransportError);
    expect((caught as Error).message).toBe("模型返回格式错误");
    expect(attempts).toBe(1);
  });
});

describe("ServiceWorkerKeepalive port lifecycle", () => {
  it("pings periodically, reconnects on remote disconnect, and stops cleanly", async () => {
    const ports: Array<ReturnType<typeof createFakePort>> = [];
    (globalThis as any).chrome = {
      runtime: {
        id: "test-ext-id",
        sendMessage: async () => ({ ok: true }),
        connect(info?: { name?: string }) {
          const p = createFakePort(info?.name ?? "");
          ports.push(p);
          return p;
        }
      }
    };

    const keepalive = new ServiceWorkerKeepalive({
      pingIntervalMs: 15,
      initialReconnectDelayMs: 10,
      maxReconnectDelayMs: 25
    });

    keepalive.start();
    expect(ports.length).toBe(1);
    expect(ports[0]!.name).toBe(KEEPALIVE_PORT_NAME);

    await new Promise((r) => setTimeout(r, 40));
    expect(ports[0]!.posted.length).toBeGreaterThanOrEqual(2);
    expect(ports[0]!.posted[0]).toEqual({ type: "ping" });

    // Simulate SW recycling -> remote port disconnects -> auto-reconnects
    ports[0]!.triggerRemoteDisconnect();
    await new Promise((r) => setTimeout(r, 35));
    expect(ports.length).toBe(2);

    // Stop permanently -> disconnects and does NOT reconnect
    keepalive.stop();
    expect(ports[1]!.isDisconnected).toBe(true);
    await new Promise((r) => setTimeout(r, 35));
    expect(ports.length).toBe(2);
  });
});

describe("PageTranslationController", () => {
  function setupMinimalDom(opts: {
    sendMessage: (req: BackgroundRequest) => Promise<any>;
    visibilityState?: DocumentVisibilityState;
  }) {
    const observerInstances: Array<{
      observed: Node[];
      disconnected: boolean;
      observe(target: Node): void;
      disconnect(): void;
    }> = [];

    class FakeMutationObserver {
      observed: Node[] = [];
      disconnected = false;
      constructor(public cb: any) {
        observerInstances.push(this);
      }
      observe(target: Node) {
        this.observed.push(target);
      }
      disconnect() {
        this.disconnected = true;
      }
    }

    const fakeWindow: any = {
      innerHeight: 900,
      scrollY: 0,
      addEventListener() {},
      removeEventListener() {},
      location: { href: "https://www.reddit.com/r/SipsTea/", origin: "https://www.reddit.com" }
    };
    fakeWindow.top = fakeWindow;

    (globalThis as any).window = fakeWindow;
    (globalThis as any).location = fakeWindow.location;
    (globalThis as any).document = {
      visibilityState: opts.visibilityState ?? "visible",
      title: "SipsTea",
      body: { nodeType: 1, isConnected: true },
      documentElement: { nodeType: 1, isConnected: true, lang: "en" },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {}
    };
    (globalThis as any).MutationObserver = FakeMutationObserver;
    (globalThis as any).IntersectionObserver = undefined;
    (globalThis as any).chrome = {
      runtime: {
        id: "test-ext-id",
        connect: (info?: { name?: string }) => createFakePort(info?.name ?? ""),
        sendMessage: opts.sendMessage
      }
    };

    return { observerInstances };
  }

  const brief: TranslationBrief = {
    summary: "Test",
    domain: "general",
    tone: "neutral",
    glossary: [],
    styleGuide: ""
  };

  function makeFakeBlock(id: string, text: string): ExtractedTextBlock {
    const textNode = {
      nodeType: 3,
      nodeValue: text,
      parentElement: null,
      isConnected: true,
      getRootNode: () => document
    } as unknown as Text;
    const container = {
      nodeType: 1,
      tagName: "P",
      id: "",
      classList: [],
      children: [],
      childNodes: [textNode],
      parentElement: null,
      isConnected: true,
      contains: (node: Node) => node === textNode,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ top: 100, bottom: 130, width: 300, height: 30 })
    } as unknown as Element;
    return {
      id,
      container,
      nodes: [textNode],
      serializedText: text,
      plainText: text,
      role: "paragraph",
      hasSlots: false,
      slotCount: 1,
      contextHint: ""
    };
  }

  it("dispatches the initial and later batches without waiting for a hidden tab to become visible", async () => {
    const dispatched: string[][] = [];
    setupMinimalDom({
      visibilityState: "hidden",
      sendMessage: async (request) => {
        if (request.type === "TRANSLATE_BATCH") {
          const ids = request.payload.items.map((item) => item.id);
          dispatched.push(ids);
          return { ok: true, data: Object.fromEntries(ids.map((id) => [id, `译文 ${id}`])) };
        }
        return { ok: true, data: {} };
      }
    });

    const controller = new PageTranslationController() as any;
    const blocks = Array.from({ length: 12 }, (_, i) =>
      makeFakeBlock(`b${i}`, `This paragraph describes topic ${String.fromCharCode(65 + i)}.`)
    );
    await controller.processBlocks(blocks, "hidden-session", "zh-CN", brief, controller.runToken);

    expect(dispatched).toEqual([blocks.slice(0, 10).map((b) => b.id), ["b10", "b11"]]);
    expect(blocks[11]!.nodes[0]!.nodeValue).toBe("译文 b11");
  });

  it("waits for queued work before sounding and sounds again when later work is complete", async () => {
    const reports: Extract<BackgroundRequest, { type: "REPORT_TAB_PROGRESS" }>[] = [];
    const indicatorStatuses: string[] = [];
    let markBatchStarted!: () => void;
    let releaseBatch!: () => void;
    const batchStarted = new Promise<void>((resolve) => { markBatchStarted = resolve; });
    const batchHeld = new Promise<void>((resolve) => { releaseBatch = resolve; });

    setupMinimalDom({
      visibilityState: "hidden",
      sendMessage: async (request) => {
        if (request.type === "REPORT_TAB_PROGRESS") reports.push(request);
        if (request.type === "TRANSLATE_BATCH") {
          markBatchStarted();
          await batchHeld;
          return {
            ok: true,
            data: Object.fromEntries(request.payload.items.map((item) => [item.id, "译文"]))
          };
        }
        return { ok: true, data: {} };
      }
    });

    const controller = new PageTranslationController() as any;
    controller.progressIndicator.update = (update: { status: string }) => {
      indicatorStatuses.push(update.status);
    };
    controller.overlay.addBlocks = () => {};
    controller.overlay.complete = () => {};
    controller.state = "translated";
    controller.activeLanguage = "zh-CN";
    controller.activeSessionId = "hidden-session";
    controller.activeBrief = brief;
    const deferred = makeFakeBlock("deferred", "Far-offscreen content awaiting a scroll.");
    controller.deferredByContainer.set(deferred.container, [deferred]);
    controller.pendingLazyBlocks.add(makeFakeBlock("first", "First requested section."));
    controller.recordCompletion("hidden-session");
    expect(reports).toEqual([]);
    expect(indicatorStatuses).toEqual([]);

    const lazyPass = controller.flushLazyBlocks();
    try {
      await batchStarted;
      controller.recordCompletion("overlapping-pass", "statusPartialFailure");
      expect(reports.every((report) => report.status === "progress")).toBe(true);
      expect(indicatorStatuses).not.toContain("done");
      expect(indicatorStatuses).not.toContain("warning");
    } finally {
      releaseBatch();
      await lazyPass;
    }

    const completions = () => reports.filter((report) => report.status !== "progress");
    expect(completions()).toHaveLength(1);
    expect(completions()[0]).toMatchObject({ status: "warning", playCompletionSound: true });
    expect(indicatorStatuses.at(-1)).toBe("warning");

    controller.pendingLazyBlocks.add(makeFakeBlock("later", "Another section after scrolling."));
    await controller.flushLazyBlocks();
    expect(completions()).toHaveLength(2);
    expect(completions()[1]).toMatchObject({ status: "done", playCompletionSound: true });
    expect(indicatorStatuses.at(-1)).toBe("done");
  });

  it("does not request a completion sound for a dynamic budget warning alone", async () => {
    const reports: Extract<BackgroundRequest, { type: "REPORT_TAB_PROGRESS" }>[] = [];
    setupMinimalDom({
      sendMessage: async (request) => {
        if (request.type === "REPORT_TAB_PROGRESS") reports.push(request);
        return { ok: true };
      }
    });

    const controller = new PageTranslationController() as any;
    controller.progressIndicator.update = () => {};
    controller.overlay.complete = () => {};
    controller.state = "translated";
    controller.activeLanguage = "zh-CN";
    controller.activeSessionId = "budget-session";
    controller.dynamicBlocksUsed = DYNAMIC_MAX_BLOCKS_PER_ROUTE;
    controller.pendingDynamicRoots.add(makeFakeBlock("over-budget", "Untranslated content.").container);

    await controller.flushDynamicTranslations();

    expect(reports).toHaveLength(1);
    expect(reports[0]?.status).toBe("warning");
    expect(reports[0]?.playCompletionSound).toBeUndefined();
  });

  it("contains synchronous extension invalidation while sending completion and clearing the page", async () => {
    const signals: BackgroundRequest["type"][] = [];
    setupMinimalDom({
      sendMessage: (request) => {
        signals.push(request.type);
        throw new Error("Extension context invalidated.");
      }
    });
    const controller = new PageTranslationController() as any;
    controller.progressIndicator.update = () => {};
    controller.overlay.complete = () => {};
    controller.state = "translated";
    controller.activeSessionId = "old-session";

    expect(() => controller.recordCompletion("old-session")).not.toThrow();
    expect(() => controller.cancelActiveSession()).not.toThrow();
    expect(() => controller.restoreAll()).not.toThrow();
    await Bun.sleep(0);
    expect(signals).toEqual(["REPORT_TAB_PROGRESS", "ABORT_SESSION", "CLEAR_TAB_PROGRESS"]);
  });

  function prepareFailedRetries(blocks: ExtractedTextBlock[]) {
    const controller = new PageTranslationController() as any;
    controller.progressIndicator.update = () => {};
    controller.overlay.ensureMounted = () => {};
    controller.overlay.complete = () => {};
    controller.state = "translated";
    controller.activeLanguage = "zh-CN";
    controller.activeSessionId = "retry-session";
    controller.activeBrief = brief;
    controller.overlay.addBlocks(blocks, "failed");
    for (const block of blocks) {
      for (const node of block.nodes) controller.handledNodes.add(node);
    }
    return {
      controller,
      retry: (block: ExtractedTextBlock): Promise<void> => {
        const failed = controller.overlay.tracked.get(block.id);
        return controller.retryFailedBlock(block, () => controller.overlay.isCurrentSource(failed));
      }
    };
  }

  it("retries only the clicked block, coalesces repeated clicks, and waits before reporting completion", async () => {
    const dispatched: string[][] = [];
    const reports: Extract<BackgroundRequest, { type: "REPORT_TAB_PROGRESS" }>[] = [];
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    setupMinimalDom({
      sendMessage: async (request) => {
        if (request.type === "REPORT_TAB_PROGRESS") reports.push(request);
        if (request.type === "TRANSLATE_BATCH") {
          const ids = request.payload.items.map((item) => item.id);
          dispatched.push(ids);
          started.resolve();
          await held.promise;
          return { ok: true, data: Object.fromEntries(ids.map((id) => [id, "译文"])) };
        }
        return { ok: true, data: {} };
      }
    });

    const first = makeFakeBlock("first", "First failed text.");
    const second = makeFakeBlock("second", "Another failed text.");
    const { controller, retry } = prepareFailedRetries([first, second]);
    const pending = retry(first);
    try {
      await started.promise;
      await retry(first);
      controller.recordCompletion("overlapping-pass", "statusPartialFailure");
      expect(dispatched).toEqual([["first"]]);
      expect(reports.map((report) => report.status)).toEqual(["progress"]);
    } finally {
      held.resolve();
      await pending;
    }
    expect(first.nodes[0]!.nodeValue).toBe("译文");
    expect(second.nodes[0]!.nodeValue).toBe("Another failed text.");
    expect(reports.at(-1)).toMatchObject({ status: "warning", playCompletionSound: true });

    await retry(second);
    expect(dispatched).toEqual([["first"], ["second"]]);
    expect(reports.at(-1)).toMatchObject({ status: "done", playCompletionSound: true });
    expect(controller.overlay.hasFailedBlocks()).toBe(false);
  });

  it("keeps a failed retry clickable after transport errors and model omissions", async () => {
    const reports: Extract<BackgroundRequest, { type: "REPORT_TAB_PROGRESS" }>[] = [];
    let attempts = 0;
    setupMinimalDom({
      sendMessage: async (request) => {
        if (request.type === "REPORT_TAB_PROGRESS") reports.push(request);
        if (request.type === "TRANSLATE_BATCH") {
          attempts++;
          if (attempts === 1) throw new Error("Extension context invalidated.");
          return { ok: true, data: attempts === 2 ? {} : { failed: "译文" } };
        }
        return { ok: true, data: {} };
      }
    });

    const block = makeFakeBlock("failed", "Please retry this text.");
    const { controller, retry } = prepareFailedRetries([block]);

    await retry(block);
    expect(attempts).toBe(1);
    expect(reports.at(-1)?.status).toBe("error");
    expect(controller.overlay.hasFailedBlocks()).toBe(true);

    await retry(block);
    expect(attempts).toBe(2);
    expect(reports.at(-1)?.status).toBe("warning");
    expect(reports.at(-1)?.playCompletionSound).toBeUndefined();
    expect(controller.overlay.hasFailedBlocks()).toBe(true);

    await retry(block);
    expect(block.nodes[0]!.nodeValue).toBe("译文");
    expect(controller.overlay.hasFailedBlocks()).toBe(false);
  });

  it("does not apply an in-flight retry after the failed text changes", async () => {
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    setupMinimalDom({
      sendMessage: async (request) => {
        if (request.type === "TRANSLATE_BATCH") {
          started.resolve();
          await held.promise;
          return { ok: true, data: { changed: "旧译文" } };
        }
        return { ok: true, data: {} };
      }
    });

    const block = makeFakeBlock("changed", "Text before the page update.");
    const { controller, retry } = prepareFailedRetries([block]);
    const pending = retry(block);
    await started.promise;
    const node = block.nodes[0]!;
    node.nodeValue = "Updated by the page.";
    controller.handledNodes.delete(node);
    held.resolve();
    await pending;

    expect(node.nodeValue).toBe("Updated by the page.");
    expect(controller.handledNodes.has(node)).toBe(false);
    expect(controller.overlay.hasFailedBlocks()).toBe(false);
  });

  it("reuses a single MutationObserver across document.body and 50 ShadowRoots and skips detached roots", () => {
    const { observerInstances } = setupMinimalDom({
      sendMessage: async () => ({ ok: true, data: {} })
    });

    const controller = new PageTranslationController() as any;
    controller.attachObserver(document.body);

    const attachedRoots = Array.from({ length: 50 }, () => ({
      nodeType: 11,
      host: { isConnected: true }
    }));
    const detachedRoot = { nodeType: 11, host: { isConnected: false } };

    for (const root of attachedRoots) {
      controller.attachObserver(root);
      // Duplicate call must be a no-op
      controller.attachObserver(root);
    }
    controller.attachObserver(detachedRoot);

    expect(observerInstances.length).toBe(1);
    expect(observerInstances[0]!.observed.length).toBe(51); // body + 50 attached ShadowRoots

    controller.restoreAll();
    expect(observerInstances[0]!.disconnected).toBe(true);
  });

  it("does not bisect or blacklist handledNodes when TRANSLATE_BATCH hits BackgroundTransportError", async () => {
    let translateCalls = 0;
    setupMinimalDom({
      sendMessage: async (req: any) => {
        if (req.type === "TRANSLATE_BATCH") {
          translateCalls++;
          throw new Error("Extension context invalidated.");
        }
        return { ok: true, data: {} };
      }
    });

    const controller = new PageTranslationController() as any;
    controller.state = "translated";
    controller.activeLanguage = "zh-CN";
    controller.activeSessionId = "sess-1";

    const blocks = [
      makeFakeBlock("b1", "First paragraph on the page."),
      makeFakeBlock("b2", "Second paragraph on the page."),
      makeFakeBlock("b3", "Third paragraph on the page."),
      makeFakeBlock("b4", "Fourth paragraph on the page.")
    ];

    const res = await controller.processBlocks(
      blocks,
      "sess-1",
      "zh-CN",
      brief,
      controller.runToken
    );

    expect(res.transportError).toBeInstanceOf(BackgroundTransportError);
    expect(res.transportError.code).toBe("context_invalidated");
    // No bisection retries! Single call only.
    expect(translateCalls).toBe(1);
    // Nodes must NOT be permanently blacklisted in handledNodes
    for (const b of blocks) {
      expect(controller.handledNodes.has(b.nodes[0]!)).toBe(false);
    }
  });

  it("recovers activeBrief lazily when a prior SPA reload left activeBrief null", async () => {
    let prepareCalls = 0;
    const recoveredBrief: TranslationBrief = {
      summary: "Recovered Reddit Thread",
      domain: "forum",
      tone: "casual",
      glossary: [],
      styleGuide: ""
    };

    setupMinimalDom({
      sendMessage: async (req: any) => {
        if (req.type === "PREPARE_PAGE_CONTEXT") {
          prepareCalls++;
          return { ok: true, data: recoveredBrief };
        }
        return { ok: true, data: {} };
      }
    });

    const controller = new PageTranslationController() as any;
    controller.state = "translated";
    controller.activeLanguage = "zh-CN";
    controller.activeSessionId = "sess-spa";
    controller.activeBrief = null;

    const fakeSeed: ExtractedTextBlock = {
      id: "seed_1",
      container: { nodeType: 1, tagName: "P", isConnected: true } as unknown as Element,
      nodes: [{ nodeType: 3, nodeValue: "Hello world from Reddit" } as unknown as Text],
      serializedText: "Hello world from Reddit",
      plainText: "Hello world from Reddit",
      role: "paragraph",
      hasSlots: false,
      slotCount: 1,
      contextHint: ""
    };

    // Concurrent calls deduplicate into one PREPARE_PAGE_CONTEXT call
    const [b1, b2] = await Promise.all([
      controller.ensureActiveBrief("sess-spa", "zh-CN", [fakeSeed], controller.runToken),
      controller.ensureActiveBrief("sess-spa", "zh-CN", [fakeSeed], controller.runToken)
    ]);

    expect(prepareCalls).toBe(1);
    expect(b1).toEqual(recoveredBrief);
    expect(b2).toEqual(recoveredBrief);
    expect(controller.activeBrief).toEqual(recoveredBrief);
  });

  it("raises per-route dynamic budget for short-block feeds and partitions large dynamic inserts by viewport", () => {
    expect(DYNAMIC_MAX_BLOCKS_PER_ROUTE).toBeGreaterThanOrEqual(2_000);
    expect(DYNAMIC_MAX_CHARS_PER_ROUTE).toBeGreaterThanOrEqual(120_000);

    const blocks: ExtractedTextBlock[] = Array.from({ length: 30 }, (_, i) => ({
      id: `dyn_${i}`,
      container: {
        getBoundingClientRect: () => ({
          top: i * 400,
          bottom: i * 400 + 80,
          width: 400,
          height: 80
        })
      } as unknown as Element,
      nodes: [],
      serializedText: `Feed post #${i}`,
      plainText: `Feed post #${i}`,
      role: "paragraph",
      hasSlots: false,
      slotCount: 1,
      contextHint: ""
    }));

    const { eager, deferred } = partitionBlocksForViewport(blocks, 900, 16);
    expect(eager.length).toBeGreaterThan(0);
    expect(deferred.length).toBeGreaterThan(0);
    expect(eager.length + deferred.length).toBe(30);
  });
});
