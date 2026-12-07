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
    CTX["contextAnalyzer + webSearch"]
    TRN["translator + llmClient"]
    CACHE["persistentCache (Capacity-Only LRU)"]
    PROG["tabProgressTracker"]
    STATS["tokenStats"]
  end

  subgraph UI["Extension Pages (ESM)"]
    POP["popup.html"]
    OPT["options.html"]
    CAC["cache.html"]
    USG["usage.html"]
  end

  CTL <-->|"runtimeMessaging (retry + keepalive)"| MSG
  POP <--> MSG
  OPT <--> MSG
  CAC <--> MSG
  USG <--> MSG
  MSG --> AUTH
  MSG --> CTX
  MSG --> TRN
  MSG --> CACHE
  MSG --> PROG
  MSG --> STATS
  CTX -->|"Wikidata / Wikipedia / DuckDuckGo"| WEB[(Public Knowledge)]
  TRN -->|"Copilot / GitHub Models"| LLM[(LLM API)]
```

## 3-Stage Translation Pipeline

1. **Stage 1 — DOM Extraction & Chunking (`src/content/domExtractor.ts`, `domVisibility.ts`)**
   - Walks visible DOM and open Shadow DOM subtrees while skipping `<code>`, `<pre>`, `<kbd>`, math, editable areas, icon fonts, `translate="no"`, `.sr-only`, `clip-path` hidden nodes, and opacity-0 skip links.
   - Serializes rich inline elements (`<a>`, `<strong>`, `<em>`) using positional `<tN>...</tN>` slots so translations preserve exact inline structure and only mutate `Text.nodeValue` in place.
   - Triggers the closed-Shadow-DOM **light-strip radar scan** (`translationOverlay.ts`), illuminating chunk outlines locally as the blue-purple beam passes.

2. **Stage 2 — Context Analysis & Terminology Lookup (`src/background/contextAnalyzer.ts`, `webSearch.ts`, `src/shared/translationStyle.ts`)**
   - Sends a compact page digest (title, headings, sample text, candidate proper nouns) plus the user's `translationStyle` preference (`balanced`, `professional`, `casual`, `humorous`) to the configured LLM with function-calling tools.
   - Calibrates `tone` and `styleRules` to the page's actual genre so formal technical documentation remains rigorous even when a playful style is selected, while semi-formal tech blogs and community/forum threads adapt appropriately.
   - Resolves official localized names for proper nouns, games, characters, and domain terms via Wikidata, Wikipedia langlinks, and DuckDuckGo HTML parsing (no `DOMParser` required in SW).
   - Emits `CONTEXT_PROGRESS` events so the content script highlights matching proper nouns on the page with blue-purple boxes while reporting clean user-facing intent to the popup.

3. **Stage 3 — Viewport-Prioritized Batched Translation (`src/content/pageController.ts`, `src/background/translator.ts`)**
   - Translates the initial viewport (±1.5 screens) first using a fast small first batch, then packs subsequent batches up to 36 items / 4,800 chars and lazily translates far-offscreen content on scroll.
   - Enforces the calibrated style brief and UI/glossary guardrails with genre-aware sampling temperature (`0.12`–`0.28`), sorts glossary terms deterministically, warms Batch 1, and attaches `prompt_cache_key` (GPT) or gated `cache_control` (Claude) with automatic 400 fallback to maximize server-side KV cache hit rates.
   - Re-renders translated text in place and supports lossless restore (`RESTORE_PAGE_ORIGINAL`) at any time.

## Caching & DOM Identity

### 3-Tier DOM Identity (`src/content/blockIdentity.ts`)

Dynamic menus, tooltips, and SPA portals frequently unmount/remount with regenerated framework IDs and inline coordinates. Each block is fingerprinted across three fallback tiers:

1. **`exactId`** — Stable semantic ancestor path (filtering ephemeral IDs, hashed/utility classes, and numeric badge counts) + normalized text.
2. **`structuralId`** — Sibling/ARIA structural signature when a menu adds or removes an item.
3. **`contentId`** — Normalized source text + `<tN>` slot shape (gated by polysemy filters in `src/shared/cachePolicy.ts` so short ambiguous UI labels like `"Open"` never bleed across contexts).

### Capacity-Only Persistent Cache (`src/shared/persistentCache.ts`, `cachePolicy.ts`)

- Stores deflate-raw compressed bundles across L1 route bundles, L2 origin UI bundles, L3 long-text cross-origin-scoped content index, page briefs, and origin glossaries.
- **Style isolation, fallback & glossary sharing:** Non-default translation styles suffix route, UI, content-index, and brief keys (`::style=<id>`) while keeping default `"balanced"` keys unchanged and sharing verified `originGlossary` entries across styles. When `styleCacheBehavior` is `"reuse"` (default), misses on the active style fall back read-only to the most recently used cached entry from another style without copying it into the current style's keyspace; `"update"` retranslates misses in the new style while preserving earlier styles separately.
- **Per-domain cache management:** `listDomains()`, `getDomainSummary()`, and `clearDomain()` aggregate and atomically purge all cache tiers (L1 route, L2 origin UI, L3 content index, page briefs, and origin glossaries across IndexedDB, `chrome.storage.session`, background memory, and open tab content scripts via `CACHE_INVALIDATED`), surfaced in a dedicated Site cache tab (`cache.html` / `src/cache/` with overview metrics, domain search, style filter, sorting, progressive chunking, and per-site Clear) and the toolbar Popup (current-site cache size + 1-click Clear).
- **Capacity-only retention:** Cached records are **never** expired or proactively purged while total bytes stay within the user's configured MB limit (`0`–`200 MB`, default `50 MB`). Oldest unused records are evicted via LRU strictly when the cap is exceeded.

## Zero-Intrusion Progress & Visual System

YouCanRead intentionally avoids `chrome.notifications`. Progress uses a unified animated blue-purple palette across three non-blocking surfaces:

1. **Top viewport bar (`TopProgressBar`)** — 2px bar inside a closed Shadow DOM mounted on `document.documentElement` (`pointer-events: none`, auto-removed on completion).
2. **Tab favicon ring (`FaviconProgressIndicator`)** — Animates progress directly in the tab's favicon and shows a green checkmark on completion (persisted while the tab is backgrounded until the user switches back, then restores original `<link rel="icon">` nodes in exact order).
3. **Per-tab badge & popup (`TabProgressTracker`, `src/popup/`)** — Isolated by `tabId` and persisted to `chrome.storage.session` across Service Worker restarts.

Canvas overlays (`translationOverlay.ts`) measure backing dimensions and DPR scale directly from the canvas element's CSS `getBoundingClientRect()` to eliminate horizontal drift on pages using `scrollbar-gutter: stable`.

## MV3 Service Worker & SPA Resilience

- **Transport recovery (`src/shared/runtimeMessaging.ts`):** Uses a `ServiceWorkerKeepalive` port during active translation and retries transient SW disconnects with a wake poke, without double-sending timed-out `TRANSLATE_BATCH` calls or blacklisting DOM nodes on transport failures.
- **SPA virtual routing (`src/shared/urlRoute.ts`, `pageController.ts`):** Ignores hash/minor query changes, aborts stale requests on pathname or content-query changes, lazily recovers page briefs, shares a single `MutationObserver` across `document.body` and ShadowRoots, and applies debounce/budget guards on high-frequency live widgets.

## Build, Icons & Release Pipeline

- **Dual zero-dependency build (`scripts/build.mjs`):** Bundles `background.js`, `options.js`, `cache.js`, `usage.js`, `popup.js` (ESM) and `content.js` (IIFE) via Bun (`bun run build`) or esbuild (`npm run build:node`), copying `public/` verbatim into `dist/`.
- **SVG icon source of truth (`public/icons/logo.svg`, `scripts/generate-icons.mjs`):** UI pages render `logo.svg` directly; `bun run icons` rasterizes `icon-{16,32,48,128}.png` via headless Chrome/Edge (or `resvg`/`rsvg-convert` fallback) with per-size vector dimensions.
- **Deterministic packaging & CWS API v2 (`scripts/package.mjs`, `scripts/publish-cws.mjs`):** Validates `dist/manifest.json` integrity and version alignment, produces reproducible POSIX ZIPs + SHA256 files, and publishes via Chrome Web Store API v2 (`:upload`, `:fetchStatus`, `:publish`).
