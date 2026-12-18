# YouCanRead Architecture

*Last reviewed: December 6, 2026*

## System Overview

YouCanRead is a Manifest V3 browser extension split into four isolated runtime contexts:

```mermaid
flowchart LR
  subgraph Page["Web Page (Content Script · IIFE)"]
    EXT["domExtractor + domVisibility"]
    ID["blockIdentity (3-tier cache)"]
    CTL["pageController (viewport + SPA)"]
    VIS["translationOverlay + progressIndicator\n(Closed Shadow DOM)"]
  end

  subgraph SW["Background Service Worker (ESM)"]
    MSG["index.ts Router + Keepalive"]
    AUTH["githubAuth (Device Flow)"]
    CTX["contextAnalyzer + domainProviders + webSearch"]
    TRN["translator + llmClient"]
    CACHE["persistentCache (Capacity-Only LRU)"]
    GLOS["glossaryStore (Real-World Contexts)"]
    PROG["tabProgressTracker"]
    STATS["tokenStats"]
  end

  subgraph UI["Extension Pages (ESM)"]
    POP["popup.html"]
    OPT["options.html"]
    GLP["glossary.html"]
    CAC["cache.html"]
    USG["usage.html"]
  end

  CTL <-->|"runtimeMessaging (retry + keepalive)"| MSG
  POP <--> MSG
  OPT <--> MSG
  GLP <--> MSG
  CAC <--> MSG
  USG <--> MSG
  MSG --> AUTH
  MSG --> CTX
  MSG --> TRN
  MSG --> CACHE
  MSG --> PROG
  MSG --> STATS
  CTX -->|"Wikidata / Wikipedia / Keyless MCP Search / DDG"| WEB[(Public Knowledge)]
  TRN -->|"Copilot / GitHub Models"| LLM[(LLM API)]
```

## 3-Stage Translation Pipeline

1. **Stage 1 — Rich Zero-Network DOM Extraction & Chunking (`src/content/domExtractor.ts`, `domVisibility.ts`)**
   - Walks visible DOM and open Shadow DOM subtrees while skipping `<code>`, `<pre>`, `<kbd>`, math, editable areas, icon fonts, `translate="no"`, `.sr-only`, `clip-path` hidden nodes, and opacity-0 skip links.
   - Serializes rich inline elements (`<a>`, `<strong>`, `<em>`) using positional `<tN>...</tN>` slots so translations preserve exact inline structure and only mutate `Text.nodeValue` in place.
   - Extracts rich zero-network page context (`breadcrumbs`, `tags`, JSON-LD `structuredEntities`, `<link rel="alternate" hreflang>` URLs, cleaned contextual `keyLinks`, and title/proper-noun `candidateTerms`) without mutating the DOM.
   - Triggers the closed-Shadow-DOM **light-strip radar scan** (`translationOverlay.ts`), illuminating chunk outlines locally as the blue-purple beam passes.

2. **Stage 2 — Domain Routing, Entity Disambiguation & Verified Terminology Lookup (`src/background/domainProviders.ts`, `contextAnalyzer.ts`, `webSearch.ts`, `src/shared/translationStyle.ts`)**
   - Runs extensible `DomainProvider` routing (`gaming`, `developer`, `community`, `generic`) over the page digest to infer vertical context (`siteType`, `product`, `franchise`), preferred authoritative search domains, search query hints, and matching `hreflang` URLs.
   - Preloads matching cross-site domain glossaries (`domainSlug + entity + targetLanguage`) and origin glossaries, and intercepts Stage 2 search tool calls against cached verified terms before hitting the network.
   - Sends the structured digest and `translationStyle` preference (`balanced`, `professional`, `casual`, `humorous`) to the LLM to disambiguate polysemous proper nouns (e.g., `Midnight` as `World of Warcraft: Midnight` → `至暗之夜`), calibrate `tone` and `styleRules` to page genre, and verify official translations via multi-provider live web search (keyless hosted MCP endpoints **Firecrawl → Parallel → Exa** with per-provider 429/challenge cooldown failover, falling back to DuckDuckGo HTML and Wikipedia snippets, ranked by source authority and locale variant such as `zh-CN` vs `zh-TW`, with automatic `site:` relaxation), Wikidata (`contextHint`-ranked), and Wikipedia langlinks (no `DOMParser` required in SW).
   - Enforces provenance verification on returned glossary entries: strips fabricated `sourceUrl`s, downgrades unverified claims without tool evidence, drops low-confidence unverified guesses, and emits `CONTEXT_PROGRESS` events for on-page proper-noun highlights.

3. **Stage 3 — Viewport-Prioritized Sense-Constrained Translation (`src/content/pageController.ts`, `src/background/translator.ts`)**
   - Translates the initial viewport (±1.5 screens) first using a fast small first batch, then packs subsequent batches up to 36 items / 4,800 chars and lazily translates far-offscreen content on scroll.
   - Continues queued translation when the tab is hidden. Visibility changes still refresh viewport promotion and keepalive, but do not gate batch dispatch.
   - Injects concise `pageContext` and entity-annotated glossary metadata (`canonicalName`, `entityType`, verification tier, usage note), applying each glossary translation strictly in its entity/domain sense so ordinary words with the same spelling (e.g., `"at midnight"`) remain natural.
   - Enforces the calibrated style brief and UI/glossary guardrails with genre-aware sampling temperature (`0.12`–`0.28`), sorts glossary terms deterministically, warms Batch 1, and attaches `prompt_cache_key` (GPT) or gated `cache_control` (Claude) with automatic 400 fallback to maximize server-side KV cache hit rates.
   - Re-renders translated text in place and supports lossless restore (`RESTORE_PAGE_ORIGINAL`) at any time.

## Caching & DOM Identity

### 3-Tier DOM Identity (`src/content/blockIdentity.ts`)

Dynamic menus, tooltips, and SPA portals frequently unmount/remount with regenerated framework IDs and inline coordinates. Each block is fingerprinted across three fallback tiers:

1. **`exactId`** — Stable semantic ancestor path (filtering ephemeral IDs, hashed/utility classes, and numeric badge counts) + normalized text.
2. **`structuralId`** — Sibling/ARIA structural signature when a menu adds or removes an item.
3. **`contentId`** — Normalized source text + `<tN>` slot shape (gated by polysemy filters in `src/shared/cachePolicy.ts` so short ambiguous UI labels like `"Open"` never bleed across contexts).

### Capacity-Only Persistent Cache (`src/shared/persistentCache.ts`, `cachePolicy.ts`)

- Stores deflate-raw compressed bundles across L1 route bundles, L2 origin UI bundles, L3 long-text cross-origin-scoped content index, page briefs, origin glossaries, and cross-site domain glossaries (`g::v1::domain::<targetLanguage>::<domainSlug>`).
- **Authority-aware cross-site terminology sharing:** Verified high-authority terms (`official` > `wiki` > `community`) are indexed by semantic domain slug (`domain + entity + locale`) so a term verified on Wowhead is immediately reused on Reddit, Icy Veins, or Blizzard news without repeated web searches, while authority-aware merging prevents lower-authority unverified model guesses from overwriting verified entries. Clearing a site prunes any cross-site entries tagged with that `learnedFromDomain`.
- **Style isolation, fallback & glossary sharing:** Non-default translation styles suffix route, UI, content-index, and brief keys (`::style=<id>`) while keeping default `"balanced"` keys unchanged and sharing verified `originGlossary` entries across styles. When `styleCacheBehavior` is `"reuse"` (default), misses on the active style fall back read-only to the most recently used cached entry from another style without copying it into the current style's keyspace; `"update"` retranslates misses in the new style while preserving earlier styles separately.
- **Per-domain cache management:** `listDomains()`, `getDomainSummary()`, and `clearDomain()` aggregate and atomically purge all cache tiers (L1 route, L2 origin UI, L3 content index, page briefs, and origin glossaries across IndexedDB, `chrome.storage.session`, background memory, and open tab content scripts via `CACHE_INVALIDATED`), surfaced in a dedicated Site cache tab (`cache.html` / `src/cache/` with overview metrics, domain search, style filter, sorting, progressive chunking, and per-site Clear) and the toolbar Popup (current-site cache size + 1-click Clear).
- **Capacity-only retention:** Cached records are **never** expired or proactively purged while total bytes stay within the user's configured MB limit (`0`–`200 MB`, default `50 MB`). Oldest unused records are evicted via LRU strictly when the cap is exceeded.

### Local Real-World Context Glossary Store (`src/shared/glossaryStore.ts`, `glossary.html`, `src/glossary/`)

- **Decoupled durable IndexedDB (`youcanread_glossary_v1`):** Stored completely separately from `youcanread_translation_cache_v2` so clearing site caches or hitting LRU translation caps never destroys accumulated terminology. One-time migration automatically imports legacy `g::v1::domain::*` entries without overwriting user edits.
- **Real-world context taxonomy (`GlossaryContext`):** Organizes terms by real-world subjects (e.g., `"World of Warcraft"`, `"Kubernetes"`) with `displayName`, `aliases`, `parentDomain`, optional `externalId` (e.g., Wikidata QID), and `hostHints`, rather than raw website domains. Renaming a context keeps the old name as an alias; merging two contexts reconciles duplicate terms by layer precedence and aliases.
- **Deterministic 3-layer precedence & tombstones:** Enforces `user > pack > auto` (`originLayer`) at lookup, ingestion, merge, and `applyToBrief()` overlay time. Deleting an entry records a tombstone (`deleted: true`, `deletedAt`) so future auto-learning or pack updates never resurrect a rejected term, while manual re-adding cleanly clears the tombstone. User-authored terms are injected as `[USER-LOCKED]` constraints in Stage 2 and Stage 3.
- **Cross-page glossary consistency & read-time self-healing (`src/shared/termMatch.ts`):** When verified/user terms are learned or edited—and once via `reconcilePersistentCacheOnce` (`v2`) on startup—only stale translation blocks/briefs whose cached target misses the active glossary are surgically evicted across L1/L2/L3 caches, with conservative 1-edit/plural tolerance for pure-alphabetic multi-word domain phrases. Cache reads (`GET_IDENTITY_CACHE`, `LOOKUP_CONTENT_CACHE`, and content-script hydration) additionally run a zero-thrashing read-time staleness guard that rejects and self-heals contradictory cached blocks while preserving ordinary single-word prose homographs.
- **Lazy cursor pagination & unified page UI:** Editing, adding, moving, or deleting a term surgically evicts only cached translation blocks/briefs mentioning that term (`PersistentTranslationCache.invalidateEntriesMatchingTerms`) while preserving unrelated pages. `GlossaryStore.getOverview()` streams counts in O(1) memory with write-invalidated caching, while `queryTerms()` uses an IndexedDB `by_updated` cursor fast-path and narrow index slices so the Glossary page (`glossary.html`) matches the shared `840px` app shell (searchable lazy-sliced context dropdown in the page title row, fixed-layout non-overflowing card grid with sticky column headers, 1-click inline translation editing, unified Add/Edit dialog, page-size/jump pagination footer, context rename/merge/delete, and per-page bulk move/delete) alongside current-page quick edits in the toolbar Popup (`popup.html`).
- **Reserved community pack/patch hooks:** Non-UI data structures (`packSources` store, `schemaVersion`, `originLayer: "pack"`, `packId`, `externalId`, `parentDomain`) and pure methods (`serializeContextPatch()`, `importCommunityPack()`) are built in so future GitHub-backed community pack distribution and PR patch contributions plug in without refactoring the local store.

## Zero-Intrusion Progress & Visual System

YouCanRead intentionally avoids `chrome.notifications`. Progress uses a unified animated blue-purple palette across three non-blocking surfaces:

1. **Top viewport bar (`TopProgressBar`)** — 2px bar inside a closed Shadow DOM mounted on `document.documentElement` (`pointer-events: none`, auto-removed on completion).
2. **Tab favicon ring (`FaviconProgressIndicator`)** — Animates progress directly in the tab's favicon and shows a green checkmark on completion (persisted while the tab is backgrounded until the user switches back, then restores original `<link rel="icon">` nodes in exact order).
3. **Per-tab badge & popup (`TabProgressTracker`, `src/popup/`)** — Isolated by `tabId` and persisted to `chrome.storage.session` across Service Worker restarts.

Completion is reported when the page controller has no queued or in-flight work. Far-offscreen content waiting for a scroll does not block completion. An MV3 offscreen document plays a soft confirmation beep when the translation queue drains, including after later scroll-triggered or dynamic work and on completion with partial failures. The opt-in progress cue plays a sequence of six wheel ticks spaced 320 ms apart on progress updates, at most once every eight seconds across tabs. It stops on completion, cancellation, or mute and never loops. Translation settings let users toggle and preview each cue independently. See [`public/audio/NOTICE.txt`](../public/audio/NOTICE.txt) for the sources and separate audio license.

Canvas overlays (`translationOverlay.ts`) measure backing dimensions and DPR scale directly from the canvas element's CSS `getBoundingClientRect()` to eliminate horizontal drift on pages using `scrollbar-gutter: stable`.

Clicking near a red dotted failure underline retries only its text block in the current translation session. The hit area follows the rendered text without inserting an interactive layer or intercepting links, controls, or text selection. A failed retry leaves the underline available for another attempt; a successful retry clears it and follows the same completion queue as other translation work.

## MV3 Service Worker & SPA Resilience

- **Transport recovery (`src/shared/runtimeMessaging.ts`):** Uses a `ServiceWorkerKeepalive` port during active translation and retries transient SW disconnects with a wake poke, without double-sending timed-out `TRANSLATE_BATCH` calls or blacklisting DOM nodes on transport failures. An extension reload invalidates scripts already running in open tabs; those scripts fall back to bundled UI strings and do not replay obsolete progress or audio cues. Refresh the page to attach a fresh script.
- **SPA virtual routing (`src/shared/urlRoute.ts`, `pageController.ts`):** Ignores hash/minor query changes, aborts stale requests on pathname or content-query changes, lazily recovers page briefs, shares a single `MutationObserver` across `document.body` and ShadowRoots, and applies debounce/budget guards on high-frequency live widgets.

## Build, Icons & Release Pipeline

- **Dual zero-dependency build (`scripts/build.mjs`):** Bundles `background.js`, `options.js`, `glossary.js`, `cache.js`, `usage.js`, `popup.js`, `translation-sound.js` (ESM) and `content.js` (IIFE) via Bun (`bun run build`) or esbuild (`npm run build:node`), copying `public/` verbatim into `dist/`.
- **SVG icon source of truth (`public/icons/logo.svg`, `scripts/generate-icons.mjs`):** UI pages render `logo.svg` directly; `bun run icons` rasterizes `icon-{16,32,48,128}.png` via headless Chrome/Edge (or `resvg`/`rsvg-convert` fallback) with per-size vector dimensions.
- **Deterministic packaging & CWS API v2 (`scripts/package.mjs`, `scripts/publish-cws.mjs`):** Validates `dist/manifest.json` integrity and version alignment, produces reproducible POSIX ZIPs + SHA256 files, and publishes via Chrome Web Store API v2 (`:upload`, `:fetchStatus`, `:publish`).
