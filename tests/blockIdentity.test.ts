import { describe, expect, it } from "bun:test";
import {
  computeBatchDedupeKey,
  computeBlockIdentities,
  computeDocumentTitleIdentity,
  computePlaceholderIdentity,
  extractSemanticClasses,
  isStableIdentifier,
  normalizeHrefPath,
  normalizeSiblingToken,
  TranslationIdentityCache,
  type IdentityCacheScope
} from "../src/content/blockIdentity.js";
import type { ExtractedPlaceholder, ExtractedTextBlock } from "../src/content/domExtractor.js";
import {
  clearSessionCachesForDomain,
  getOriginUiIdentityCacheFromSession,
  getRouteIdentityCacheFromSession,
  mergeOriginUiIdentityCacheInSession,
  mergeRouteIdentityCacheInSession,
  setCachedBriefInSession,
  getCachedBriefFromSession
} from "../src/shared/storage.js";
import type { TextBlockRole } from "../src/shared/types.js";

// Lightweight DOM mock supporting the subset of DOM APIs read by blockIdentity.ts
class FakeText {
  readonly nodeType = 3;
  parentNode: FakeElement | null = null;
  constructor(public nodeValue: string) {}
  get parentElement(): FakeElement | null {
    return this.parentNode;
  }
  get nextSibling(): FakeElement | FakeText | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
}

class FakeShadowRoot {
  readonly nodeType = 11;
  readonly childNodes: Array<FakeElement | FakeText> = [];
  constructor(public readonly host: FakeElement) {}
  append(...nodes: Array<FakeElement | FakeText>): this {
    for (const n of nodes) {
      n.parentNode = this as unknown as FakeElement;
      this.childNodes.push(n);
    }
    return this;
  }
}

class FakeDocument {
  private readonly byId = new Map<string, FakeElement>();
  registerId(id: string, el: FakeElement): void {
    if (id) this.byId.set(id, el);
  }
  getElementById(id: string): FakeElement | null {
    return this.byId.get(id) ?? null;
  }
}

class FakeElement {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly childNodes: Array<FakeElement | FakeText> = [];
  parentNode: FakeElement | FakeShadowRoot | null = null;
  ownerDocument: FakeDocument;

  constructor(
    tag: string,
    attrs: Record<string, string> = {},
    ownerDocument: FakeDocument = new FakeDocument()
  ) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = ownerDocument;
    for (const [k, v] of Object.entries(attrs)) {
      this.attrs.set(k.toLowerCase(), v);
      if (k.toLowerCase() === "id") {
        ownerDocument.registerId(v, this);
      }
    }
  }

  get id(): string {
    return this.attrs.get("id") ?? "";
  }

  get className(): string {
    return this.attrs.get("class") ?? "";
  }

  get parentElement(): FakeElement | null {
    return this.parentNode && this.parentNode.nodeType === 1
      ? (this.parentNode as FakeElement)
      : null;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n.nodeType === 1);
  }

  get firstChild(): FakeElement | FakeText | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): FakeElement | FakeText | null {
    if (!this.parentNode || !("childNodes" in this.parentNode)) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  get nextElementSibling(): FakeElement | null {
    if (!this.parentNode || !("childNodes" in this.parentNode)) return null;
    const siblings = this.parentNode.childNodes.filter(
      (n): n is FakeElement => n.nodeType === 1
    );
    const idx = siblings.indexOf(this);
    return idx >= 0 ? (siblings[idx + 1] ?? null) : null;
  }

  get textContent(): string {
    return this.childNodes
      .map((n) => (n.nodeType === 3 ? (n as FakeText).nodeValue : (n as FakeElement).textContent))
      .join("");
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }

  append(...nodes: Array<FakeElement | FakeText | string>): this {
    for (const item of nodes) {
      const node = typeof item === "string" ? new FakeText(item) : item;
      node.parentNode = this;
      if (node instanceof FakeElement) {
        this.propagateDocument(node, this.ownerDocument);
      }
      this.childNodes.push(node);
    }
    return this;
  }

  private propagateDocument(el: FakeElement, doc: FakeDocument): void {
    el.ownerDocument = doc;
    if (el.id) doc.registerId(el.id, el);
    for (const child of el.children) {
      this.propagateDocument(child, doc);
    }
  }

  contains(other: unknown): boolean {
    let cur = other as { parentNode?: unknown } | null;
    while (cur) {
      if (cur === this) return true;
      cur = (cur.parentNode ?? null) as { parentNode?: unknown } | null;
    }
    return false;
  }

  matchesSingle(selector: string): boolean {
    const s = selector.trim();
    const tagAttr = /^([a-z0-9_-]*)\[([a-z0-9_-]+)(?:=['"]([^'"]+)['"])?\]$/i.exec(s);
    if (tagAttr) {
      const [, tag, attr, val] = tagAttr;
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      const actual = this.getAttribute(attr!);
      if (actual === null) return false;
      return val === undefined ? true : actual === val;
    }
    if (/^[a-z0-9_-]+$/i.test(s)) {
      return this.tagName === s.toUpperCase();
    }
    return false;
  }

  closest(selectorList: string): FakeElement | null {
    const selectors = selectorList.split(",").map((s) => s.trim());
    let cur: FakeElement | null = this;
    while (cur) {
      if (selectors.some((sel) => cur!.matchesSingle(sel))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
}

function makeBlock(
  id: string,
  container: FakeElement,
  role: TextBlockRole,
  opts?: {
    serializedText?: string;
    plainText?: string;
    hasSlots?: boolean;
    nodes?: FakeText[];
  }
): ExtractedTextBlock {
  const nodes = opts?.nodes ?? collectTextNodes(container);
  const plainText = opts?.plainText ?? container.textContent.trim();
  const hasSlots = opts?.hasSlots ?? nodes.length > 1;
  const serializedText =
    opts?.serializedText ??
    (hasSlots
      ? nodes.map((n, i) => `<t${i}>${n.nodeValue}</t${i}>`).join("")
      : plainText);
  return {
    id,
    container: container as unknown as Element,
    nodes: nodes as unknown as Text[],
    serializedText,
    plainText,
    role,
    hasSlots,
    slotCount: nodes.length
  };
}

function collectTextNodes(el: FakeElement): FakeText[] {
  const out: FakeText[] = [];
  for (const child of el.childNodes) {
    if (child.nodeType === 3) {
      out.push(child as FakeText);
    } else {
      out.push(...collectTextNodes(child as FakeElement));
    }
  }
  return out;
}

function installMockChromeSessionStorage(): Map<string, unknown> {
  const store = new Map<string, unknown>();
  const sessionArea = {
    async get(key?: string | string[] | Record<string, unknown> | null) {
      if (typeof key === "string") {
        return store.has(key) ? { [key]: store.get(key) } : {};
      }
      return Object.fromEntries(store.entries());
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, v);
      }
    },
    async remove(key: string | string[]) {
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) store.delete(k);
    }
  };
  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: {
      session: sessionArea,
      local: sessionArea
    }
  };
  return store;
}

const DEFAULT_SCOPE: IdentityCacheScope = {
  routeScopeKey: "https://app.example.com/repo/issues::zh-CN::gpt-4.1",
  originUiScopeKey: "https://app.example.com::zh-CN::gpt-4.1"
};

describe("blockIdentity ephemeral filters & normalizers", () => {
  it("filters ephemeral framework IDs while keeping stable semantic IDs", () => {
    expect(isStableIdentifier("radix-:r1a:")).toBe(false);
    expect(isStableIdentifier(":r2b:")).toBe(false);
    expect(isStableIdentifier("headlessui-menu-items-42")).toBe(false);
    expect(isStableIdentifier("mui-99384")).toBe(false);
    expect(isStableIdentifier("tippy-17")).toBe(false);
    expect(isStableIdentifier("menu-550e8400-e29b-41d4-a716-446655440000")).toBe(false);
    expect(isStableIdentifier("popover_98765")).toBe(false);

    expect(isStableIdentifier("account-menu")).toBe(true);
    expect(isStableIdentifier("file-menu")).toBe(true);
    expect(isStableIdentifier("settings-panel")).toBe(true);
  });

  it("extracts stable semantic CSS classes and ignores transient/utility/hashed classes", () => {
    const el = new FakeElement("div", {
      class: "dropdown-menu is-open entering opacity-100 translate-y-2 css-1a2b3c4d nav_list_x9f8a1b2 user-actions"
    });
    const classes = extractSemanticClasses(el as unknown as Element);
    // Returns top 2 lexicographically sorted semantic classes with CSS-module hashes stripped
    expect(classes).toEqual(["dropdown-menu", "nav_list"]);

    // Verify hash-only suffix changes produce identical semantic classes across builds
    const elRebuilt = new FakeElement("div", {
      class: "dropdown-menu visible active nav_list_9z8y7x6w"
    });
    expect(extractSemanticClasses(elRebuilt as unknown as Element)).toEqual([
      "dropdown-menu",
      "nav_list"
    ]);
  });

  it("normalizes href paths and volatile numeric badges in sibling tokens", () => {
    expect(normalizeHrefPath("https://app.example.com/settings/billing?tab=1#top", "https://app.example.com/")).toBe(
      "/settings/billing"
    );
    expect(normalizeHrefPath("javascript:void(0)")).toBe("");
    expect(normalizeSiblingToken("Inbox (12)")).toBe("Inbox (#)");
    expect(normalizeSiblingToken("Notifications 99")).toBe("Notifications #");
  });
});

describe("hover menu unmount/remount 3-tier identity matching", () => {
  it("produces identical exactId when a hover menu unmounts and remounts with new ephemeral IDs, transient classes, and inline coordinates", () => {
    const doc1 = new FakeDocument();
    const body1 = new FakeElement("body", {}, doc1);
    const menu1 = new FakeElement(
      "div",
      {
        id: "radix-:r1:",
        role: "menu",
        class: "dropdown-menu entering is-open opacity-100",
        style: "position:fixed; top:48px; left:120px"
      },
      doc1
    );
    const item1a = new FakeElement("button", { role: "menuitem", id: "radix-:r2:" }, doc1).append("Profile Settings");
    const item1b = new FakeElement("button", { role: "menuitem", id: "radix-:r3:" }, doc1).append("Billing & Plans");
    const item1c = new FakeElement("button", { role: "menuitem", id: "radix-:r4:" }, doc1).append("Sign out");
    menu1.append(item1a, item1b, item1c);
    body1.append(menu1);

    const blocks1 = [
      makeBlock("a1", item1a, "ui"),
      makeBlock("b1", item1b, "ui"),
      makeBlock("c1", item1c, "ui")
    ];
    const ids1 = computeBlockIdentities(blocks1);

    const cache = new TranslationIdentityCache();
    cache.set(DEFAULT_SCOPE, ids1.get(blocks1[0]!)!, "个人资料设置");
    cache.set(DEFAULT_SCOPE, ids1.get(blocks1[1]!)!, "账单与套餐");
    cache.set(DEFAULT_SCOPE, ids1.get(blocks1[2]!)!, "退出登录");

    // Remount at a totally different portal index with new ephemeral IDs, classes, and coordinates
    const doc2 = new FakeDocument();
    const body2 = new FakeElement("body", {}, doc2);
    body2.append(new FakeElement("div", { class: "toast-portal" }, doc2));
    const menu2 = new FakeElement(
      "div",
      {
        id: "radix-:r99:",
        role: "menu",
        class: "dropdown-menu visible active translate-y-1",
        style: "position:fixed; top:240px; left:580px"
      },
      doc2
    );
    const item2a = new FakeElement("button", { role: "menuitem", id: "radix-:r100:" }, doc2).append("Profile Settings");
    const item2b = new FakeElement("button", { role: "menuitem", id: "radix-:r101:" }, doc2).append("Billing & Plans");
    const item2c = new FakeElement("button", { role: "menuitem", id: "radix-:r102:" }, doc2).append("Sign out");
    menu2.append(item2a, item2b, item2c);
    body2.append(menu2);

    const blocks2 = [
      makeBlock("a2", item2a, "ui"),
      makeBlock("b2", item2b, "ui"),
      makeBlock("c2", item2c, "ui")
    ];
    const ids2 = computeBlockIdentities(blocks2);

    expect(ids2.get(blocks2[0]!)!.exactId).toBe(ids1.get(blocks1[0]!)!.exactId);
    expect(ids2.get(blocks2[1]!)!.exactId).toBe(ids1.get(blocks1[1]!)!.exactId);
    expect(ids2.get(blocks2[2]!)!.exactId).toBe(ids1.get(blocks1[2]!)!.exactId);

    const hit0 = cache.lookup(DEFAULT_SCOPE, ids2.get(blocks2[0]!)!);
    expect(hit0?.tier).toBe("exact");
    expect(hit0?.translated).toBe("个人资料设置");
  });

  it("matches exactId even when a sibling menu badge count changes (Inbox (3) -> Inbox (4))", () => {
    const buildMenu = (inboxCount: number) => {
      const doc = new FakeDocument();
      const menu = new FakeElement("div", { role: "menu", class: "nav-menu" }, doc);
      const inbox = new FakeElement("a", { role: "menuitem" }, doc).append(`Inbox (${inboxCount})`);
      const settings = new FakeElement("a", { role: "menuitem" }, doc).append("Account Settings");
      menu.append(inbox, settings);
      return { blocks: [makeBlock("i", inbox, "ui"), makeBlock("s", settings, "ui")] };
    };

    const first = buildMenu(3);
    const second = buildMenu(4);
    const ids1 = computeBlockIdentities(first.blocks);
    const ids2 = computeBlockIdentities(second.blocks);

    // Sibling "Account Settings" keeps exactId despite Inbox count changing
    expect(ids2.get(second.blocks[1]!)!.exactId).toBe(ids1.get(first.blocks[1]!)!.exactId);
    // "Inbox (4)" itself has different source text so it must NOT collide with "Inbox (3)"
    expect(ids2.get(second.blocks[0]!)!.contentId).not.toBe(ids1.get(first.blocks[0]!)!.contentId);
  });

  it("falls back cleanly to Tier 2 structuralId when a menu adds/removes an item", () => {
    const doc1 = new FakeDocument();
    const menu1 = new FakeElement("div", { role: "menu", class: "actions-menu" }, doc1);
    const i1 = new FakeElement("button", { role: "menuitem" }, doc1).append("Edit");
    const i2 = new FakeElement("button", { role: "menuitem" }, doc1).append("Duplicate");
    const i3 = new FakeElement("button", { role: "menuitem" }, doc1).append("Delete");
    menu1.append(i1, i2, i3);
    const b1 = [makeBlock("1", i1, "ui"), makeBlock("2", i2, "ui"), makeBlock("3", i3, "ui")];
    const ids1 = computeBlockIdentities(b1);

    const cache = new TranslationIdentityCache();
    cache.set(DEFAULT_SCOPE, ids1.get(b1[0]!)!, "编辑");

    // Remount with one extra item "Archive"
    const doc2 = new FakeDocument();
    const menu2 = new FakeElement("div", { role: "menu", class: "actions-menu" }, doc2);
    const j1 = new FakeElement("button", { role: "menuitem" }, doc2).append("Edit");
    const j2 = new FakeElement("button", { role: "menuitem" }, doc2).append("Duplicate");
    const j3 = new FakeElement("button", { role: "menuitem" }, doc2).append("Delete");
    const j4 = new FakeElement("button", { role: "menuitem" }, doc2).append("Archive");
    menu2.append(j1, j2, j3, j4);
    const b2 = [
      makeBlock("1", j1, "ui"),
      makeBlock("2", j2, "ui"),
      makeBlock("3", j3, "ui"),
      makeBlock("4", j4, "ui")
    ];
    const ids2 = computeBlockIdentities(b2);

    expect(ids2.get(b2[0]!)!.exactId).not.toBe(ids1.get(b1[0]!)!.exactId);
    expect(ids2.get(b2[0]!)!.structuralId).toBe(ids1.get(b1[0]!)!.structuralId);

    const hit = cache.lookup(DEFAULT_SCOPE, ids2.get(b2[0]!)!);
    expect(hit?.tier).toBe("structural");
    expect(hit?.translated).toBe("编辑");
  });

  it("disambiguates polysemous short labels ('Open') across two different portal menus", () => {
    const doc = new FakeDocument();
    const body = new FakeElement("body", {}, doc);

    // File menu: Open = 打开
    const fileMenu = new FakeElement("div", { role: "menu", class: "popover-menu" }, doc);
    const fileOpen = new FakeElement("button", { role: "menuitem" }, doc).append("Open");
    const fileSave = new FakeElement("button", { role: "menuitem" }, doc).append("Save");
    const fileExport = new FakeElement("button", { role: "menuitem" }, doc).append("Export");
    fileMenu.append(fileOpen, fileSave, fileExport);

    // Issue filter menu: Open = 开启中
    const filterMenu = new FakeElement("div", { role: "menu", class: "popover-menu" }, doc);
    const filterOpen = new FakeElement("button", { role: "menuitem" }, doc).append("Open");
    const filterClosed = new FakeElement("button", { role: "menuitem" }, doc).append("Closed");
    const filterDraft = new FakeElement("button", { role: "menuitem" }, doc).append("Draft");
    filterMenu.append(filterOpen, filterClosed, filterDraft);

    body.append(fileMenu, filterMenu);

    const fileBlocks = [
      makeBlock("f1", fileOpen, "ui"),
      makeBlock("f2", fileSave, "ui"),
      makeBlock("f3", fileExport, "ui")
    ];
    const filterBlocks = [
      makeBlock("s1", filterOpen, "ui"),
      makeBlock("s2", filterClosed, "ui"),
      makeBlock("s3", filterDraft, "ui")
    ];

    const allIds = computeBlockIdentities([...fileBlocks, ...filterBlocks]);
    const fileOpenId = allIds.get(fileBlocks[0]!)!;
    const filterOpenId = allIds.get(filterBlocks[0]!)!;

    expect(fileOpenId.contentId).toBe(filterOpenId.contentId);
    expect(fileOpenId.structuralId).toBe(filterOpenId.structuralId);
    expect(fileOpenId.exactId).not.toBe(filterOpenId.exactId);
    // Batch dedupe must NOT merge them into a single LLM item
    expect(computeBatchDedupeKey(fileOpenId)).not.toBe(computeBatchDedupeKey(filterOpenId));

    const cache = new TranslationIdentityCache();
    cache.set(DEFAULT_SCOPE, fileOpenId, "打开");

    // Before filterOpen is cached, looking up filterOpen must NOT wrongly return "打开"
    expect(cache.lookup(DEFAULT_SCOPE, filterOpenId)).toBeNull();

    // Once both are cached, each menu resolves its own translation accurately
    cache.set(DEFAULT_SCOPE, filterOpenId, "开启中");
    expect(cache.lookup(DEFAULT_SCOPE, fileOpenId)?.translated).toBe("打开");
    expect(cache.lookup(DEFAULT_SCOPE, filterOpenId)?.translated).toBe("开启中");

    // Even if File menu adds a 4th item ("Recent"), Tier 2 Jaccard disambiguates File ("打开") vs Filter ("开启中")
    const fileMenu2 = new FakeElement("div", { role: "menu", class: "popover-menu" }, doc);
    const fOpen2 = new FakeElement("button", { role: "menuitem" }, doc).append("Open");
    const fSave2 = new FakeElement("button", { role: "menuitem" }, doc).append("Save");
    const fExport2 = new FakeElement("button", { role: "menuitem" }, doc).append("Export");
    const fRecent2 = new FakeElement("button", { role: "menuitem" }, doc).append("Recent");
    fileMenu2.append(fOpen2, fSave2, fExport2, fRecent2);
    const f2Blocks = [
      makeBlock("f1", fOpen2, "ui"),
      makeBlock("f2", fSave2, "ui"),
      makeBlock("f3", fExport2, "ui"),
      makeBlock("f4", fRecent2, "ui")
    ];
    const f2Ids = computeBlockIdentities(f2Blocks);
    const f2Hit = cache.lookup(DEFAULT_SCOPE, f2Ids.get(f2Blocks[0]!)!);
    expect(f2Hit?.tier).toBe("structural");
    expect(f2Hit?.translated).toBe("打开");
  });

  it("recovers original aria-labelledby trigger text even after the trigger button was translated", () => {
    const doc = new FakeDocument();
    const triggerText = new FakeText("File");
    const triggerBtn = new FakeElement("button", { id: "radix-:r1:" }, doc).append(triggerText);

    const menu1 = new FakeElement(
      "div",
      { role: "menu", "aria-labelledby": "radix-:r1:" },
      doc
    );
    const open1 = new FakeElement("button", { role: "menuitem" }, doc).append("Open");
    menu1.append(open1);
    const block1 = makeBlock("o1", open1, "ui");

    const originalMap = new WeakMap<Text, string>();
    const ids1 = computeBlockIdentities([block1], {
      getOriginalText: (n) => originalMap.get(n)
    });

    // Simulate translating the trigger button from "File" -> "文件"
    originalMap.set(triggerText as unknown as Text, "File");
    triggerText.nodeValue = "文件";

    // Remount the menu referencing the already-translated trigger button
    const menu2 = new FakeElement(
      "div",
      { role: "menu", "aria-labelledby": "radix-:r1:" },
      doc
    );
    const open2 = new FakeElement("button", { role: "menuitem" }, doc).append("Open");
    menu2.append(open2);
    const block2 = makeBlock("o2", open2, "ui");
    const ids2 = computeBlockIdentities([block2], {
      getOriginalText: (n) => originalMap.get(n)
    });

    expect(ids2.get(block2)!.structuralId).toBe(ids1.get(block1)!.structuralId);
    expect(ids2.get(block2)!.exactId).toBe(ids1.get(block1)!.exactId);

    // A menu labelled by a DIFFERENT trigger ("Filter") must get a distinct structuralId
    const filterTrigger = new FakeElement("button", { id: "radix-:r9:" }, doc).append("Filter");
    expect(filterTrigger.id).toBe("radix-:r9:");
    const filterMenu = new FakeElement(
      "div",
      { role: "menu", "aria-labelledby": "radix-:r9:" },
      doc
    );
    const filterOpen = new FakeElement("button", { role: "menuitem" }, doc).append("Open");
    filterMenu.append(filterOpen);
    const filterBlock = makeBlock("o3", filterOpen, "ui");
    const filterIds = computeBlockIdentities([filterBlock], {
      getOriginalText: (n) => originalMap.get(n)
    });
    expect(filterIds.get(filterBlock)!.structuralId).not.toBe(ids1.get(block1)!.structuralId);
  });

  it("caches multi-slot rich HTML blocks and long tooltips (>80 chars) accurately", () => {
    const doc = new FakeDocument();
    const card1 = new FakeElement("div", { role: "tooltip", class: "hovercard" }, doc);
    const t0 = new FakeText("Press ");
    const kbd = new FakeElement("kbd", {}, doc).append("Cmd+K");
    const t1 = new FakeText(" to open the command palette and jump to any file, symbol, or workspace setting quickly.");
    card1.append(t0, kbd, t1);

    const block1 = makeBlock("hc1", card1, "paragraph", {
      nodes: [t0, t1],
      serializedText:
        "<t0>Press </t0><keep>Cmd+K</keep><t1> to open the command palette and jump to any file, symbol, or workspace setting quickly.</t1>",
      plainText:
        "Press Cmd+K to open the command palette and jump to any file, symbol, or workspace setting quickly.",
      hasSlots: true
    });
    const ids1 = computeBlockIdentities([block1]);

    const cache = new TranslationIdentityCache();
    cache.set(
      DEFAULT_SCOPE,
      ids1.get(block1)!,
      "<t0>按 </t0><keep>Cmd+K</keep><t1> 打开命令面板，快速跳转到任意文件、符号或工作区设置。</t1>"
    );

    // Remount inside a different portal wrapper (Tier 3 contentId hit for multi-slot / long text)
    const portal = new FakeElement("section", { class: "portal-layer" }, doc);
    const card2 = new FakeElement("div", { role: "tooltip", class: "hovercard-v2" }, doc);
    const u0 = new FakeText("Press ");
    const kbd2 = new FakeElement("kbd", {}, doc).append("Cmd+K");
    const u1 = new FakeText(" to open the command palette and jump to any file, symbol, or workspace setting quickly.");
    card2.append(u0, kbd2, u1);
    portal.append(card2);

    const block2 = makeBlock("hc2", card2, "paragraph", {
      nodes: [u0, u1],
      serializedText:
        "<t0>Press </t0><keep>Cmd+K</keep><t1> to open the command palette and jump to any file, symbol, or workspace setting quickly.</t1>",
      plainText:
        "Press Cmd+K to open the command palette and jump to any file, symbol, or workspace setting quickly.",
      hasSlots: true
    });
    const ids2 = computeBlockIdentities([block2]);

    const hit = cache.lookup(DEFAULT_SCOPE, ids2.get(block2)!);
    expect(hit).not.toBeNull();
    expect(hit?.translated).toContain("打开命令面板");
  });

  it("shares identical exactId for repeating action buttons across table rows and Shadow DOM hosts", () => {
    const doc = new FakeDocument();
    const tbody = new FakeElement("tbody", {}, doc);
    const row1 = new FakeElement("tr", {}, doc);
    const cell1 = new FakeElement("td", {}, doc);
    const btn1 = new FakeElement("button", { class: "row-action" }, doc).append("Edit");
    const del1 = new FakeElement("button", { class: "row-action" }, doc).append("Delete");
    cell1.append(btn1, del1);
    row1.append(cell1);

    const row2 = new FakeElement("tr", {}, doc);
    const cell2 = new FakeElement("td", {}, doc);
    const btn2 = new FakeElement("button", { class: "row-action" }, doc).append("Edit");
    const del2 = new FakeElement("button", { class: "row-action" }, doc).append("Delete");
    cell2.append(btn2, del2);
    row2.append(cell2);
    tbody.append(row1, row2);

    const blocks = [
      makeBlock("r1e", btn1, "ui"),
      makeBlock("r1d", del1, "ui"),
      makeBlock("r2e", btn2, "ui"),
      makeBlock("r2d", del2, "ui")
    ];
    const ids = computeBlockIdentities(blocks);
    expect(ids.get(blocks[0]!)!.exactId).toBe(ids.get(blocks[2]!)!.exactId);

    // Shadow DOM host traversal produces stable structuralId across remounts
    const host1 = new FakeElement("custom-dropdown", { "data-slot": "user-menu" }, doc);
    const shadow1 = new FakeShadowRoot(host1);
    const sBtn1 = new FakeElement("button", { role: "menuitem" }, doc).append("Preferences");
    shadow1.append(sBtn1);

    const host2 = new FakeElement("custom-dropdown", { "data-slot": "user-menu" }, doc);
    const shadow2 = new FakeShadowRoot(host2);
    const sBtn2 = new FakeElement("button", { role: "menuitem" }, doc).append("Preferences");
    shadow2.append(sBtn2);

    const shadowIds1 = computeBlockIdentities([makeBlock("s1", sBtn1, "ui")]);
    const shadowIds2 = computeBlockIdentities([makeBlock("s2", sBtn2, "ui")]);
    expect(Array.from(shadowIds1.values())[0]!.exactId).toBe(
      Array.from(shadowIds2.values())[0]!.exactId
    );
  });

  it("recovers already-translated sibling tokens via getOriginalText on partial menu updates", () => {
    const doc = new FakeDocument();
    const menu = new FakeElement("div", { role: "menu", class: "file-menu" }, doc);
    const tOpen = new FakeText("Open");
    const tSave = new FakeText("Save");
    const tExport = new FakeText("Export");
    const elOpen = new FakeElement("button", { role: "menuitem" }, doc).append(tOpen);
    const elSave = new FakeElement("button", { role: "menuitem" }, doc).append(tSave);
    const elExport = new FakeElement("button", { role: "menuitem" }, doc).append(tExport);
    menu.append(elOpen, elSave, elExport);

    // Initial full extraction before translation
    const fullBlocks = [
      makeBlock("1", elOpen, "ui", { nodes: [tOpen] }),
      makeBlock("2", elSave, "ui", { nodes: [tSave] }),
      makeBlock("3", elExport, "ui", { nodes: [tExport] })
    ];
    const fullIds = computeBlockIdentities(fullBlocks);

    // Translate Open and Save in place, then re-extract ONLY Export as a partial update
    const originals = new WeakMap<Text, string>();
    originals.set(tOpen as unknown as Text, "Open");
    originals.set(tSave as unknown as Text, "Save");
    tOpen.nodeValue = "打开";
    tSave.nodeValue = "保存";

    const partialBlock = makeBlock("3p", elExport, "ui", { nodes: [tExport] });
    const partialIds = computeBlockIdentities([partialBlock], {
      getOriginalText: (n) => originals.get(n)
    });

    expect(partialIds.get(partialBlock)!.siblingTokens).toEqual(
      fullIds.get(fullBlocks[2]!)!.siblingTokens
    );
    expect(partialIds.get(partialBlock)!.exactId).toBe(fullIds.get(fullBlocks[2]!)!.exactId);
  });

  it("isolates cache by language & model, supports placeholders/titles, and roundtrips through session storage", async () => {
    installMockChromeSessionStorage();

    const doc = new FakeDocument();
    const nav = new FakeElement("nav", {}, doc);
    const input = new FakeElement("input", { type: "search", name: "q" }, doc);
    const menuBtn = new FakeElement("button", { role: "menuitem" }, doc).append("Keyboard Shortcuts");
    nav.append(input, menuBtn);

    const ph: ExtractedPlaceholder = {
      id: "ph1",
      element: input as unknown as HTMLInputElement,
      originalText: "Search repositories..."
    };
    const phId = computePlaceholderIdentity(ph);
    const titleId = computeDocumentTitleIdentity("Pull Requests · Sneezry/YouCanRead");
    const btnBlock = makeBlock("b1", menuBtn, "ui");
    const btnId = computeBlockIdentities([btnBlock]).get(btnBlock)!;

    const cache1 = new TranslationIdentityCache();
    cache1.set(DEFAULT_SCOPE, phId, "搜索仓库…");
    cache1.set(DEFAULT_SCOPE, titleId, "拉取请求 · Sneezry/YouCanRead");
    cache1.set(DEFAULT_SCOPE, btnId, "快捷键");

    // Different model or target language must NOT share entries
    const otherModelScope: IdentityCacheScope = {
      routeScopeKey: "https://app.example.com/repo/issues::zh-CN::claude-sonnet-4",
      originUiScopeKey: "https://app.example.com::zh-CN::claude-sonnet-4"
    };
    expect(cache1.lookup(otherModelScope, btnId)).toBeNull();

    // Persist pending writes to session storage and hydrate a brand-new cache instance (simulating F5/tab reload)
    const pending = cache1.drainPendingWrites(DEFAULT_SCOPE);
    expect(pending.routeEntries.length).toBeGreaterThanOrEqual(3);
    expect(pending.originUiEntries.length).toBeGreaterThanOrEqual(2);

    await mergeRouteIdentityCacheInSession(DEFAULT_SCOPE.routeScopeKey, pending.routeEntries);
    await mergeOriginUiIdentityCacheInSession(DEFAULT_SCOPE.originUiScopeKey, pending.originUiEntries);

    const loadedRoute = await getRouteIdentityCacheFromSession(DEFAULT_SCOPE.routeScopeKey);
    const loadedOriginUi = await getOriginUiIdentityCacheFromSession(DEFAULT_SCOPE.originUiScopeKey);

    const cache2 = new TranslationIdentityCache();
    cache2.hydrate(DEFAULT_SCOPE, {
      routeEntries: loadedRoute,
      originUiEntries: loadedOriginUi
    });

    expect(cache2.lookup(DEFAULT_SCOPE, phId)?.translated).toBe("搜索仓库…");
    expect(cache2.lookup(DEFAULT_SCOPE, titleId)?.translated).toBe("拉取请求 · Sneezry/YouCanRead");
    expect(cache2.lookup(DEFAULT_SCOPE, btnId)?.translated).toBe("快捷键");

    // On a different route of the same origin, reusable nav UI & placeholder still hit via originUiScopeKey
    const otherRouteScope: IdentityCacheScope = {
      routeScopeKey: "https://app.example.com/repo/pulls::zh-CN::gpt-4.1",
      originUiScopeKey: DEFAULT_SCOPE.originUiScopeKey
    };
    const crossRouteHit = cache2.lookup(otherRouteScope, btnId);
    expect(crossRouteHit?.translated).toBe("快捷键");
    expect(crossRouteHit?.fromOriginUi).toBe(true);
    // Page title is NOT reusable across routes
    expect(cache2.lookup(otherRouteScope, titleId)).toBeNull();
  });

  it("handles DOM-clobbered form.id (e.g. <form><input name='id'>) without throwing", () => {
    const doc = new FakeDocument();
    const clobberedInput = new FakeElement("input", { type: "hidden", name: "id", value: "gist-123" }, doc);
    expect(isStableIdentifier(clobberedInput as unknown as string)).toBe(false);

    // Form without an id attribute whose .id getter is clobbered by <input name="id">
    const formNoId = new FakeElement("form", { class: "gist-actions" }, doc);
    Object.defineProperty(formNoId, "id", {
      get: () => clobberedInput,
      configurable: true
    });
    const starBtn = new FakeElement("button", { type: "submit" }, doc).append("Star");
    formNoId.append(clobberedInput, starBtn);

    const starBlock = makeBlock("star-1", starBtn, "ui");
    const starIds = computeBlockIdentities([starBlock]);
    expect(starIds.get(starBlock)?.exactId).toBeTruthy();

    // Form WITH an id attribute whose .id getter is clobbered by <input name="id">:
    // safeGetElementId reads getAttribute("id") so the real form id still contributes to identity.
    const formWithIdA = new FakeElement("form", { id: "gist-subscribe-form" }, doc);
    const formWithIdB = new FakeElement("form", { id: "gist-unsubscribe-form" }, doc);
    Object.defineProperty(formWithIdA, "id", {
      get: () => clobberedInput,
      configurable: true
    });
    Object.defineProperty(formWithIdB, "id", {
      get: () => clobberedInput,
      configurable: true
    });
    const btnA = new FakeElement("button", { type: "submit" }, doc).append("Subscribe");
    const btnB = new FakeElement("button", { type: "submit" }, doc).append("Subscribe");
    formWithIdA.append(btnA);
    formWithIdB.append(btnB);

    const blockA = makeBlock("sub-a", btnA, "ui");
    const blockB = makeBlock("sub-b", btnB, "ui");
    const ids = computeBlockIdentities([blockA, blockB]);
    expect(ids.get(blockA)!.structuralId).not.toBe(ids.get(blockB)!.structuralId);
  });

  it("isolates read-only fallback buckets from primary writes and clears domain session caches selectively", async () => {
    installMockChromeSessionStorage();

    const doc = new FakeDocument();
    const article = new FakeElement("article", {}, doc);
    const p1 = new FakeElement("p", {}, doc).append(
      "Switching translation styles should never copy fallback translations into the new style cache."
    );
    const p2 = new FakeElement("p", {}, doc).append(
      "A second paragraph cached only via L3 content fallback stays memory-only."
    );
    article.append(p1, p2);

    const b1 = makeBlock("p1", p1, "paragraph");
    const b2 = makeBlock("p2", p2, "paragraph");
    const ids = computeBlockIdentities([b1, b2]);
    const id1 = ids.get(b1)!;
    const id2 = ids.get(b2)!;

    // Serialize a balanced-style entry as fallback for humorous scope
    const seedCache = new TranslationIdentityCache();
    seedCache.set(DEFAULT_SCOPE, id1, "切换风格不应污染新风格缓存（平衡）。");
    const balancedEntries = seedCache.drainPendingWrites(DEFAULT_SCOPE).routeEntries;

    const humorousScope: IdentityCacheScope = {
      routeScopeKey: `${DEFAULT_SCOPE.routeScopeKey}::style=humorous`,
      originUiScopeKey: `${DEFAULT_SCOPE.originUiScopeKey}::style=humorous`
    };

    const cache = new TranslationIdentityCache();
    cache.hydrate(humorousScope, {
      routeEntries: [],
      originUiEntries: [],
      fallbackRouteEntries: balancedEntries,
      fallbackOriginUiEntries: []
    });

    // Fallback hit resolves cleanly with fromFallback=true and does NOT queue writes
    const fbHit = cache.lookup(humorousScope, id1);
    expect(fbHit?.translated).toBe("切换风格不应污染新风格缓存（平衡）。");
    expect(fbHit?.fromFallback).toBe(true);

    // setFallback stores memory-only L3 fallback without queuing writes
    cache.setFallback(humorousScope, id2, "仅内存保存的兜底译文。");
    const l3FbHit = cache.lookup(humorousScope, id2);
    expect(l3FbHit?.translated).toBe("仅内存保存的兜底译文。");
    expect(l3FbHit?.fromFallback).toBe(true);

    const pending = cache.drainPendingWrites(humorousScope);
    expect(pending.routeEntries).toEqual([]);
    expect(pending.originUiEntries).toEqual([]);

    // Re-hydrating with empty fallback entries (e.g. switching to "update") clears fallback buckets
    cache.hydrate(humorousScope, {
      routeEntries: [],
      originUiEntries: [],
      fallbackRouteEntries: [],
      fallbackOriginUiEntries: []
    });
    expect(cache.lookup(humorousScope, id1)).toBeNull();
    expect(cache.lookup(humorousScope, id2)).toBeNull();

    // Session cache domain clearing removes matching domain only
    await mergeRouteIdentityCacheInSession("https://alpha.test/p1::zh-CN::gpt-5", balancedEntries);
    await mergeRouteIdentityCacheInSession("https://beta.test/p1::zh-CN::gpt-5", balancedEntries);
    await setCachedBriefInSession("https://alpha.test/p1::zh-CN", {
      domain: "Alpha",
      summary: "Alpha",
      tone: "Neutral",
      styleRules: [],
      glossary: []
    });
    await setCachedBriefInSession("https://beta.test/p1::zh-CN", {
      domain: "Beta",
      summary: "Beta",
      tone: "Neutral",
      styleRules: [],
      glossary: []
    });

    const removed = await clearSessionCachesForDomain("alpha.test");
    expect(removed).toBeGreaterThanOrEqual(2);
    expect(await getRouteIdentityCacheFromSession("https://alpha.test/p1::zh-CN::gpt-5")).toEqual([]);
    expect(await getCachedBriefFromSession("https://alpha.test/p1::zh-CN")).toBeNull();
    expect(
      await getRouteIdentityCacheFromSession("https://beta.test/p1::zh-CN::gpt-5")
    ).toHaveLength(1);
    expect(await getCachedBriefFromSession("https://beta.test/p1::zh-CN")).not.toBeNull();
  });

  it("surgically prunes stale in-memory identity cache entries matching updated glossary terms while preserving correct & unrelated entries", () => {
    const doc = new FakeDocument();
    const staleEl = new FakeElement("p", { class: "guide-intro" }, doc);
    const staleBlock = makeBlock("b1", staleEl, "paragraph", {
      serializedText: "<t0>Turbulent Timeways</t0> rewards guide",
      plainText: "Turbulent Timeways rewards guide",
      hasSlots: true
    });
    const correctEl = new FakeElement("p", { class: "guide-note" }, doc);
    const correctBlock = makeBlock("b2", correctEl, "paragraph", {
      serializedText: "Turbulent Timeways returns next week",
      plainText: "Turbulent Timeways returns next week"
    });
    const unrelatedEl = new FakeElement("p", { class: "guide-footer" }, doc);
    const unrelatedBlock = makeBlock("b3", unrelatedEl, "paragraph", {
      serializedText: "Weekly maintenance starts on Tuesday",
      plainText: "Weekly maintenance starts on Tuesday"
    });

    const ids = computeBlockIdentities([staleBlock, correctBlock, unrelatedBlock]);
    const cache = new TranslationIdentityCache();
    cache.set(DEFAULT_SCOPE, ids.get(staleBlock)!, "<t0>动荡时光之路</t0>奖励指南");
    cache.set(DEFAULT_SCOPE, ids.get(correctBlock)!, "紊乱时间流将于下周回归");
    cache.set(DEFAULT_SCOPE, ids.get(unrelatedBlock)!, "每周维护于周二开始");

    const removed = cache.pruneMatchingTerms(["Turbulent Timeways"], {
      "Turbulent Timeways": "紊乱时间流"
    });
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(cache.lookup(DEFAULT_SCOPE, ids.get(staleBlock)!)).toBeNull();
    expect(cache.lookup(DEFAULT_SCOPE, ids.get(correctBlock)!)?.translated).toBe(
      "紊乱时间流将于下周回归"
    );
    expect(cache.lookup(DEFAULT_SCOPE, ids.get(unrelatedBlock)!)?.translated).toBe(
      "每周维护于周二开始"
    );
  });
});
