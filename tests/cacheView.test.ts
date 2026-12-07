import { describe, expect, it } from "bun:test";
import {
  DEFAULT_VISIBLE_SITES,
  filterAndSortDomains,
  formatDomainLabel,
  getAvailableStyles,
  getDomainPageCount,
  SITES_PAGE_STEP,
  sliceVisibleDomains
} from "../src/cache/cacheView.js";
import type { DomainCacheSummary } from "../src/shared/types.js";
import { LOCAL_FILE_CACHE_DOMAIN } from "../src/shared/urlRoute.js";

function makeDomain(overrides: Partial<DomainCacheSummary> & { domain: string }): DomainCacheSummary {
  return {
    totalBytes: 1024,
    routeBundleCount: 1,
    originUiBundleCount: 0,
    contentEntryCount: 0,
    briefCount: 1,
    glossaryCount: 0,
    entryCount: 2,
    styles: ["balanced"],
    lastUsedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides
  };
}

describe("Site cache view helpers", () => {
  it("filters by domain substring, localized local-file label, and translation style", () => {
    const domains: DomainCacheSummary[] = [
      makeDomain({
        domain: "github.com",
        totalBytes: 8_000,
        styles: ["balanced", "professional"],
        lastUsedAt: 2_000
      }),
      makeDomain({
        domain: "news.ycombinator.com",
        totalBytes: 4_000,
        styles: ["humorous"],
        lastUsedAt: 5_000
      }),
      makeDomain({
        domain: LOCAL_FILE_CACHE_DOMAIN,
        totalBytes: 2_000,
        styles: ["casual"],
        lastUsedAt: 3_000
      })
    ];

    expect(
      filterAndSortDomains(domains, { query: "GIT", style: "", sort: "size" }).map((d) => d.domain)
    ).toEqual(["github.com"]);

    expect(
      filterAndSortDomains(domains, {
        query: "本地",
        style: "",
        sort: "size",
        localFilesLabel: "本地文件"
      }).map((d) => d.domain)
    ).toEqual([LOCAL_FILE_CACHE_DOMAIN]);

    expect(
      filterAndSortDomains(domains, { query: "", style: "humorous", sort: "size" }).map(
        (d) => d.domain
      )
    ).toEqual(["news.ycombinator.com"]);

    expect(
      filterAndSortDomains(domains, { query: "github", style: "humorous", sort: "size" })
    ).toEqual([]);
  });

  it("sorts deterministically by size, recent, and domain name", () => {
    const domains: DomainCacheSummary[] = [
      makeDomain({ domain: "zebra.dev", totalBytes: 5_000, lastUsedAt: 1_000 }),
      makeDomain({ domain: "alpha.dev", totalBytes: 5_000, lastUsedAt: 3_000 }),
      makeDomain({ domain: "middle.dev", totalBytes: 12_000, lastUsedAt: 2_000 })
    ];

    expect(
      filterAndSortDomains(domains, { query: "", style: "", sort: "size" }).map((d) => d.domain)
    ).toEqual(["middle.dev", "alpha.dev", "zebra.dev"]);

    expect(
      filterAndSortDomains(domains, { query: "", style: "", sort: "recent" }).map((d) => d.domain)
    ).toEqual(["alpha.dev", "middle.dev", "zebra.dev"]);

    expect(
      filterAndSortDomains(domains, { query: "", style: "", sort: "domain" }).map((d) => d.domain)
    ).toEqual(["alpha.dev", "middle.dev", "zebra.dev"]);
  });

  it("extracts available styles in canonical order and formats local file labels", () => {
    const domains: DomainCacheSummary[] = [
      makeDomain({ domain: "a.com", styles: ["humorous"] }),
      makeDomain({ domain: "b.com", styles: ["casual", "balanced"] })
    ];

    expect(getAvailableStyles(domains)).toEqual(["balanced", "casual", "humorous"]);
    expect(formatDomainLabel(LOCAL_FILE_CACHE_DOMAIN, "Local files")).toBe("Local files");
    expect(formatDomainLabel("docs.python.org", "Local files")).toBe("docs.python.org");
    expect(
      getDomainPageCount(makeDomain({ domain: "a.com", routeBundleCount: 2, briefCount: 5 }))
    ).toBe(5);
  });

  it("progressively slices very long domain lists for fast rendering", () => {
    const manyDomains = Array.from({ length: 260 }, (_, idx) =>
      makeDomain({ domain: `site-${String(idx).padStart(3, "0")}.example.com`, totalBytes: 1000 - idx })
    );

    const firstPage = sliceVisibleDomains(manyDomains, DEFAULT_VISIBLE_SITES);
    expect(firstPage.shown).toBe(100);
    expect(firstPage.total).toBe(260);
    expect(firstPage.remaining).toBe(160);
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.visible).toHaveLength(100);

    const secondPage = sliceVisibleDomains(manyDomains, DEFAULT_VISIBLE_SITES + SITES_PAGE_STEP);
    expect(secondPage.shown).toBe(200);
    expect(secondPage.remaining).toBe(60);
    expect(secondPage.hasMore).toBe(true);

    const allShown = sliceVisibleDomains(manyDomains, DEFAULT_VISIBLE_SITES + SITES_PAGE_STEP * 2);
    expect(allShown.shown).toBe(260);
    expect(allShown.remaining).toBe(0);
    expect(allShown.hasMore).toBe(false);
  });
});
