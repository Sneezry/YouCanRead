import { describe, expect, test } from "bun:test";
import {
  buildContentIndexKey,
  compressJsonPayload,
  computeContentFingerprint128,
  decodeIdentityEntries,
  decompressJsonPayload,
  DEFAULT_CACHE_MAX_SIZE_MB,
  encodeIdentityEntries,
  isEligibleForContentIndex,
  MAX_CACHE_MAX_SIZE_MB,
  MemoryCacheDriver,
  normalizeCacheMaxSizeMb,
  PersistentTranslationCache,
  SLIDING_REFRESH_MIN_INTERVAL_MS
} from "../src/shared/persistentCache.js";
import {
  extractStyleFromCacheKey,
  getFallbackTranslationStyles,
  getStyleCacheSuffix
} from "../src/shared/translationStyle.js";
import type { SerializedIdentityCacheEntry, TranslationBrief } from "../src/shared/types.js";
import {
  extractDomainFromCacheKey,
  extractDomainFromUrl,
  LOCAL_FILE_CACHE_DOMAIN
} from "../src/shared/urlRoute.js";

function makeEntry(
  idx: number,
  overrides: Partial<SerializedIdentityCacheEntry> = {}
): SerializedIdentityCacheEntry {
  return {
    exactId: `e_${idx}`,
    structuralId: `s_${idx}`,
    contentId: `c_${idx}`,
    source:
      overrides.source ??
      `This is realistic English paragraph number ${idx} explaining how persistent caching saves tokens across browser restarts.`,
    translated:
      overrides.translated ??
      `这是第 ${idx} 段真实的中文译文，用来说明持久化缓存如何在浏览器重启后持续节省 Token 消耗。`,
    role: overrides.role ?? "paragraph",
    hasSlots: overrides.hasSlots ?? false,
    slotCount: overrides.slotCount ?? 1,
    updatedAt: overrides.updatedAt ?? 1_700_000_000_000 + idx,
    ...(overrides.ariaRole ? { ariaRole: overrides.ariaRole } : {}),
    ...(overrides.siblingTokens ? { siblingTokens: overrides.siblingTokens } : {})
  };
}

describe("persistentCache compression & compact wire format", () => {
  test("deflate-raw compresses realistic route bundles significantly and roundtrips losslessly", async () => {
    const entries: SerializedIdentityCacheEntry[] = Array.from({ length: 60 }, (_, i) =>
      makeEntry(i, {
        hasSlots: i % 3 === 0,
        slotCount: i % 3 === 0 ? 3 : 1,
        ariaRole: i % 5 === 0 ? "menuitem" : undefined,
        siblingTokens: i % 5 === 0 ? ["Profile", "Settings", "Sign out"] : undefined
      })
    );

    const encoded = encodeIdentityEntries(entries);
    const { bytes, rawBytes, compressed } = await compressJsonPayload(encoded);
    expect(compressed).toBe(true);
    expect(bytes.byteLength).toBeLessThan(rawBytes * 0.45);

    const decodedRaw = await decompressJsonPayload<unknown>(bytes, compressed);
    const restored = decodeIdentityEntries(decodedRaw);
    expect(restored).toEqual(entries);
  });

  test("skips compression for tiny payloads below threshold", async () => {
    const tiny = { ok: true, v: 1 };
    const { bytes, rawBytes, compressed } = await compressJsonPayload(tiny);
    expect(compressed).toBe(false);
    expect(bytes.byteLength).toBe(rawBytes);
    expect(await decompressJsonPayload(bytes, compressed)).toEqual(tiny);
  });

  test("normalizes user cache size limits cleanly within [0, 200] MB", () => {
    expect(normalizeCacheMaxSizeMb(undefined)).toBe(DEFAULT_CACHE_MAX_SIZE_MB);
    expect(normalizeCacheMaxSizeMb(Number.NaN)).toBe(DEFAULT_CACHE_MAX_SIZE_MB);
    expect(normalizeCacheMaxSizeMb(-20)).toBe(0);
    expect(normalizeCacheMaxSizeMb(0)).toBe(0);
    expect(normalizeCacheMaxSizeMb(25)).toBe(25);
    expect(normalizeCacheMaxSizeMb(50)).toBe(50);
    expect(normalizeCacheMaxSizeMb(500)).toBe(MAX_CACHE_MAX_SIZE_MB);
  });
});

describe("persistentCache L1/L2/L3 indexing & polysemy guards", () => {
  test("L3 eligibility rejects short ambiguous labels and placeholders, accepts self-contained sentences", () => {
    expect(isEligibleForContentIndex({ source: "Close", role: "ui" })).toBe(false);
    expect(isEligibleForContentIndex({ source: "Charge", role: "ui" })).toBe(false);
    expect(isEligibleForContentIndex({ source: "View all comments", role: "ui" })).toBe(false);
    expect(
      isEligibleForContentIndex({
        source: "Search across all repositories and pull requests on GitHub",
        role: "placeholder"
      })
    ).toBe(false);

    expect(
      isEligibleForContentIndex({
        source:
          "Browser extensions can request unlimitedStorage to keep IndexedDB translation caches safely beyond 10 MB.",
        role: "paragraph"
      })
    ).toBe(true);

    expect(
      isEligibleForContentIndex({
        source: "这是一个足够长且语义完整的中文长句，用于跨页面内容指纹匹配而不会发生歧义。",
        role: "paragraph"
      })
    ).toBe(true);
  });

  test("persists and merges L1 route bundles, L2 origin UI bundles, briefs, and origin glossaries", async () => {
    let now = 1_700_000_000_000;
    const driver = new MemoryCacheDriver();
    const cache = new PersistentTranslationCache({ driver, now: () => now });

    const routeScope = "https://example.com/posts/1::zh-CN::gpt-5";
    const uiScope = "https://example.com::zh-CN::gpt-5";
    const briefScope = "https://example.com/posts/1::zh-CN";
    const glossaryScope = "https://example.com::zh-CN";

    await cache.mergeRouteEntries(routeScope, [makeEntry(1), makeEntry(2)], 50);
    await cache.mergeRouteEntries(
      routeScope,
      [makeEntry(2, { translated: "第 2 段已更新译文" }), makeEntry(3)],
      50
    );

    const routeEntries = await cache.getRouteEntries(routeScope, 50);
    expect(routeEntries.length).toBe(3);
    expect(routeEntries.find((e) => e.exactId === "e_2")?.translated).toBe("第 2 段已更新译文");

    // Different model ID is strictly isolated
    expect(
      await cache.getRouteEntries("https://example.com/posts/1::zh-CN::claude-sonnet", 50)
    ).toEqual([]);

    await cache.mergeOriginUiEntries(
      uiScope,
      [makeEntry(10, { source: "Pull requests", translated: "拉取请求", role: "ui" })],
      50
    );
    const uiEntries = await cache.getOriginUiEntries(uiScope, 50);
    expect(uiEntries).toHaveLength(1);
    expect(uiEntries[0]?.translated).toBe("拉取请求");

    const brief: TranslationBrief = {
      domain: "Cryptography",
      summary: "Joint statement on recent advances in post-quantum cryptography.",
      tone: "Formal technical",
      styleRules: ["Keep cryptographic standard names in English"],
      glossary: [{ source: "ML-KEM", target: "ML-KEM" }]
    };
    await cache.putBrief(briefScope, brief, 50);
    expect(await cache.getBrief(briefScope, 50)).toEqual(brief);

    await cache.mergeOriginGlossary(
      glossaryScope,
      [{ source: "Zero-Knowledge", target: "零知识证明" }],
      50
    );
    await cache.mergeOriginGlossary(
      glossaryScope,
      [{ source: "Post-Quantum", target: "后量子" }],
      50
    );
    const glossary = await cache.getOriginGlossary(glossaryScope, 50);
    expect(glossary).toHaveLength(2);

    const stats = await cache.getStats(50);
    expect(stats.routeBundleCount).toBe(1);
    expect(stats.originUiBundleCount).toBe(1);
    expect(stats.briefCount).toBe(1);
    expect(stats.glossaryCount).toBe(1);
    expect(stats.totalBytes).toBeGreaterThan(0);
  });

  test("L3 cross-page content index matches same-origin long text, checks slot shape, and isolates origins", async () => {
    let now = 1_700_000_000_000;
    const driver = new MemoryCacheDriver();
    const cache = new PersistentTranslationCache({ driver, now: () => now });

    const longSentence =
      "We recommend migrating production services to post-quantum key exchange algorithms before the deadline.";
    const slottedSentence =
      "<t0>Important notice:</t0> <t1>All legacy API keys will stop working after December 31, 2026.</t1>";

    await cache.indexContentFromIdentityEntries({
      origin: "https://docs.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      maxSizeMb: 50,
      entries: [
        makeEntry(1, { source: "Short UI", translated: "短界面", role: "ui" }),
        makeEntry(2, {
          source: longSentence,
          translated: "我们建议在截止日期前将生产服务迁移至后量子密钥交换算法。",
          role: "paragraph"
        }),
        makeEntry(3, {
          source: slottedSentence,
          translated: "<t0>重要提示：</t0> <t1>所有旧版 API 密钥将于 2026 年 12 月 31 日后停用。</t1>",
          role: "paragraph",
          hasSlots: true,
          slotCount: 2
        })
      ]
    });

    // Only the 2 long eligible entries were indexed; short UI was skipped
    const statsBefore = await cache.getStats(50);
    expect(statsBefore.contentEntryCount).toBe(2);

    // Same origin, whitespace-normalized match hits; wrong slotCount or other origin misses
    const hits = await cache.lookupContentEntries({
      origin: "https://docs.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      maxSizeMb: 50,
      items: [
        {
          id: "b1",
          source: "  " + longSentence.replace(" ", "   "),
          role: "paragraph",
          hasSlots: false,
          slotCount: 1
        },
        {
          id: "b2_ok",
          source: slottedSentence,
          role: "paragraph",
          hasSlots: true,
          slotCount: 2
        },
        {
          id: "b2_bad_slots",
          source: slottedSentence,
          role: "paragraph",
          hasSlots: true,
          slotCount: 3
        }
      ]
    });

    expect(hits.b1).toBe("我们建议在截止日期前将生产服务迁移至后量子密钥交换算法。");
    expect(hits.b2_ok).toBe(
      "<t0>重要提示：</t0> <t1>所有旧版 API 密钥将于 2026 年 12 月 31 日后停用。</t1>"
    );
    expect(hits.b2_bad_slots).toBeUndefined();

    // Different origin must not match
    const otherOriginHits = await cache.lookupContentEntries({
      origin: "https://other.example.org",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      maxSizeMb: 50,
      items: [
        {
          id: "b1",
          source: longSentence,
          role: "paragraph",
          hasSlots: false,
          slotCount: 1
        }
      ]
    });
    expect(otherOriginHits).toEqual({});

    // Fingerprint is deterministic 32-hex 128-bit digest
    const fp = computeContentFingerprint128({
      source: longSentence,
      role: "paragraph",
      hasSlots: false,
      slotCount: 1
    });
    expect(fp).toMatch(/^[0-9a-f]{32}$/);

    // Wait microtask for fire-and-forget touchContentMany hit accounting
    await Promise.resolve();
    const statsAfter = await cache.getStats(50);
    expect(statsAfter.hitCount).toBe(2);
    expect(statsAfter.savedChars).toBeGreaterThan(100);
  });

  test("isolates L3 content index entries by translationStyle while keeping balanced backward-compatible", async () => {
    const driver = new MemoryCacheDriver();
    const cache = new PersistentTranslationCache({ driver, now: () => 1_700_000_000_000 });
    const sentence =
      "Forum members debated whether deploying to production on Friday afternoon is brave or reckless.";

    expect(getStyleCacheSuffix(undefined)).toBe("");
    expect(getStyleCacheSuffix("balanced")).toBe("");
    expect(getStyleCacheSuffix("humorous")).toBe("::style=humorous");

    const defaultKey = buildContentIndexKey({
      origin: "https://forum.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      source: sentence,
      role: "paragraph",
      hasSlots: false,
      slotCount: 1
    });
    const balancedKey = buildContentIndexKey({
      origin: "https://forum.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      translationStyle: "balanced",
      source: sentence,
      role: "paragraph",
      hasSlots: false,
      slotCount: 1
    });
    const humorousKey = buildContentIndexKey({
      origin: "https://forum.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      translationStyle: "humorous",
      source: sentence,
      role: "paragraph",
      hasSlots: false,
      slotCount: 1
    });
    expect(balancedKey).toBe(defaultKey);
    expect(humorousKey).not.toBe(defaultKey);

    await cache.indexContentFromIdentityEntries({
      origin: "https://forum.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      translationStyle: "balanced",
      maxSizeMb: 50,
      entries: [
        makeEntry(1, {
          source: sentence,
          translated: "论坛成员讨论了周五下午部署到生产环境究竟是勇敢还是鲁莽。",
          role: "paragraph"
        })
      ]
    });
    await cache.indexContentFromIdentityEntries({
      origin: "https://forum.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      translationStyle: "humorous",
      maxSizeMb: 50,
      entries: [
        makeEntry(2, {
          source: sentence,
          translated: "大伙儿吵翻了：周五下午往线上推代码，到底是勇者无畏还是头铁找刺激？",
          role: "paragraph"
        })
      ]
    });

    const query = [
      { id: "q1", source: sentence, role: "paragraph" as const, hasSlots: false, slotCount: 1 }
    ];
    const balancedHits = await cache.lookupContentEntries({
      origin: "https://forum.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      translationStyle: "balanced",
      maxSizeMb: 50,
      items: query
    });
    const humorousHits = await cache.lookupContentEntries({
      origin: "https://forum.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      translationStyle: "humorous",
      maxSizeMb: 50,
      items: query
    });
    const professionalHits = await cache.lookupContentEntries({
      origin: "https://forum.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      translationStyle: "professional",
      maxSizeMb: 50,
      items: query
    });

    expect(balancedHits.q1).toBe("论坛成员讨论了周五下午部署到生产环境究竟是勇敢还是鲁莽。");
    expect(humorousHits.q1).toBe("大伙儿吵翻了：周五下午往线上推代码，到底是勇者无畏还是头铁找刺激？");
    expect(professionalHits).toEqual({});
  });
});

describe("persistentCache capacity-only retention & LRU quota enforcement", () => {
  test("never proactively expires or cleans records across all tiers while capacity is sufficient", async () => {
    let now = 1_700_000_000_000;
    const driver = new MemoryCacheDriver();
    const cache = new PersistentTranslationCache({ driver, now: () => now });

    const routeScope = "https://example.com/old-article::zh-CN::gpt-5";
    const uiScope = "https://example.com::zh-CN::gpt-5";
    const briefScope = "https://example.com/old-article::zh-CN";
    const glossaryScope = "https://example.com::zh-CN";
    const longEntry = makeEntry(1);

    await cache.mergeRouteEntries(routeScope, [longEntry], 50);
    await cache.mergeOriginUiEntries(
      uiScope,
      [makeEntry(2, { source: "Pull requests", translated: "拉取请求", role: "ui" })],
      50
    );
    await cache.indexContentFromIdentityEntries({
      origin: "https://example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      maxSizeMb: 50,
      entries: [longEntry]
    });
    const brief: TranslationBrief = {
      domain: "Tech",
      summary: "Summary",
      tone: "Neutral",
      styleRules: [],
      glossary: []
    };
    await cache.putBrief(briefScope, brief, 50);
    await cache.mergeOriginGlossary(
      glossaryScope,
      [{ source: "Rollup", target: "汇总" }],
      50
    );

    // Advance 400 days and perform another write + enforceLimit within cap
    now += 400 * 24 * 60 * 60 * 1000;
    await cache.mergeRouteEntries("https://example.com/new-article::zh-CN::gpt-5", [makeEntry(9)], 50);
    const statsAfter = await cache.enforceLimit(50);

    // Capacity is ample -> zero proactive cleanup ran
    expect(statsAfter.lastCleanupAt).toBe(0);
    expect(statsAfter.routeBundleCount).toBe(2);
    expect(statsAfter.originUiBundleCount).toBe(1);
    expect(statsAfter.contentEntryCount).toBe(1);
    expect(statsAfter.briefCount).toBe(1);
    expect(statsAfter.glossaryCount).toBe(1);

    // Every aged record remains readable and merges preserve old entries
    expect(await cache.getRouteEntries(routeScope, 50)).toHaveLength(1);
    expect(await cache.getOriginUiEntries(uiScope, 50)).toHaveLength(1);
    expect(await cache.getBrief(briefScope, 50)).toEqual(brief);
    expect(await cache.getOriginGlossary(glossaryScope, 50)).toEqual([
      { source: "Rollup", target: "汇总" }
    ]);
    const contentHits = await cache.lookupContentEntries({
      origin: "https://example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      maxSizeMb: 50,
      items: [
        {
          id: "q1",
          source: longEntry.source,
          role: "paragraph",
          hasSlots: false,
          slotCount: 1
        }
      ]
    });
    expect(contentHits.q1).toBe(longEntry.translated);

    // Merging new entries into an aged route preserves previous entries
    await cache.mergeRouteEntries(routeScope, [makeEntry(3)], 50);
    expect(await cache.getRouteEntries(routeScope, 50)).toHaveLength(2);
  });

  test("preserves legacy records whose stored expiresAt is in the past when under cap", async () => {
    let now = 1_700_000_000_000;
    const driver = new MemoryCacheDriver();
    const cache = new PersistentTranslationCache({
      driver,
      now: () => now,
      disableCompression: true
    });

    const routeScope = "https://legacy.test/post::zh-CN::gpt-5";
    await cache.mergeRouteEntries(routeScope, [makeEntry(1)], 50);

    // Simulate an older extension version having stored a finite past expiresAt
    const key = `r::v1::${routeScope}`;
    const existing = await driver.getBundle(key);
    expect(existing).not.toBeNull();
    await driver.putBundle({ ...existing!, expiresAt: now - 10_000 });

    now += 30 * 24 * 60 * 60 * 1000;
    const restored = await cache.getRouteEntries(routeScope, 50);
    expect(restored).toHaveLength(1);
    expect(restored[0]?.translated).toBe(makeEntry(1).translated);
  });

  test("does not evict while usage stays at or below maxBytes, and evicts LRU only when cap is exceeded", async () => {
    let now = 1_700_000_000_000;
    const driver = new MemoryCacheDriver();

    // Measure exact size of 3 bundles first so we can place the cap just above 3 bundles (>92% full)
    const probe = new PersistentTranslationCache({
      driver: new MemoryCacheDriver(),
      now: () => now,
      disableCompression: true
    });
    for (let i = 0; i < 3; i++) {
      await probe.mergeRouteEntries(`https://cap.test/p/${i}::zh-CN::gpt-5`, [makeEntry(i)], 50);
    }
    const threeBundleBytes = (await probe.getStats(50)).totalBytes;

    // Cap is only 32 bytes above 3 bundles (~98% full) -> still sufficient, must NOT evict!
    const cache = new PersistentTranslationCache({
      driver,
      now: () => now,
      disableCompression: true,
      maxBytesOverride: threeBundleBytes + 32
    });
    for (let i = 0; i < 3; i++) {
      now += SLIDING_REFRESH_MIN_INTERVAL_MS + 1000;
      await cache.mergeRouteEntries(`https://cap.test/p/${i}::zh-CN::gpt-5`, [makeEntry(i)], 50);
    }

    const beforeOverflow = await cache.getStats(50);
    expect(beforeOverflow.routeBundleCount).toBe(3);
    expect(beforeOverflow.lastCleanupAt).toBe(0);

    // Touch route 0 so route 1 becomes the least-recently-used entry
    now += SLIDING_REFRESH_MIN_INTERVAL_MS + 1000;
    expect(await cache.getRouteEntries("https://cap.test/p/0::zh-CN::gpt-5", 50)).toHaveLength(1);
    await Promise.resolve();

    // 4th bundle pushes totalBytes strictly over maxBytes -> triggers LRU eviction
    now += 1000;
    await cache.mergeRouteEntries("https://cap.test/p/3::zh-CN::gpt-5", [makeEntry(3)], 50);

    const afterOverflow = await cache.getStats(50);
    expect(afterOverflow.totalBytes).toBeLessThanOrEqual(threeBundleBytes + 32);
    expect(afterOverflow.lastCleanupAt).toBe(now);
    // Route 1 (oldest untouched) evicted first; touched route 0 and newest route 3 survive
    expect(await cache.getRouteEntries("https://cap.test/p/1::zh-CN::gpt-5", 50)).toEqual([]);
    expect(await cache.getRouteEntries("https://cap.test/p/0::zh-CN::gpt-5", 50)).toHaveLength(1);
    expect(await cache.getRouteEntries("https://cap.test/p/3::zh-CN::gpt-5", 50)).toHaveLength(1);
  });

  test("lowering cache limit below usage reclaims via LRU, keeping cap above usage leaves cache intact, and 0 MB clears", async () => {
    let now = 1_700_000_000_000;
    const driver = new MemoryCacheDriver();
    const cache = new PersistentTranslationCache({
      driver,
      now: () => now,
      disableCompression: true,
      bytesPerMb: 1024 // treat 1 MB setting unit as 1 KB for fast deterministic shrink verification
    });

    // Populate several routes + L3 entries (~35 KB under a 50-unit cap)
    for (let i = 0; i < 5; i++) {
      now += 10_000;
      const entries = Array.from({ length: 10 }, (_, j) => makeEntry(i * 100 + j));
      await cache.mergeRouteEntries(`https://shrink.test/r/${i}::zh-CN::gpt-5`, entries, 50);
      await cache.indexContentFromIdentityEntries({
        origin: "https://shrink.test",
        targetLanguage: "zh-CN",
        modelId: "gpt-5",
        entries,
        maxSizeMb: 50
      });
    }

    const before = await cache.getStats(50);
    expect(before.totalBytes).toBeGreaterThan(10 * 1024);
    expect(before.routeBundleCount).toBe(5);
    expect(before.contentEntryCount).toBe(50);

    // Enforcing a cap still above current usage (even far later) must not delete anything
    now += 90 * 24 * 60 * 60 * 1000;
    const untouched = await cache.enforceLimit(100);
    expect(untouched.totalBytes).toBe(before.totalBytes);
    expect(untouched.routeBundleCount).toBe(5);
    expect(untouched.contentEntryCount).toBe(50);
    expect(untouched.lastCleanupAt).toBe(0);

    // Lowering cap from 100 -> 10 reclaims storage immediately down to <= 10 KB via LRU
    const shrunk = await cache.enforceLimit(10);
    expect(shrunk.enabled).toBe(true);
    expect(shrunk.totalBytes).toBeLessThanOrEqual(10 * 1024);
    expect(shrunk.totalBytes).toBeLessThan(before.totalBytes);
    expect(shrunk.lastCleanupAt).toBe(now);
    // Newest route r/4 survives while oldest route r/0 was evicted
    expect(await cache.getRouteEntries("https://shrink.test/r/4::zh-CN::gpt-5", 10)).toHaveLength(
      10
    );
    expect(await cache.getRouteEntries("https://shrink.test/r/0::zh-CN::gpt-5", 10)).toEqual([]);

    // Disabling with 0 MB clears everything immediately and makes future writes no-op
    const disabled = await cache.enforceLimit(0);
    expect(disabled.enabled).toBe(false);
    expect(disabled.totalBytes).toBe(0);
    expect(disabled.bundleCount).toBe(0);
    expect(disabled.contentEntryCount).toBe(0);

    await cache.mergeRouteEntries("https://shrink.test/new::zh-CN::gpt-5", [makeEntry(999)], 0);
    expect(await cache.getRouteEntries("https://shrink.test/new::zh-CN::gpt-5", 0)).toEqual([]);
    expect((await cache.getStats(0)).totalBytes).toBe(0);
  });
});

describe("persistentCache style-change fallback & anti-pollution", () => {
  test("falls back read-only to the most recently used other-style cache across brief, L1, L2, and L3 without polluting primary style", async () => {
    let now = 1_700_000_000_000;
    const driver = new MemoryCacheDriver();
    const cache = new PersistentTranslationCache({
      driver,
      now: () => now,
      disableCompression: true
    });

    const routeBase = "https://news.example.com/post/42::zh-CN::gpt-5";
    const originBase = "https://news.example.com::zh-CN::gpt-5";
    const briefBase = "https://news.example.com/post/42::zh-CN";
    const paragraph =
      "Engineering teams shared lessons learned from migrating a multi-region queue to deterministic partitioning.";

    // Seed balanced cache at t=0
    await cache.putBrief(
      briefBase,
      { domain: "Tech", summary: "Balanced brief", tone: "Balanced", styleRules: [], glossary: [] },
      50
    );
    await cache.mergeRouteEntries(
      routeBase,
      [makeEntry(1, { source: paragraph, translated: "平衡风格译文：工程团队分享了经验。" })],
      50
    );
    await cache.mergeOriginUiEntries(
      originBase,
      [makeEntry(2, { source: "Comments", translated: "评论（平衡）", role: "ui" })],
      50
    );
    await cache.indexContentFromIdentityEntries({
      origin: "https://news.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      translationStyle: "balanced",
      maxSizeMb: 50,
      entries: [
        makeEntry(1, { source: paragraph, translated: "平衡风格译文：工程团队分享了经验。" })
      ]
    });

    // Seed casual cache later at t=+10s (more recent than balanced)
    now += 10_000;
    await cache.putBrief(
      `${briefBase}::style=casual`,
      { domain: "Tech", summary: "Casual brief", tone: "Casual", styleRules: [], glossary: [] },
      50
    );
    await cache.mergeRouteEntries(
      `${routeBase}::style=casual`,
      [makeEntry(1, { source: paragraph, translated: "轻松风格译文：团队聊了聊踩坑经历。" })],
      50
    );
    await cache.mergeOriginUiEntries(
      `${originBase}::style=casual`,
      [makeEntry(2, { source: "Comments", translated: "评论（轻松）", role: "ui" })],
      50
    );
    await cache.indexContentFromIdentityEntries({
      origin: "https://news.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      translationStyle: "casual",
      maxSizeMb: 50,
      entries: [
        makeEntry(1, { source: paragraph, translated: "轻松风格译文：团队聊了聊踩坑经历。" })
      ]
    });

    // Switch active style to "humorous" (uncached) with fallback enabled ("reuse")
    const fallbackStyles = getFallbackTranslationStyles("humorous");
    expect(fallbackStyles).toEqual(["balanced", "professional", "casual"]);

    const briefRes = await cache.getBriefWithFallback(
      `${briefBase}::style=humorous`,
      fallbackStyles.map((s) => `${briefBase}${getStyleCacheSuffix(s)}`),
      50
    );
    expect(briefRes?.isFallback).toBe(true);
    expect(briefRes?.brief.summary).toBe("Casual brief");

    const routeRes = await cache.getRouteEntriesWithFallback(
      `${routeBase}::style=humorous`,
      fallbackStyles.map((s) => `${routeBase}${getStyleCacheSuffix(s)}`),
      50
    );
    expect(routeRes.primary).toEqual([]);
    expect(routeRes.fallback).toHaveLength(1);
    expect(routeRes.fallback[0]?.translated).toBe("轻松风格译文：团队聊了聊踩坑经历。");

    const uiRes = await cache.getOriginUiEntriesWithFallback(
      `${originBase}::style=humorous`,
      fallbackStyles.map((s) => `${originBase}${getStyleCacheSuffix(s)}`),
      50
    );
    expect(uiRes.primary).toEqual([]);
    expect(uiRes.fallback[0]?.translated).toBe("评论（轻松）");

    const l3Res = await cache.lookupContentEntriesWithFallback({
      origin: "https://news.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      translationStyle: "humorous",
      fallbackStyles,
      maxSizeMb: 50,
      items: [{ id: "b1", source: paragraph, role: "paragraph", hasSlots: false, slotCount: 1 }]
    });
    expect(l3Res.hits.b1).toBe("轻松风格译文：团队聊了聊踩坑经历。");
    expect(l3Res.fallbackIds).toEqual(["b1"]);

    // Anti-pollution: switching to "update" mode (fallbackStyles = []) still sees NO humorous entries!
    expect(await cache.getBrief(`${briefBase}::style=humorous`, 50)).toBeNull();
    expect(await cache.getRouteEntries(`${routeBase}::style=humorous`, 50)).toEqual([]);
    const updateModeL3 = await cache.lookupContentEntriesWithFallback({
      origin: "https://news.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      translationStyle: "humorous",
      fallbackStyles: [],
      maxSizeMb: 50,
      items: [{ id: "b1", source: paragraph, role: "paragraph", hasSlots: false, slotCount: 1 }]
    });
    expect(updateModeL3.hits).toEqual({});
    expect(updateModeL3.fallbackIds).toEqual([]);

    // Once humorous IS cached, primary hit wins cleanly and is NOT flagged as fallback
    now += 5_000;
    await cache.indexContentFromIdentityEntries({
      origin: "https://news.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      translationStyle: "humorous",
      maxSizeMb: 50,
      entries: [
        makeEntry(1, { source: paragraph, translated: "幽默风格译文：这波迁移差点把队列整活了。" })
      ]
    });
    const primaryWin = await cache.lookupContentEntriesWithFallback({
      origin: "https://news.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      translationStyle: "humorous",
      fallbackStyles,
      maxSizeMb: 50,
      items: [{ id: "b1", source: paragraph, role: "paragraph", hasSlots: false, slotCount: 1 }]
    });
    expect(primaryWin.hits.b1).toBe("幽默风格译文：这波迁移差点把队列整活了。");
    expect(primaryWin.fallbackIds).toEqual([]);
  });
});

describe("persistentCache domain extraction, listing & single-domain clearing", () => {
  test("extracts normalized domains and styles across all key prefixes, IPv6, custom ports, and file://", () => {
    expect(extractDomainFromUrl("https://GitHub.com:443/Sneezry/YouCanRead")).toBe("github.com");
    expect(extractDomainFromUrl("http://localhost:3000/docs")).toBe("localhost:3000");
    expect(extractDomainFromUrl("http://[::1]:8080/test")).toBe("[::1]:8080");
    expect(extractDomainFromUrl("file:///C:/Users/demo/page.html")).toBe(LOCAL_FILE_CACHE_DOMAIN);
    expect(extractDomainFromUrl("chrome://extensions/")).toBeNull();

    expect(extractDomainFromCacheKey("r::v1::https://docs.example.com/guide::zh-CN::gpt-5")).toBe(
      "docs.example.com"
    );
    expect(
      extractDomainFromCacheKey("u::v1::http://[::1]:8080::zh-CN::gpt-5::style=humorous")
    ).toBe("[::1]:8080");
    expect(extractDomainFromCacheKey("b::v1::file:///tmp/demo.html::zh-CN::style=casual")).toBe(
      LOCAL_FILE_CACHE_DOMAIN
    );
    expect(extractDomainFromCacheKey("g::v1::https://news.ycombinator.com::zh-CN")).toBe(
      "news.ycombinator.com"
    );
    expect(
      extractDomainFromCacheKey(
        "c::https://docs.example.com:8443::zh-CN::gpt-5::style=professional::0123456789abcdef0123456789abcdef"
      )
    ).toBe("docs.example.com:8443");

    expect(extractStyleFromCacheKey("r::v1::https://a.com/p::zh-CN::gpt-5")).toBe("balanced");
    expect(extractStyleFromCacheKey("r::v1::https://a.com/p::zh-CN::gpt-5::style=humorous")).toBe(
      "humorous"
    );
    expect(extractStyleFromCacheKey("g::v1::https://a.com::zh-CN")).toBeNull();
  });

  test("lists domains with accurate summaries and clears a single domain across all tiers without affecting other domains", async () => {
    let now = 1_700_000_000_000;
    const driver = new MemoryCacheDriver();
    const cache = new PersistentTranslationCache({
      driver,
      now: () => now,
      disableCompression: true
    });

    // Populate docs.example.com across all 5 tiers and 2 styles
    const docsEntry = makeEntry(10);
    await cache.mergeRouteEntries("https://docs.example.com/a::zh-CN::gpt-5", [docsEntry], 50);
    await cache.mergeRouteEntries(
      "https://docs.example.com/a::zh-CN::gpt-5::style=humorous",
      [makeEntry(11)],
      50
    );
    await cache.mergeOriginUiEntries(
      "https://docs.example.com::zh-CN::gpt-5",
      [makeEntry(12, { source: "Search", translated: "搜索", role: "ui" })],
      50
    );
    await cache.indexContentFromIdentityEntries({
      origin: "https://docs.example.com",
      targetLanguage: "zh-CN",
      modelId: "gpt-5",
      maxSizeMb: 50,
      entries: [docsEntry]
    });
    await cache.putBrief(
      "https://docs.example.com/a::zh-CN",
      { domain: "Docs", summary: "Docs", tone: "Formal", styleRules: [], glossary: [] },
      50
    );
    await cache.mergeOriginGlossary(
      "https://docs.example.com::zh-CN",
      [{ source: "Hydration", target: "水合" }],
      50
    );

    // Populate another subdomain AND a different port on the same hostname
    now += 5_000;
    await cache.mergeRouteEntries("https://blog.example.com/p1::zh-CN::gpt-5", [makeEntry(20)], 50);
    await cache.mergeRouteEntries(
      "https://docs.example.com:8443/p1::zh-CN::gpt-5::style=casual",
      [makeEntry(30)],
      50
    );

    const listed = await cache.listDomains();
    expect(listed.map((d) => d.domain).sort()).toEqual([
      "blog.example.com",
      "docs.example.com",
      "docs.example.com:8443"
    ]);

    const docsSummary = await cache.getDomainSummary("https://docs.example.com/any/path");
    expect(docsSummary).not.toBeNull();
    expect(docsSummary?.domain).toBe("docs.example.com");
    expect(docsSummary?.routeBundleCount).toBe(2);
    expect(docsSummary?.originUiBundleCount).toBe(1);
    expect(docsSummary?.contentEntryCount).toBe(1);
    expect(docsSummary?.briefCount).toBe(1);
    expect(docsSummary?.glossaryCount).toBe(1);
    expect(docsSummary?.styles).toEqual(["balanced", "humorous"]);
    expect(docsSummary?.totalBytes).toBeGreaterThan(0);

    // Clear ONLY docs.example.com
    const clearResult = await cache.clearDomain("docs.example.com", 50);
    expect(clearResult.deletedCount).toBe(6);
    expect(await cache.getDomainSummary("docs.example.com")).toBeNull();
    expect(await cache.getRouteEntries("https://docs.example.com/a::zh-CN::gpt-5", 50)).toEqual([]);
    expect(
      await cache.getRouteEntries("https://docs.example.com/a::zh-CN::gpt-5::style=humorous", 50)
    ).toEqual([]);
    expect(await cache.getOriginUiEntries("https://docs.example.com::zh-CN::gpt-5", 50)).toEqual(
      []
    );
    expect(await cache.getBrief("https://docs.example.com/a::zh-CN", 50)).toBeNull();
    expect(await cache.getOriginGlossary("https://docs.example.com::zh-CN", 50)).toEqual([]);

    // Other domains & custom port remain completely intact
    expect(await cache.getRouteEntries("https://blog.example.com/p1::zh-CN::gpt-5", 50)).toHaveLength(
      1
    );
    expect(
      await cache.getRouteEntries(
        "https://docs.example.com:8443/p1::zh-CN::gpt-5::style=casual",
        50
      )
    ).toHaveLength(1);
    const remainingDomains = await cache.listDomains();
    expect(remainingDomains.map((d) => d.domain).sort()).toEqual([
      "blog.example.com",
      "docs.example.com:8443"
    ]);
    expect(clearResult.stats.totalBytes).toBe(
      remainingDomains.reduce((acc, d) => acc + d.totalBytes, 0)
    );

    // Clear remaining domains -> totalBytes returns cleanly to 0
    await cache.clearDomain("blog.example.com", 50);
    const finalRes = await cache.clearDomain("docs.example.com:8443", 50);
    expect(finalRes.stats.totalBytes).toBe(0);
    expect(finalRes.stats.bundleCount).toBe(0);
    expect(finalRes.stats.contentEntryCount).toBe(0);
  });

  test("persists cross-site domain glossaries with authority-aware merge, isolates listDomains, and prunes learnedFromDomain on clearDomain", async () => {
    const now = 1_700_000_000_000;
    const driver = new MemoryCacheDriver();
    const cache = new PersistentTranslationCache({
      driver,
      now: () => now,
      disableCompression: true
    });

    // Save verified official WoW term learned on wowhead.com
    await cache.mergeDomainGlossary(
      "world_of_warcraft",
      "zh-CN",
      [
        {
          source: "Midnight",
          canonicalName: "World of Warcraft: Midnight",
          entityType: "game_expansion",
          domain: "World of Warcraft",
          target: "至暗之夜",
          confidence: "high",
          verified: true,
          sourceType: "official",
          sourceUrl: "https://wow.blizzard.cn/zh-cn/news/midnight",
          learnedFromDomain: "www.wowhead.com"
        }
      ],
      50
    );

    // A later unverified model guess (even with confidence="high" or omitted `verified`) must NOT be persisted or overwrite verified entries
    await cache.mergeDomainGlossary(
      "world_of_warcraft",
      "zh-CN",
      [
        {
          source: "Midnight",
          target: "午夜",
          confidence: "medium",
          verified: false,
          sourceType: "model",
          learnedFromDomain: "www.reddit.com"
        },
        {
          source: "Turbulent Timeways",
          target: "动荡时光之路",
          confidence: "high",
          sourceType: "model",
          learnedFromDomain: "www.wowhead.com"
        },
        {
          source: "Forever",
          target: "永恒",
          confidence: "high",
          learnedFromDomain: "www.wowhead.com"
        },
        {
          source: "Quel'Thalas",
          target: "奎尔萨拉斯",
          confidence: "high",
          verified: true,
          sourceType: "wiki",
          learnedFromDomain: "www.icy-veins.com"
        }
      ],
      50
    );

    const wowTerms = await cache.getDomainGlossary("world_of_warcraft", "zh-CN", 50);
    const midnight = wowTerms.find((t) => t.source === "Midnight");
    expect(midnight?.target).toBe("至暗之夜");
    expect(midnight?.verified).toBe(true);
    expect(midnight?.sourceType).toBe("official");
    expect(wowTerms.find((t) => t.source === "Turbulent Timeways")).toBeUndefined();
    expect(wowTerms.find((t) => t.source === "Forever")).toBeUndefined();

    // Cross-site lookup by domain slug + term works immediately
    expect(await cache.listDomainGlossarySlugs("zh-CN", 50)).toEqual(["world_of_warcraft"]);
    const hit = await cache.lookupDomainGlossaryTerm({
      domainSlugs: ["world_of_warcraft"],
      targetLanguage: "zh-CN",
      term: "Midnight",
      maxSizeMb: 50
    });
    expect(hit?.target).toBe("至暗之夜");

    // Domain-level glossaries never pollute listDomains() with a bogus "domain" hostname
    expect(await cache.listDomains()).toEqual([]);

    // Clearing www.wowhead.com prunes only entries learned from wowhead.com while keeping icy-veins entries
    await cache.clearDomain("www.wowhead.com", 50);
    const afterClear = await cache.getDomainGlossary("world_of_warcraft", "zh-CN", 50);
    expect(afterClear.find((t) => t.source === "Midnight")).toBeUndefined();
    expect(afterClear.find((t) => t.source === "Quel'Thalas")?.target).toBe("奎尔萨拉斯");
  });
});
