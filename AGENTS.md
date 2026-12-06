# AGENTS.md — YouCanRead

Guidance for AI coding agents and human contributors working in this repository.

## Project Summary

**YouCanRead** is a Chrome / Edge **Manifest V3** browser translation extension powered by GitHub Copilot (or GitHub Models fallback). It performs 3-stage context-aware page translation—DOM extraction, terminology verification via Wikidata/Wikipedia/DuckDuckGo, and batched in-place translation—without breaking web page layouts or interrupting the user with system notifications.

## Repository Map

| Path | Responsibility |
| --- | --- |
| `src/background/` | MV3 Service Worker: GitHub OAuth Device Flow (`githubAuth.ts`), Copilot `/chat/completions` & `/responses` client (`llmClient.ts`), context/glossary analyzer (`contextAnalyzer.ts`), batch translator (`translator.ts`), Wikidata/Wikipedia/DuckDuckGo lookup (`webSearch.ts`), per-tab badge/state tracker (`tabProgressTracker.ts`), message router (`index.ts`). |
| `src/content/` | Content script (IIFE): DOM walker & `<tN>` slot serializer (`domExtractor.ts`), visibility/clipping filter (`domVisibility.ts`), 3-tier DOM identity cache (`blockIdentity.ts`), viewport-lazy controller & SPA watcher (`pageController.ts`), closed-Shadow-DOM radar/term overlay (`translationOverlay.ts`), top progress bar & animated favicon (`progressIndicator.ts`). |
| `src/options/` | Settings page (`options.html`): GitHub login state machine (`authUi.ts`), model/language/cache controls (`index.ts`). |
| `src/usage/` | Token usage analytics page (`usage.html`, `index.ts`). |
| `src/popup/` | Per-tab toolbar popup (`popup.html`, `popupView.ts`, `index.ts`). |
| `src/shared/` | Shared types (`types.ts`), storage wrappers (`storage.ts`), capacity-only persistent cache (`persistentCache.ts`, `cachePolicy.ts`), i18n runtime (`i18n.ts`), target languages (`languages.ts`), MV3 SW keepalive/messaging (`runtimeMessaging.ts`), token stats (`tokenStats.ts`), modal dialog (`confirmDialog.ts`), URL route normalizer (`urlRoute.ts`). |
| `src/types/chrome.d.ts` | Self-contained Chrome MV3 type definitions (`tsconfig.json` sets `"types": []` to prevent `@types/chrome` collisions). |
| `public/` | Static assets copied verbatim to `dist/`: `manifest.json`, HTML/CSS, `_locales/{en,zh_CN,zh_TW}/messages.json`, and `icons/logo.svg` + raster PNGs. |
| `scripts/` | Build (`build.mjs`), SVG→PNG rasterizer (`generate-icons.mjs`), MV3 validator & deterministic ZIP packager (`package.mjs`), Chrome Web Store API v2 publisher (`publish-cws.mjs`). |
| `tests/` | Bun test suite (`bun test`) with `happy-dom` / lightweight DOM mocks covering extraction, visibility, identity cache, persistent cache, runtime resilience, auth, i18n, overlays, progress, token usage, and release scripts. |
| `docs/architecture.md` | Detailed architecture, data flow, and caching internals. |

## Commands

Run from the repository root:

```bash
bun install           # Install devDependencies (typescript, esbuild, @types/chrome)
bun run typecheck     # Strict TypeScript check (tsc --noEmit)
bun test              # Run all unit tests
bun run build         # Production bundle to dist/ via Bun
npm run build:node    # Alternative esbuild production build
bun run icons         # Regenerate public/icons/icon-{16,32,48,128}.png from public/icons/logo.svg
bun run package       # Validate dist/manifest.json & build deterministic release/*.zip + .sha256
```

**Verification requirement before completing code changes:** run `bun run typecheck`, `bun test`, and `bun run build`. When modifying `public/icons/logo.svg`, run `bun run icons` as well. When modifying packaging/release scripts or `manifest.json`, also run `bun run package`.

## Non-Negotiable Architecture Invariants

1. **Zero DOM-structure mutation during translation.** Only mutate `Text.nodeValue`, `placeholder` attributes, and `document.title` in place. Never wrap, insert, move, or remove page DOM nodes—doing so breaks React/Vue reconciliation and CSS Flexbox/Grid layouts.
2. **Closed Shadow DOM for all injected visuals.** Any visual element injected into a webpage (progress bar, radar/term overlay canvas) MUST live inside a `closed` Shadow DOM with `pointer-events: none` and be completely removed when translation ends or resets.
3. **Zero `chrome.notifications`.** Progress is strictly non-intrusive across three layers: top 2px viewport bar, animated tab favicon ring, and per-tab action badge + toolbar popup. Never reintroduce OS/browser notification popups.
4. **Capacity-only persistent cache (no proactive TTL cleanup).** Never add time-based expiration or background cache sweeps while usage is within the user's configured MB cap (`cacheMaxSizeMb`). Evict oldest entries via LRU **only** when the cap is exceeded (or when the user sets `0 MB` or explicitly clears cache).
5. **UI restraint & shared design system.** Surface only information that affects normal usage; avoid explanatory walls of text. Options and Usage pages share `public/ui.css`; never override `[hidden]` with unconditional `display` rules.
6. **i18n symmetry.** Follow system UI language via `chrome.i18n` / `src/shared/i18n.ts`. Every key added or changed MUST exist with matching placeholders across all three catalogs: `public/_locales/en/messages.json`, `public/_locales/zh_CN/messages.json`, and `public/_locales/zh_TW/messages.json` (enforced by `tests/i18n.test.ts`).
7. **SVG single source of truth for brand icons.** Edit `public/icons/logo.svg`, then regenerate `public/icons/icon-{16,32,48,128}.png` via `bun run icons`. Do not hand-edit PNGs or add npm image dependencies.
8. **Zero runtime npm dependencies.** Keep `package.json` free of production `dependencies`; `dist/` bundles must remain self-contained and build cleanly via both Bun (`bun run build`) and esbuild (`npm run build:node`).
9. **Chrome Web Store API v2 only.** CWS API v1.1 was retired on October 15, 2026. Keep `scripts/publish-cws.mjs` on `https://chromewebstore.googleapis.com/{upload/,}v2/publishers/{publisherId}/items/{itemId}:*`.
10. **MV3 Service Worker resilience.** Never assume the background worker stays alive across idle gaps—persist active session state cleanly and preserve transport retry/keepalive logic in `src/shared/runtimeMessaging.ts`.

## Scoped Instructions

Directory-specific guidelines live in `.github/instructions/`:

- `.github/instructions/content-script.instructions.md` — DOM extraction, visibility, overlays, SPA routing
- `.github/instructions/i18n.instructions.md` — Chrome `_locales` catalogs and HTML hydration
- `.github/instructions/ui-and-assets.instructions.md` — Options, Usage, Popup UI, and SVG icon pipeline

## Release & Versioning Rules

- Keep `package.json` `version` and `public/manifest.json` `version` synchronized (valid Chrome version format: 1–4 dot-separated integers `0..65535`, no leading zeros).
- Tag releases as `vX.Y.Z` (or `vX.Y.Z-rc.1` for GitHub prereleases). `.github/workflows/release.yml` validates version alignment automatically.
- Never commit secrets, OAuth tokens, `.env` files, `dist/`, or `release/` artifacts.
