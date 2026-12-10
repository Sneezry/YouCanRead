import { describe, expect, test } from "bun:test";
import {
  GlossaryStore,
  MemoryGlossaryDriver,
  normalizeGlossaryContextId,
  normalizeGlossaryTermKey
} from "../src/shared/glossaryStore.js";
import {
  MemoryCacheDriver,
  PersistentTranslationCache
} from "../src/shared/persistentCache.js";
import {
  compileTermMatcher,
  findStaleReadTimeMatchers,
  isCachedBlockStaleAtReadTime
} from "../src/shared/termMatch.js";
import type {
  PageDigest,
  SerializedIdentityCacheEntry,
  TranslationBrief
} from "../src/shared/types.js";
import {
  TranslationIdentityCache,
  type BlockIdentity,
  type IdentityCacheScope
} from "../src/content/blockIdentity.js";

function createStore(): GlossaryStore {
  return new GlossaryStore(new MemoryGlossaryDriver());
}

function makeDigest(overrides: Partial<PageDigest> = {}): PageDigest {
  return {
    url: "https://www.wowhead.com/guide/midnight/patch-12-1-7",
    title: "WoW Patch 12.1.7 Overview",
    headings: ["Turbulent Timeways", "Midnight Rewards"],
    sampleParagraphs: [],
    ...overrides
  };
}

describe("GlossaryStore real-world contexts, precedence, and tombstones", () => {
  test("creates contexts, matches by displayName/aliases/slug, and enforces user > pack > auto precedence", async () => {
    const store = createStore();

    // Auto-learned verified terms first
    const autoRes = await store.ingestAutoTerms({
      targetLanguage: "zh-CN",
      contextName: "World of Warcraft",
      aliases: ["WoW", "魔兽世界"],
      entries: [
        {
          source: "Turbulent Timeways",
          target: "动荡时光之路",
          canonicalName: "Turbulent Timeways",
          verified: true,
          sourceType: "web"
        },
        {
          source: "Midnight",
          target: "至暗之夜",
          canonicalName: "World of Warcraft: Midnight",
          verified: true,
          sourceType: "official"
        }
      ]
    });
    expect(autoRes.inserted).toBe(2);

    // Matches via alias ("魔兽世界") and title ("WoW Patch 12.1.7")
    const matched = await store.matchContextsForPage(
      makeDigest({ title: "魔兽世界 12.1.7 更新前瞻" })
    );
    expect(matched.length).toBeGreaterThanOrEqual(1);
    expect(matched[0]!.displayName).toBe("World of Warcraft");

    // User corrects "Turbulent Timeways" -> "紊乱时间流"
    const upsertRes = await store.upsertUserTerm({
      targetLanguage: "zh-CN",
      contextId: matched[0]!.id,
      source: "Turbulent Timeways",
      target: "紊乱时间流",
      note: "Official Simplified Chinese event name"
    });
    expect(upsertRes.entry.originLayer).toBe("user");
    expect(upsertRes.entry.target).toBe("紊乱时间流");

    // Subsequent auto-ingestion with worse translation MUST NOT overwrite user entry
    const retryAuto = await store.ingestAutoTerms({
      targetLanguage: "zh-CN",
      contextId: matched[0]!.id,
      contextName: "World of Warcraft",
      entries: [
        {
          source: "Turbulent Timeways",
          target: "动荡时光之路",
          verified: true,
          sourceType: "official"
        }
      ]
    });
    expect(retryAuto.skipped).toBe(1);

    // Subsequent pack ingestion MUST NOT overwrite user entry either,
    // but SHOULD upgrade an existing auto entry ("Midnight") and insert new pack terms ("Forever")
    const packResult = await store.ingestPackEntries({
      pack: {
        id: "games-wow-v1",
        broadCategory: "gaming",
        targetLanguage: "zh-CN",
        version: "1.0.0",
        enabled: true,
        entryCount: 3,
        installedAt: Date.now()
      },
      context: {
        id: matched[0]!.id,
        displayName: "World of Warcraft"
      },
      entries: [
        { source: "Turbulent Timeways", target: "错误包译文", verified: true, sourceType: "official" },
        { source: "Midnight", target: "至暗之夜（资料片）", verified: true, sourceType: "official" },
        { source: "Forever", target: "无限", verified: true, sourceType: "official" }
      ]
    });
    expect(packResult.skipped).toBe(1);
    expect(packResult.updated).toBe(1);
    expect(packResult.inserted).toBe(1);

    const tt = await store.lookupTerm({
      contextIds: [matched[0]!.id],
      targetLanguage: "zh-CN",
      term: "Turbulent Timeways"
    });
    expect(tt?.target).toBe("紊乱时间流");
    expect(tt?.originLayer).toBe("user");

    const midnight = await store.lookupTerm({
      contextIds: [matched[0]!.id],
      targetLanguage: "zh-CN",
      term: "Midnight"
    });
    expect(midnight?.target).toBe("至暗之夜（资料片）");
    expect(midnight?.originLayer).toBe("pack");

    const forever = await store.lookupTerm({
      contextIds: [matched[0]!.id],
      targetLanguage: "zh-CN",
      term: "Forever"
    });
    expect(forever?.target).toBe("无限");
    expect(forever?.originLayer).toBe("pack");
  });

  test("tombstones prevent auto-ingest and pack-ingest from resurrecting deleted terms, while manual re-add restores them", async () => {
    const store = createStore();

    const { entry, context } = await store.upsertUserTerm({
      targetLanguage: "zh-CN",
      contextName: "World of Warcraft",
      source: "Forever",
      target: "永恒"
    });

    // Delete creates a tombstone
    const delRes = await store.deleteTerms([entry.id]);
    expect(delRes.deletedIds).toEqual([entry.id]);
    expect(
      await store.lookupTerm({
        contextIds: [context.id],
        targetLanguage: "zh-CN",
        term: "Forever"
      })
    ).toBeNull();

    // Auto-ingest must not resurrect tombstoned term
    await store.ingestAutoTerms({
      targetLanguage: "zh-CN",
      contextId: context.id,
      contextName: "World of Warcraft",
      entries: [{ source: "Forever", target: "永恒", verified: true, sourceType: "official" }]
    });
    expect(
      await store.lookupTerm({
        contextIds: [context.id],
        targetLanguage: "zh-CN",
        term: "Forever"
      })
    ).toBeNull();

    // Pack-ingest must not resurrect tombstoned term
    const packRes = await store.ingestPackEntries({
      pack: {
        id: "games-v1",
        broadCategory: "gaming",
        targetLanguage: "zh-CN",
        version: "1.0.0",
        enabled: true,
        entryCount: 1,
        installedAt: Date.now()
      },
      context: { id: context.id, displayName: "World of Warcraft" },
      entries: [{ source: "Forever", target: "永久服", verified: true, sourceType: "official" }]
    });
    expect(packRes.skipped).toBe(1);
    expect(
      await store.lookupTerm({
        contextIds: [context.id],
        targetLanguage: "zh-CN",
        term: "Forever"
      })
    ).toBeNull();

    // Explicit manual re-add clears tombstone and sets new translation
    const restored = await store.upsertUserTerm({
      targetLanguage: "zh-CN",
      contextId: context.id,
      source: "Forever",
      target: "无限"
    });
    expect(restored.entry.deleted).toBe(false);
    expect(restored.entry.target).toBe("无限");
    expect(
      (
        await store.lookupTerm({
          contextIds: [context.id],
          targetLanguage: "zh-CN",
          term: "Forever"
        })
      )?.target
    ).toBe("无限");
  });

  test("renaming a context preserves the old name as an alias and merging resolves conflicts by precedence", async () => {
    const store = createStore();

    const wowUser = await store.upsertUserTerm({
      targetLanguage: "zh-CN",
      contextName: "WoW",
      source: "Turbulent Timeways",
      target: "紊乱时间流"
    });

    // Rename "WoW" -> "魔兽世界"
    const renamed = await store.renameContext(wowUser.context.id, "魔兽世界");
    expect(renamed.displayName).toBe("魔兽世界");
    expect(renamed.aliases).toContain("WoW");

    // Matching by old name "WoW" still finds the renamed context
    const matched = await store.matchContextsForPage(
      makeDigest({ url: "https://example.com/raid", title: "WoW Raid Guide" })
    );
    expect(matched[0]?.id).toBe(wowUser.context.id);

    // Create a second context with an auto version of the same term + a unique term
    await store.ingestAutoTerms({
      targetLanguage: "zh-CN",
      contextName: "World of Warcraft",
      entries: [
        { source: "Turbulent Timeways", target: "动荡时光之路", verified: true, sourceType: "web" },
        { source: "Omnium Codex", target: "万奥宝典", verified: true, sourceType: "official" }
      ]
    });

    const snapBefore = await store.getSnapshot();
    const targetCtx = snapBefore.contexts.find((c) => c.displayName === "World of Warcraft")!;
    expect(targetCtx).toBeDefined();

    // Merge "魔兽世界" (has user override) into "World of Warcraft" (has auto term + Omnium Codex)
    const mergeRes = await store.mergeContexts(wowUser.context.id, targetCtx.id);
    expect(mergeRes.targetContext.id).toBe(targetCtx.id);
    expect(mergeRes.targetContext.aliases).toContain("魔兽世界");
    expect(mergeRes.targetContext.aliases).toContain("WoW");

    // User override won collision, and unique term stayed intact
    const mergedSnap = await store.getSnapshot();
    expect(mergedSnap.contexts).toHaveLength(1);
    expect(mergedSnap.entries).toHaveLength(2);
    const ttEntry = mergedSnap.entries.find(
      (e) => normalizeGlossaryTermKey(e.source) === normalizeGlossaryTermKey("Turbulent Timeways")
    );
    expect(ttEntry?.target).toBe("紊乱时间流");
    expect(ttEntry?.originLayer).toBe("user");
  });

  test("applyToBrief overlays live user overrides and removes tombstoned terms from cached briefs", async () => {
    const store = createStore();
    const { context } = await store.upsertUserTerm({
      targetLanguage: "zh-CN",
      contextName: "World of Warcraft",
      source: "Turbulent Timeways",
      target: "紊乱时间流",
      note: "Official CN localization"
    });
    const bad = await store.upsertUserTerm({
      targetLanguage: "zh-CN",
      contextName: "World of Warcraft",
      source: "BadTerm",
      target: "错误译文"
    });
    await store.deleteTerms([bad.entry.id]);

    const cachedBrief: TranslationBrief = {
      topic: "World of Warcraft Patch 12.1.7",
      tone: "gaming guide",
      glossary: [
        { source: "Turbulent Timeways", target: "动荡时光之路", verified: false },
        { source: "BadTerm", target: "错误译文", verified: false },
        { source: "Omnium Codex", target: "万奥宝典", verified: true }
      ]
    };

    const updatedBrief = await store.applyToBrief(cachedBrief, [context.id], "zh-CN");
    const map = new Map(updatedBrief.glossary.map((g) => [g.source, g]));

    expect(map.get("Turbulent Timeways")?.target).toBe("紊乱时间流");
    expect(map.get("Turbulent Timeways")?.sourceType).toBe("user");
    expect(map.get("Turbulent Timeways")?.verified).toBe(true);
    expect(map.get("Turbulent Timeways")?.note).toBe("Official CN localization");
    expect(map.has("BadTerm")).toBe(false);
    expect(map.get("Omnium Codex")?.target).toBe("万奥宝典");
  });

  test("migrates legacy domain glossaries once without overriding user terms and serializes patches cleanly", async () => {
    const store = createStore();

    // User already manually added one entry for the target context
    await store.upsertUserTerm({
      targetLanguage: "zh-CN",
      contextName: "World of Warcraft",
      source: "Forever",
      target: "无限"
    });

    const migratedCount = await store.migrateLegacyDomainGlossaries([
      {
        domainSlug: normalizeGlossaryContextId("World of Warcraft"),
        targetLanguage: "zh-CN",
        entries: [
          { source: "Forever", target: "永恒", verified: true, sourceType: "web" },
          {
            source: "Omnium Codex",
            target: "万奥宝典",
            canonicalName: "Omnium Codex",
            verified: true,
            sourceType: "official"
          }
        ]
      }
    ]);
    expect(migratedCount).toBe(1);

    // Second migration call is a no-op (idempotent flag)
    const secondRun = await store.migrateLegacyDomainGlossaries([
      {
        domainSlug: "other_game",
        targetLanguage: "zh-CN",
        entries: [{ source: "Foo", target: "福", verified: true, sourceType: "official" }]
      }
    ]);
    expect(secondRun).toBe(0);

    const ctxId = normalizeGlossaryContextId("World of Warcraft");
    const patch = await store.serializeContextPatch(ctxId, "zh-CN");
    expect(patch).not.toBeNull();
    expect(patch!.schemaVersion).toBe(1);
    expect(patch!.entries).toHaveLength(2);
    const foreverEntry = patch!.entries.find((e) => e.source === "Forever");
    expect(foreverEntry?.target).toBe("无限");
    expect(foreverEntry?.sourceType).toBe("user");
  });

  test("editing an entry source or moving terms across contexts updates cleanly", async () => {
    const store = createStore();
    const { entry } = await store.upsertUserTerm({
      targetLanguage: "zh-CN",
      contextName: "General",
      source: "Timeway",
      target: "时间流"
    });

    const edited = await store.upsertUserTerm({
      previousId: entry.id,
      targetLanguage: "zh-CN",
      contextName: "World of Warcraft",
      source: "Turbulent Timeways",
      target: "紊乱时间流"
    });
    expect(edited.invalidatedTerms).toContain("Timeway");
    expect(edited.invalidatedTerms).toContain("Turbulent Timeways");

    const snap = await store.getSnapshot();
    expect(snap.entries).toHaveLength(1);
    expect(snap.entries[0]!.source).toBe("Turbulent Timeways");

    const moved = await store.moveTerms([edited.entry.id], {
      contextName: "Blizzard Games"
    });
    expect(moved.movedCount).toBe(1);
    expect(moved.targetContext.displayName).toBe("Blizzard Games");

    const afterMove = await store.getSnapshot();
    expect(afterMove.entries[0]!.contextId).toBe(moved.targetContext.id);
  });

  test("getOverview and queryTerms support cursor pagination, filtering, sorting, and cache invalidation", async () => {
    const store = createStore();

    // Seed 35 auto terms across two contexts plus 2 user terms
    await store.ingestAutoTerms({
      targetLanguage: "zh-CN",
      contextName: "World of Warcraft",
      aliases: ["WoW", "魔兽世界"],
      entries: Array.from({ length: 30 }, (_, idx) => ({
        source: `WoW Term ${String(idx + 1).padStart(2, "0")}`,
        target: `魔兽术语 ${idx + 1}`,
        verified: true,
        sourceType: "official"
      }))
    });

    await store.ingestAutoTerms({
      targetLanguage: "zh-TW",
      contextName: "Kubernetes",
      aliases: ["k8s"],
      entries: Array.from({ length: 5 }, (_, idx) => ({
        source: `K8s Term ${idx + 1}`,
        target: `容器術語 ${idx + 1}`,
        verified: true,
        sourceType: "web"
      }))
    });

    const userRes = await store.upsertUserTerm({
      targetLanguage: "zh-CN",
      contextName: "World of Warcraft",
      source: "Turbulent Timeways",
      target: "紊乱时间流",
      note: "Patch 12.1.7 event"
    });

    const overview = await store.getOverview();
    expect(overview.stats.totalTerms).toBe(36);
    expect(overview.stats.contextCount).toBe(2);
    expect(overview.stats.userTerms).toBe(1);
    expect(overview.stats.autoTerms).toBe(35);
    expect(overview.stats.languages).toEqual(["zh-CN", "zh-TW"]);

    // Default cursor fast-path page 1 (25 items) and page 2 (11 items)
    const page1 = await store.queryTerms({ page: 1, pageSize: 25 });
    expect(page1.totalMatching).toBe(36);
    expect(page1.totalPages).toBe(2);
    expect(page1.page).toBe(1);
    expect(page1.items).toHaveLength(25);
    expect(page1.contextNames[userRes.context.id]).toBe("World of Warcraft");

    const page2 = await store.queryTerms({ page: 2, pageSize: 25 });
    expect(page2.items).toHaveLength(11);
    expect(page2.page).toBe(2);

    // Out-of-range page clamps cleanly to last page
    const clamped = await store.queryTerms({ page: 99, pageSize: 25 });
    expect(clamped.page).toBe(2);
    expect(clamped.items).toHaveLength(11);

    // Search matches note, target, and context alias
    const byNote = await store.queryTerms({ search: "12.1.7" });
    expect(byNote.totalMatching).toBe(1);
    expect(byNote.items[0]!.source).toBe("Turbulent Timeways");

    const byAlias = await store.queryTerms({ search: "k8s" });
    expect(byAlias.totalMatching).toBe(5);

    // Origin + context + sorting by source asc/desc
    const manualOnly = await store.queryTerms({ origin: "user" });
    expect(manualOnly.totalMatching).toBe(1);
    expect(manualOnly.items[0]!.id).toBe(userRes.entry.id);

    const sortedDesc = await store.queryTerms({
      contextId: normalizeGlossaryContextId("Kubernetes"),
      sortBy: "source",
      sortDir: "desc",
      pageSize: 3
    });
    expect(sortedDesc.totalMatching).toBe(5);
    expect(sortedDesc.totalPages).toBe(2);
    expect(sortedDesc.items.map((e) => e.source)).toEqual([
      "K8s Term 5",
      "K8s Term 4",
      "K8s Term 3"
    ]);

    // Deleting a term invalidates cached overview counts immediately
    await store.deleteTerms([userRes.entry.id]);
    const overviewAfterDelete = await store.getOverview();
    expect(overviewAfterDelete.stats.totalTerms).toBe(35);
    expect(overviewAfterDelete.stats.userTerms).toBe(0);
  });
});

describe("PersistentTranslationCache surgical glossary invalidation", () => {
  test("invalidates only cached entries referencing changed terms while preserving unrelated pages", async () => {
    const cache = new PersistentTranslationCache(new MemoryCacheDriver());

    const makeRow = (id: string, source: string, translated: string): SerializedIdentityCacheEntry => ({
      exactId: `e_${id}`,
      structuralId: `s_${id}`,
      contentId: `c_${id}`,
      source,
      translated,
      role: "paragraph",
      hasSlots: false,
      slotCount: 1,
      updatedAt: 1_700_000_000_000
    });

    await cache.mergeRouteEntries(
      "https://wowhead.com/guide/patch-12-1-7::zh-CN::balanced",
      [
        makeRow(
          "1",
          "Turbulent Timeways returns with new heroic rewards.",
          "动荡时光之路回归并带来新的英雄奖励。"
        ),
        makeRow(
          "1b",
          "Patch 12.1.7 launches next Tuesday after weekly maintenance.",
          "12.1.7 补丁将在下周二例行维护后上线。"
        )
      ],
      50
    );

    await cache.mergeRouteEntries(
      "https://wowhead.com/guide/patch-12-1-7::zh-TW::balanced",
      [
        makeRow(
          "1tw",
          "Turbulent Timeways returns with new heroic rewards.",
          "紊亂時間流回歸。"
        )
      ],
      50
    );

    await cache.mergeRouteEntries(
      "https://docs.python.org/3/tutorial::zh-CN::balanced",
      [
        makeRow(
          "2",
          "Python lists are mutable sequences used to store collections of homogeneous items.",
          "Python 列表是可变序列，用于存储同类型元素的集合。"
        )
      ],
      50
    );

    // Default-style brief keys end directly with `::<targetLanguage>` (no trailing `::`)
    await cache.putBrief(
      "https://wowhead.com/guide/patch-12-1-7::zh-CN",
      {
        domain: "World of Warcraft",
        summary: "WoW Patch 12.1.7 overview",
        tone: "guide",
        styleRules: [],
        glossary: [{ source: "Turbulent Timeways", target: "动荡时光之路" }]
      },
      50
    );

    const removed = await cache.invalidateEntriesMatchingTerms({
      terms: ["Turbulent Timeways"],
      targetLanguage: "zh-CN"
    });
    expect(removed).toBe(2);

    // Only the matching block was evicted; the sibling paragraph in the same route survived and re-encoded cleanly
    const wowRemaining = await cache.getRouteEntries(
      "https://wowhead.com/guide/patch-12-1-7::zh-CN::balanced",
      50
    );
    expect(wowRemaining).toHaveLength(1);
    expect(wowRemaining[0]!.exactId).toBe("e_1b");

    // Affected brief was evicted
    expect(
      await cache.getBrief("https://wowhead.com/guide/patch-12-1-7::zh-CN", 50)
    ).toBeNull();

    // Different target language remains untouched
    const wowTw = await cache.getRouteEntries(
      "https://wowhead.com/guide/patch-12-1-7::zh-TW::balanced",
      50
    );
    expect(wowTw).toHaveLength(1);

    // Unrelated Python docs page remains cached
    const pythonBundle = await cache.getRouteEntries(
      "https://docs.python.org/3/tutorial::zh-CN::balanced",
      50
    );
    expect(pythonBundle).toHaveLength(1);
    expect(pythonBundle[0]!.source).toContain("Python lists");
  });

  test("reuses verified auto terms across pages, matches batch slot text, consolidates sub-contexts, and reconciles stale caches cleanly", async () => {
    const store = new GlossaryStore(new MemoryGlossaryDriver());

    // 1. Ingest a verified auto term and verify `changedTerms` only reports newly inserted or target-changed terms
    const firstIngest = await store.ingestAutoTerms({
      targetLanguage: "zh-CN",
      contextName: "World of Warcraft",
      canonicalName: "World of Warcraft",
      entries: [
        {
          source: "Turbulent Timeways",
          target: "紊乱时间流",
          canonicalName: "Turbulent Timeways",
          entityType: "event",
          verified: true,
          sourceType: "official",
          confidence: "high",
          sourceUrl: "https://wow.blizzard.cn/news/turbulent-timeways"
        },
        {
          source: "Forever",
          target: "无限",
          canonicalName: "World of Warcraft: Forever",
          entityType: "game_edition",
          verified: true,
          sourceType: "official",
          confidence: "high"
        }
      ]
    });
    expect(firstIngest.changedTerms.map((t) => t.source)).toEqual([
      "Turbulent Timeways",
      "Forever"
    ]);

    // Re-ingesting the exact same verified target must NOT trigger churn
    const secondIngest = await store.ingestAutoTerms({
      targetLanguage: "zh-CN",
      contextName: "World of Warcraft",
      entries: [
        {
          source: "Turbulent Timeways",
          target: "紊乱时间流",
          verified: true,
          sourceType: "official",
          confidence: "high"
        }
      ]
    });
    expect(secondIngest.changedTerms).toEqual([]);

    // Fragmented sub-context already in the DB is still matched on Wowhead pages
    await store.ingestAutoTerms({
      targetLanguage: "zh-CN",
      contextName: "World of Warcraft: Timewalking",
      entries: [
        {
          source: "Mastery of Timeways",
          target: "精通时间流",
          verified: true,
          sourceType: "community",
          confidence: "high"
        }
      ]
    });
    const matchedCtxs = await store.matchContextsForPage(
      {
        url: "https://www.wowhead.com/guide/world-events/lorewalking-questlines-guides-rewards",
        lang: "en",
        title: "Lorewalking Questlines Overview - Wowhead",
        siteName: "Wowhead",
        description: "Guide to Lorewalking quests.",
        headings: ["Lorewalking"],
        sampleText: "Complete Lorewalking storylines.",
        candidateTerms: ["Lorewalking"]
      },
      {
        providerId: "wowhead",
        inferredContext: {
          domain: "World of Warcraft",
          franchise: "Warcraft",
          product: "World of Warcraft"
        },
        preferredDomains: ["wow.blizzard.cn"]
      }
    );
    const matchedIds = matchedCtxs.map((c) => c.id);
    expect(matchedIds).toContain("world_of_warcraft");
    expect(matchedIds).toContain("world_of_warcraft_timewalking");

    // 2. applyToBrief carries verified auto hits appearing in pageSignalText (including URL slugs & inline tags)
    // while NOT injecting unrelated auto terms absent from the page
    const applied = await store.applyToBrief(
      {
        domain: "World of Warcraft",
        summary: "Lorewalking guide",
        tone: "guide",
        styleRules: [],
        glossary: []
      },
      matchedIds,
      "zh-CN",
      "Related guide: <t0>Turbulent</t0> <t1>Timeways</t1> Rewards"
    );
    expect(applied.glossary.find((g) => g.source === "Turbulent Timeways")?.target).toBe(
      "紊乱时间流"
    );
    expect(applied.glossary.find((g) => g.source === "Forever")).toBeUndefined();

    // 3. matchEntriesForText catches terms in batch texts (across inline slots), enforces word boundaries,
    // excludes terms already in brief.glossary, and honors deleted tombstones
    const batchMatches = await store.matchEntriesForText({
      contextIds: matchedIds,
      targetLanguage: "zh-CN",
      texts: [
        "Unlock rewards during <t0>Turbulent Timeways</t0> and earn <t1>Mastery of Timeways</t1>.",
        "This legend lasted forevermore."
      ],
      excludeSources: ["Mastery of Timeways"]
    });
    expect(batchMatches.map((e) => e.source)).toEqual(["Turbulent Timeways"]);
    expect(batchMatches[0]?.target).toBe("紊乱时间流");

    // 4. Target-aware cache invalidation & one-time reconciliation evict stale Page 1 / Page 3 blocks
    // (including inline-slot variants) while preserving already-correct Page 2 blocks and word-boundary non-matches
    const cache = new PersistentTranslationCache(new MemoryCacheDriver());
    const makeRow = (id: string, source: string, translated: string): SerializedIdentityCacheEntry => ({
      exactId: `e_${id}`,
      structuralId: `s_${id}`,
      contentId: `c_${id}`,
      source,
      translated,
      role: "paragraph",
      hasSlots: source.includes("<t0>"),
      slotCount: 1,
      updatedAt: 1_700_000_000_000
    });

    await cache.mergeRouteEntries(
      "https://www.wowhead.com/guide/world-events/turbulent-timeways::zh-CN::balanced",
      [
        makeRow("p1", "<t0>Turbulent Timeways</t0> Guide", "<t0>动荡时光之路</t0>指南"),
        makeRow("p1_other", "This legend lasted forevermore.", "这个传说流传至今。")
      ],
      50
    );
    await cache.mergeRouteEntries(
      "https://www.wowhead.com/guide/world-events/timewalking::zh-CN::balanced",
      [makeRow("p2", "During Turbulent Timeways players gain bonus XP.", "在紊乱时间流期间玩家获得额外经验。")],
      50
    );
    await cache.mergeRouteEntries(
      "https://www.wowhead.com/guide/world-events/lorewalking::zh-CN::balanced",
      [makeRow("p3", "See also: Turbulent Timeways", "另见：湍流时光之路")],
      50
    );

    const reconciled1 = await store.reconcilePersistentCacheOnce((params) =>
      cache.invalidateEntriesMatchingTerms(params)
    );
    expect(reconciled1).toBe(2);

    // Second invocation is an idempotent no-op
    const reconciled2 = await store.reconcilePersistentCacheOnce((params) =>
      cache.invalidateEntriesMatchingTerms(params)
    );
    expect(reconciled2).toBe(0);

    // Page 1 stale block evicted, but word-boundary non-match ("forevermore") survived!
    const p1Remaining = await cache.getRouteEntries(
      "https://www.wowhead.com/guide/world-events/turbulent-timeways::zh-CN::balanced",
      50
    );
    expect(p1Remaining.map((r) => r.exactId)).toEqual(["e_p1_other"]);

    // Page 2 already-correct block ("紊乱时间流") survived!
    const p2Remaining = await cache.getRouteEntries(
      "https://www.wowhead.com/guide/world-events/timewalking::zh-CN::balanced",
      50
    );
    expect(p2Remaining).toHaveLength(1);
    expect(p2Remaining[0]?.translated).toContain("紊乱时间流");

    // Page 3 stale block ("湍流时光之路") evicted!
    const p3Remaining = await cache.getRouteEntries(
      "https://www.wowhead.com/guide/world-events/lorewalking::zh-CN::balanced",
      50
    );
    expect(p3Remaining).toEqual([]);
  });

  test("matches conservative multi-word typos/plurals without false positives on versions or short words", () => {
    const tt = compileTermMatcher("Turbulent Timeways", { expectedTarget: "紊乱时间流" })!;
    expect(tt.isMultiWord).toBe(true);

    // Positive: exact, typo ("Turbulant Timeways"), transposition, singular inflection, hyphenated
    expect(tt.match("Turbulant Timeways", "turbulant timeways")).toBe(true);
    expect(tt.match("Tubrulent Timeways", "tubrulent timeways")).toBe(true);
    expect(tt.match("Turbulent Timeway", "turbulent timeway")).toBe(true);
    expect(tt.match("turbulent-timeways", "turbulent-timeways")).toBe(true);
    expect(tt.matchStandalone("Turbulant Timeways", "turbulant timeways")).toBe(true);
    expect(tt.matchStandalone("See Turbulant Timeways Guide", "see turbulant timeways guide")).toBe(
      false
    );

    // Negative guards: double mismatch, cross-punctuation, versioned phrases, short-word typos, single-word typos
    expect(tt.match("Turbulant Timeway", "turbulant timeway")).toBe(false);
    expect(tt.match("Turbulant. Timeways", "turbulant. timeways")).toBe(false);

    const patch = compileTermMatcher("Patch 12.1.7 Decor")!;
    expect(patch.match("Patch 12.1.7 Mounts", "patch 12.1.7 mounts")).toBe(false);
    expect(patch.match("Patch 12.1.6 Decor", "patch 12.1.6 decor")).toBe(false);

    const shortWord = compileTermMatcher("Black Temple")!;
    expect(shortWord.match("Blank Temple", "blank temple")).toBe(false);

    const single = compileTermMatcher("Forever", { expectedTarget: "无限" })!;
    expect(single.isMultiWord).toBe(false);
    expect(single.match("Foresaw", "foresaw")).toBe(false);
    expect(single.matchStandalone("Forever!", "forever!")).toBe(true);
    expect(single.matchStandalone("Go forever", "go forever")).toBe(false);
  });

  test("reconcilePersistentCacheOnce handles multi-context precedence, multi-target acceptance, typo variants, and retry-on-error", async () => {
    const store = new GlossaryStore({ driver: new MemoryGlossaryDriver() });

    // Auto term in Context A + typo variant cached on lorewalking
    await store.ingestAutoTerms({
      targetLanguage: "zh-CN",
      contextName: "World of Warcraft",
      entries: [
        {
          source: "Turbulent Timeways",
          target: "紊乱时间流",
          verified: true,
          sourceType: "official",
          confidence: "high"
        },
        {
          source: "Shadowlands",
          target: "暗影国度",
          verified: true,
          sourceType: "official",
          confidence: "high"
        },
        {
          source: "Midnight",
          target: "午夜",
          verified: true,
          sourceType: "community",
          confidence: "high"
        }
      ]
    });

    // Context B has an alternative auto target for Shadowlands AND a user override for Midnight
    await store.ingestAutoTerms({
      targetLanguage: "zh-CN",
      contextName: "Warcraft Lore",
      entries: [
        {
          source: "Shadowlands",
          target: "暗影界",
          verified: true,
          sourceType: "community",
          confidence: "high"
        }
      ]
    });
    await store.upsertUserTerm({
      targetLanguage: "zh-CN",
      contextName: "World of Warcraft",
      source: "Midnight",
      target: "至暗之夜"
    });

    const cache = new PersistentTranslationCache({ driver: new MemoryCacheDriver() });
    const makeRow = (id: string, source: string, translated: string): SerializedIdentityCacheEntry => ({
      exactId: `e_${id}`,
      structuralId: `s_${id}`,
      contentId: `c_${id}`,
      source,
      translated,
      role: "nav",
      hasSlots: false,
      slotCount: 1,
      updatedAt: 1_700_000_000_000
    });

    const routeKey = "https://www.wowhead.com/guide/world-events/lorewalking::zh-CN::balanced";
    await cache.mergeRouteEntries(
      routeKey,
      [
        makeRow("typo_wrong", "Turbulant Timeways", "湍流时光之路"),
        makeRow("typo_right", "Turbulant Timeways Event", "紊乱时间流活动"),
        makeRow("sl_ok_a", "Shadowlands Overview", "暗影国度概览"),
        makeRow("sl_ok_b", "Shadowlands Guide", "暗影界指南"),
        makeRow("sl_bad", "Shadowlands Rewards", "阴影之地奖励"),
        makeRow("mid_auto_old", "Midnight Expansion", "午夜资料片"),
        makeRow("mid_user_ok", "Midnight Features", "至暗之夜特色")
      ],
      50
    );

    // Transient failure must NOT mark reconciliation complete
    await expect(
      store.reconcilePersistentCacheOnce(async () => {
        throw new Error("Transient IDB failure");
      })
    ).rejects.toThrow("Transient IDB failure");

    // Retry succeeds and evicts typo_wrong, sl_bad, and mid_auto_old while keeping all valid blocks
    const removed = await store.reconcilePersistentCacheOnce((params) =>
      cache.invalidateEntriesMatchingTerms({ ...params, throwOnError: true })
    );
    expect(removed).toBe(3);

    const remaining = await cache.getRouteEntries(routeKey, 50);
    expect(remaining.map((r) => r.exactId).sort()).toEqual([
      "e_mid_user_ok",
      "e_sl_ok_a",
      "e_sl_ok_b",
      "e_typo_right"
    ]);
  });

  test("read-time staleness guard rejects stale typo/standalone/multi-word cache hits without thrashing single-word prose", async () => {
    const store = new GlossaryStore({ driver: new MemoryGlossaryDriver(), now: () => 2_000 });
    await store.ingestAutoTerms({
      targetLanguage: "zh-CN",
      contextName: "World of Warcraft",
      entries: [
        {
          source: "Turbulent Timeways",
          target: "紊乱时间流",
          verified: true,
          sourceType: "official",
          confidence: "high"
        },
        {
          source: "Forever",
          target: "无限",
          verified: true,
          sourceType: "official",
          confidence: "high"
        }
      ]
    });

    const matchers = await store.compileReadTimeMatchersForContexts(["world_of_warcraft"], "zh-CN");
    expect(matchers).toHaveLength(2);

    // Even with cachedUpdatedAt > glossary.updatedAt (3000 > 2000):
    // 1. Standalone typo "Turbulant Timeways" -> "湍流时光之路" is rejected
    expect(
      findStaleReadTimeMatchers("Turbulant Timeways", "湍流时光之路", matchers, 3_000).map(
        (m) => m.term
      )
    ).toEqual(["Turbulent Timeways"]);
    // 2. Multi-word CJK drift in a sentence is rejected
    expect(
      isCachedBlockStaleAtReadTime(
        "Earn rewards during Turbulant Timeways",
        "在湍流时光之路期间获取奖励",
        matchers,
        3_000
      )
    ).toBe(true);
    // 3. Standalone single-word term "Forever" -> "永恒" is rejected
    expect(isCachedBlockStaleAtReadTime("Forever", "永恒", matchers, 3_000)).toBe(true);
    // 4. Single-word prose homograph ("last forever") newer than glossary is PRESERVED (zero thrash)
    expect(
      isCachedBlockStaleAtReadTime(
        "This buff does not last forever.",
        "此增益不会永久持续。",
        matchers,
        3_000
      )
    ).toBe(false);
    // 5. Same prose block OLDER than glossary (1000 < 2000) is checked once and refreshed
    expect(
      isCachedBlockStaleAtReadTime(
        "This buff does not last forever.",
        "此增益不会永久持续。",
        matchers,
        1_000
      )
    ).toBe(true);
    // 6. Already-correct translation is preserved
    expect(isCachedBlockStaleAtReadTime("Turbulant Timeways", "紊乱时间流", matchers, 1_000)).toBe(
      false
    );

    // Verify L3 lookupContentEntriesWithFallback rejects and self-heals stale content records
    const cache = new PersistentTranslationCache({
      driver: new MemoryCacheDriver(),
      now: () => 3_000
    });
    await cache.indexContentFromIdentityEntries({
      origin: "https://www.wowhead.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-4.1",
      translationStyle: "balanced",
      maxSizeMb: 50,
      entries: [
        {
          exactId: "c1",
          structuralId: "cs1",
          contentId: "cc1",
          source: "Learn about Turbulant Timeways rewards and mount drops.",
          translated: "了解湍流时光之路奖励和坐骑掉落。",
          role: "paragraph",
          hasSlots: false,
          slotCount: 1,
          updatedAt: 3_000
        },
        {
          exactId: "c2",
          structuralId: "cs2",
          contentId: "cc2",
          source: "This buff does not last forever in dungeon runs.",
          translated: "此增益在地下城中不会永久持续。",
          role: "paragraph",
          hasSlots: false,
          slotCount: 1,
          updatedAt: 3_000
        }
      ]
    });

    const l3 = await cache.lookupContentEntriesWithFallback({
      origin: "https://www.wowhead.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-4.1",
      translationStyle: "balanced",
      maxSizeMb: 50,
      staleMatchers: matchers,
      items: [
        {
          id: "b1",
          source: "Learn about Turbulant Timeways rewards and mount drops.",
          role: "paragraph",
          hasSlots: false,
          slotCount: 1
        },
        {
          id: "b2",
          source: "This buff does not last forever in dungeon runs.",
          role: "paragraph",
          hasSlots: false,
          slotCount: 1
        }
      ]
    });
    expect(l3.hits.b1).toBeUndefined();
    expect(l3.hits.b2).toBe("此增益在地下城中不会永久持续。");

    // Background deletion permanently self-healed b1 from content_index
    await new Promise((resolve) => setTimeout(resolve, 0));
    const l3AfterHeal = await cache.lookupContentEntriesWithFallback({
      origin: "https://www.wowhead.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-4.1",
      translationStyle: "balanced",
      maxSizeMb: 50,
      items: [
        {
          id: "b1",
          source: "Learn about Turbulant Timeways rewards and mount drops.",
          role: "paragraph",
          hasSlots: false,
          slotCount: 1
        }
      ]
    });
    expect(l3AfterHeal.hits.b1).toBeUndefined();

    // Verify TranslationIdentityCache.pruneStaleForRead evicts stale entries while keeping fresh ones
    const idCache = new TranslationIdentityCache();
    const scope: IdentityCacheScope = {
      routeScopeKey: "https://www.wowhead.com/guide/lorewalking::zh-CN::default",
      originUiScopeKey: "https://www.wowhead.com::zh-CN::default"
    };
    const makeId = (id: string, source: string): BlockIdentity => ({
      exactId: `e_${id}`,
      structuralId: `s_${id}`,
      contentId: `c_${id}`,
      normalizedSource: source,
      role: "nav",
      hasSlots: false,
      slotCount: 1,
      ariaRole: "",
      siblingTokens: [],
      isReusableUi: true
    });
    idCache.hydrate(scope, {
      modelId: "default",
      routeEntries: [
        {
          exactId: "e_bad",
          structuralId: "s_bad",
          contentId: "c_bad",
          source: "Turbulant Timeways",
          translated: "湍流时光之路",
          role: "nav",
          hasSlots: false,
          slotCount: 1,
          updatedAt: 3_000
        },
        {
          exactId: "e_good",
          structuralId: "s_good",
          contentId: "c_good",
          source: "Lorewalking",
          translated: "游学探奇",
          role: "nav",
          hasSlots: false,
          slotCount: 1,
          updatedAt: 3_000
        }
      ],
      originUiEntries: []
    });
    expect(idCache.pruneStaleForRead(matchers)).toBe(1);
    expect(idCache.lookup(scope, makeId("bad", "Turbulant Timeways"))).toBeNull();
    expect(idCache.lookup(scope, makeId("good", "Lorewalking"))?.translated).toBe("游学探奇");
  });
});
