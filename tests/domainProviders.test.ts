import { describe, expect, it } from "bun:test";
import {
  buildDomainEntityCacheKey,
  deriveSemanticDomainSlugs,
  isMeaningfulDomainSlug,
  matchCachedDomainSlugs,
  normalizeDomainSlug,
  resolveDomainHints
} from "../src/background/domainProviders.js";
import type { PageDigest } from "../src/shared/types.js";

function makeDigest(overrides: Partial<PageDigest> = {}): PageDigest {
  return {
    url: "https://www.wowhead.com/news/midnight-expansion-overview-345678",
    lang: "en",
    title: "World of Warcraft: Midnight Expansion Overview - Wowhead",
    siteName: "Wowhead",
    description: "Everything we know about the upcoming World of Warcraft expansion.",
    headings: ["Midnight Release Window", "Quel'Thalas Zones"],
    sampleText: "Blizzard revealed new details about Midnight at Gamescom.",
    candidateTerms: ["World of Warcraft", "Midnight", "Quel'Thalas"],
    ...overrides
  };
}

describe("domainProviders routing, hreflang hints & cross-site domain slugs", () => {
  it("resolves Wowhead WoW pages to World of Warcraft gaming context with Blizzard/Wiki preferred domains", () => {
    const hints = resolveDomainHints(makeDigest(), "zh-CN");
    expect(hints.providerId).toBe("gaming");
    expect(hints.inferredContext.contentType).toBe("game_news");
    expect(hints.inferredContext.product).toBe("World of Warcraft");
    expect(hints.inferredContext.franchise).toBe("Warcraft");
    expect(hints.preferredDomains).toContain("wow.blizzard.cn");
    expect(hints.preferredDomains).toContain("huijiwiki.com");
    expect(hints.searchGuidance.some((h) => h.includes("expansion titles"))).toBe(true);
  });

  it("distinguishes Wowhead Diablo 4 sub-vertical from World of Warcraft", () => {
    const hints = resolveDomainHints(
      makeDigest({
        url: "https://www.wowhead.com/diablo-4/news/vessel-of-hatred-patch-notes",
        title: "Vessel of Hatred Patch Notes - Wowhead Diablo 4",
        description: "Patch notes for Diablo IV.",
        headings: ["Spiritborn Balance Changes"]
      }),
      "zh-CN"
    );
    expect(hints.providerId).toBe("gaming");
    expect(hints.inferredContext.product).toBe("Diablo IV");
    expect(hints.inferredContext.franchise).toBe("Diablo");
    expect(hints.preferredDomains).toContain("diablo4.blizzard.com");
  });

  it("resolves GitHub repositories and Reddit communities cleanly", () => {
    const ghHints = resolveDomainHints(
      makeDigest({
        url: "https://github.com/facebook/react/issues/12345",
        title: "Hydration mismatch in Suspense boundary",
        siteName: "GitHub",
        description: "React Suspense bug report",
        headings: ["Hydration mismatch"],
        sampleText: "Concurrent rendering hydration issue.",
        candidateTerms: ["Suspense"]
      }),
      "zh-CN"
    );
    expect(ghHints.providerId).toBe("developer");
    expect(ghHints.inferredContext.contentType).toBe("code_repository");
    expect(ghHints.inferredContext.product).toBe("facebook/react");

    const redditHints = resolveDomainHints(
      makeDigest({
        url: "https://www.reddit.com/r/wow/comments/abc123/midnight_housing/",
        title: "Player Housing in Midnight : wow",
        siteName: "Reddit",
        description: "Community discussion about housing.",
        headings: ["Player Housing in Midnight"],
        sampleText: "Let's discuss housing customization.",
        candidateTerms: ["Midnight"]
      }),
      "zh-CN"
    );
    expect(redditHints.providerId).toBe("community");
    expect(redditHints.inferredContext.contentType).toBe("community_discussion");
    expect(redditHints.inferredContext.topic).toBe("r/wow");
  });

  it("extracts matching alternate hreflang locale link for the target language", () => {
    const hints = resolveDomainHints(
      {
        url: "https://example.com/en/articles/astronomy",
        lang: "en",
        siteName: "Example Science",
        title: "Solar Eclipse Overview",
        description: "An astronomy article about eclipses.",
        headings: ["Total Eclipse"],
        sampleText: "Observers gathered along the path of totality.",
        candidateTerms: ["Solar Eclipse"],
        alternateLocales: [
          { hreflang: "ja", href: "https://example.com/ja/articles/astronomy" },
          { hreflang: "zh-Hans", href: "https://example.com/zh-cn/articles/astronomy" }
        ]
      },
      "zh-CN"
    );
    expect(hints.providerId).toBe("generic");
    expect(hints.localeAlternateUrls).toEqual([
      "https://example.com/zh-cn/articles/astronomy"
    ]);
  });

  it("derives meaningful semantic domain slugs and matches them across different websites", () => {
    expect(normalizeDomainSlug("World of Warcraft")).toBe("world_of_warcraft");
    expect(isMeaningfulDomainSlug("world_of_warcraft")).toBe(true);
    expect(isMeaningfulDomainSlug("news")).toBe(false);
    expect(isMeaningfulDomainSlug("forum")).toBe(false);

    const slugs = deriveSemanticDomainSlugs({
      domain: "News",
      pageContext: {
        contentType: "game_news",
        domain: "World of Warcraft",
        product: "World of Warcraft",
        franchise: "Warcraft"
      }
    });
    expect(slugs).toEqual(["world_of_warcraft", "warcraft"]);

    expect(buildDomainEntityCacheKey("World of Warcraft", "Midnight", "zh-CN")).toBe(
      "world_of_warcraft:midnight:zh-CN"
    );

    // Visiting a completely different site (Icy Veins) that mentions World of Warcraft matches cached slug
    const icyVeinsDigest = makeDigest({
      url: "https://www.icy-veins.com/wow/news/midnight-raid-preview/",
      siteName: "Icy Veins",
      title: "Midnight Raid Preview - World of Warcraft",
      headings: ["New Raids in Midnight"]
    });
    const matched = matchCachedDomainSlugs(
      icyVeinsDigest,
      resolveDomainHints(icyVeinsDigest, "zh-CN"),
      ["diablo_iv", "world_of_warcraft", "hollow_knight_silksong"]
    );
    expect(matched).toContain("world_of_warcraft");
    expect(matched).not.toContain("diablo_iv");
  });
});
