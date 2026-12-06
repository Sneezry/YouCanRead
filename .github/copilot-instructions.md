# GitHub Copilot Repository Instructions

Read [`AGENTS.md`](../AGENTS.md) as the canonical repository guide for project layout, invariants, and release rules.

## Quick Execution Checklist

- **Verify every code change** with:
  ```bash
  bun run typecheck && bun test && bun run build
  ```
- **When editing `public/manifest.json` or `scripts/package.mjs`**, also run `bun run package`.
- **When editing `public/icons/logo.svg`**, regenerate PNGs via `bun run icons`.
- **When adding or editing user-facing copy**, update all three locale catalogs (`public/_locales/en/messages.json`, `public/_locales/zh_CN/messages.json`, `public/_locales/zh_TW/messages.json`) and verify `tests/i18n.test.ts` passes.

## Key Constraints

- Preserve strict TypeScript compatibility (`tsconfig.json` uses `"types": []` with `src/types/chrome.d.ts`—extend `src/types/chrome.d.ts` if calling a new Chrome MV3 API).
- Never mutate page DOM structure during translation (only `Text.nodeValue`, `placeholder`, and `document.title`).
- Keep progress feedback non-intrusive (top bar + favicon + tab badge/popup); never add `chrome.notifications`.
- Keep persistent translation cache capacity-only (LRU eviction only when over `cacheMaxSizeMb`, never proactive TTL expiration).
- Keep zero runtime npm dependencies and ensure both Bun (`bun run build`) and Node/esbuild (`npm run build:node`) stay green.
- Add focused regression tests in `tests/` for new behavior or bug fixes.
