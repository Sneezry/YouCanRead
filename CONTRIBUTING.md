# Contributing to YouCanRead

YouCanRead is built as an **AI-native** repository designed for smooth collaboration between human developers and coding agents.

Before making changes, read [`AGENTS.md`](AGENTS.md) for the full architecture map and non-negotiable invariants.

## Development Setup

### Prerequisites

- [Bun](https://bun.sh/) (recommended — runs tests and builds cleanly)
- Node.js 22+ (optional, for `npm run build:node` and release scripts)
- Chrome or Edge (for loading `dist/` and regenerating icons via headless browser)

### Install & Verify

```bash
git clone https://github.com/Sneezry/YouCanRead.git
cd YouCanRead
bun install
bun run typecheck
bun test
bun run build
```

Load `dist/` via `chrome://extensions/` → **Developer mode** → **Load unpacked**.

## Working with AI Coding Agents

This repository ships structured context so agents follow project conventions automatically:

| File | Purpose |
| --- | --- |
| `AGENTS.md` | Cross-agent project guide, commands, and engineering invariants |
| `.github/copilot-instructions.md` | GitHub Copilot repository custom instructions |
| `.github/instructions/*.instructions.md` | Scoped rules for `src/content/`, `_locales/`, and extension UI/assets |
| `.github/workflows/copilot-setup-steps.yml` | Preinstalled toolchain for GitHub Copilot cloud agent |

When changing architectural contracts, cache policies, permissions, or build commands, update `AGENTS.md` and `docs/architecture.md` in the same PR.

## Pull Request Checklist

1. **Tests & types:** Run `bun run typecheck && bun test && bun run build`. Add focused tests in `tests/` for new behavior or bug fixes.
2. **DOM & UX invariants:** Never mutate host DOM element structure during translation, never add `chrome.notifications`, and keep Settings/Popup/Usage UI minimal.
3. **Localization:** Keep `public/_locales/{en,zh_CN,zh_TW}/messages.json` keys and placeholders strictly symmetric (`bun test tests/i18n.test.ts`).
4. **Icons:** Treat `public/icons/logo.svg` as the single source of truth; regenerate PNGs via `bun run icons` whenever the SVG changes.
5. **Packaging:** If you modify `public/manifest.json` or `scripts/`, also verify `bun run package`.

## Releasing a New Version

1. Bump `version` identically in `package.json` and `public/manifest.json`.
2. Merge to `main`, then push a matching tag:
   ```bash
   git tag v0.2.0
   git push origin v0.2.0
   ```
3. `.github/workflows/release.yml` validates versions, runs all checks, creates the GitHub Release (`.zip` + `.sha256`), and publishes to Chrome Web Store (API v2) when store credentials are configured.
