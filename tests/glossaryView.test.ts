import { describe, expect, it } from "bun:test";
import {
  computePageRange,
  createDefaultGlossaryQueryState,
  filterGlossaryContexts,
  hasActiveToolbarFilters,
  parseInitialGlossaryParams,
  sliceContextList,
  sortGlossaryContexts,
  toggleColumnSort
} from "../src/glossary/glossaryView.js";
import type { GlossaryContextSummary } from "../src/shared/types.js";

function makeContext(
  overrides: Partial<GlossaryContextSummary> & { id: string; displayName: string }
): GlossaryContextSummary {
  return {
    aliases: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    termCount: 1,
    userTermCount: 0,
    autoTermCount: 1,
    packTermCount: 0,
    languages: ["zh-CN"],
    lastUpdatedAt: 1_700_000_000_000,
    ...overrides
  };
}

describe("Glossary database workbench view helpers", () => {
  const contexts: GlossaryContextSummary[] = [
    makeContext({
      id: "kubernetes",
      displayName: "Kubernetes",
      aliases: ["k8s"],
      termCount: 3,
      lastUpdatedAt: 3_000
    }),
    makeContext({
      id: "world-of-warcraft",
      displayName: "World of Warcraft",
      aliases: ["WoW", "魔兽世界"],
      termCount: 12,
      lastUpdatedAt: 5_000
    }),
    makeContext({
      id: "react",
      displayName: "React",
      aliases: ["ReactJS"],
      termCount: 5,
      lastUpdatedAt: 4_000
    })
  ];

  it("sorts and filters context picker options by displayName, alias, and slug", () => {
    expect(sortGlossaryContexts(contexts).map((c) => c.id)).toEqual([
      "world-of-warcraft",
      "react",
      "kubernetes"
    ]);

    expect(filterGlossaryContexts(contexts, "魔兽").map((c) => c.id)).toEqual([
      "world-of-warcraft"
    ]);
    expect(filterGlossaryContexts(contexts, "k8s").map((c) => c.id)).toEqual([
      "kubernetes"
    ]);
    expect(filterGlossaryContexts(contexts, "").map((c) => c.id)).toEqual([
      "world-of-warcraft",
      "react",
      "kubernetes"
    ]);
  });

  it("lazily slices large context lists while pinning the active context", () => {
    const many = Array.from({ length: 75 }, (_, i) =>
      makeContext({
        id: `ctx-${i}`,
        displayName: `Context ${i}`,
        termCount: 100 - i
      })
    );

    const initial = sliceContextList(many, 30);
    expect(initial.visible).toHaveLength(30);
    expect(initial.remaining).toBe(45);
    expect(initial.hasMore).toBe(true);

    // Active context beyond the slice stays pinned so selection never vanishes
    const withDeepActive = sliceContextList(many, 30, "ctx-60");
    expect(withDeepActive.visible).toHaveLength(31);
    expect(withDeepActive.visible.some((c) => c.id === "ctx-60")).toBe(true);
    expect(withDeepActive.remaining).toBe(44);
  });

  it("computes clamped database pagination ranges and column sort toggles", () => {
    expect(computePageRange(1, 25, 0)).toEqual({
      page: 1,
      totalPages: 1,
      start: 0,
      end: 0,
      total: 0,
      hasPrev: false,
      hasNext: false
    });

    expect(computePageRange(2, 25, 60)).toEqual({
      page: 2,
      totalPages: 3,
      start: 26,
      end: 50,
      total: 60,
      hasPrev: true,
      hasNext: true
    });

    // Page beyond totalPages clamps cleanly to last page
    expect(computePageRange(99, 25, 60)).toEqual({
      page: 3,
      totalPages: 3,
      start: 51,
      end: 60,
      total: 60,
      hasPrev: true,
      hasNext: false
    });

    // Toggling sort columns uses smart defaults and flips on repeated click
    expect(toggleColumnSort("updated", "desc", "updated")).toEqual({
      sortBy: "updated",
      sortDir: "asc"
    });
    expect(toggleColumnSort("updated", "desc", "source")).toEqual({
      sortBy: "source",
      sortDir: "asc"
    });
    expect(toggleColumnSort("source", "asc", "source")).toEqual({
      sortBy: "source",
      sortDir: "desc"
    });
  });

  it("tracks toolbar filter state and parses initial URL query params", () => {
    const defaults = createDefaultGlossaryQueryState();
    expect(hasActiveToolbarFilters(defaults)).toBe(false);
    expect(hasActiveToolbarFilters({ ...defaults, search: "Forever" })).toBe(true);
    expect(hasActiveToolbarFilters({ ...defaults, origin: "user" })).toBe(true);

    expect(parseInitialGlossaryParams("?context=world-of-warcraft&q=Forever")).toEqual({
      contextId: "world-of-warcraft",
      query: "Forever"
    });
    expect(parseInitialGlossaryParams("")).toEqual({ contextId: "", query: "" });
  });
});
