<div align="center">
  <img src="public/icons/logo.svg" alt="YouCanRead logo" width="84" height="84" />
  <h1>YouCanRead</h1>
  <p><strong>Context-aware LLM webpage translation for Chrome &amp; Edge — powered by GitHub Copilot, zero layout shift, and zero intrusive popups.</strong></p>

  <p>
    <a href="https://github.com/Sneezry/YouCanRead/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Sneezry/YouCanRead/ci.yml?branch=main&label=CI" alt="CI Status" /></a>
    <a href="https://github.com/Sneezry/YouCanRead/actions/workflows/release.yml"><img src="https://img.shields.io/github/actions/workflow/status/Sneezry/YouCanRead/release.yml?label=Release" alt="Release Status" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/manifest-v3-8b5cf6.svg" alt="Manifest V3" />
  </p>

  <p><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>
</div>

## About

Most browser translation extensions break modern web layouts, mistranslate domain-specific proper nouns, or clutter pages with floating widgets and system notifications.

**YouCanRead** reads the page's full context first, verifies unfamiliar proper nouns and terminology against Wikidata, Wikipedia, and web search, and updates text nodes strictly **in place** using your GitHub Copilot subscription (or GitHub Models)—so React/Vue DOM trees, Flexbox/Grid layouts, and reading flow stay untouched.

## Features

| Capability | What it does |
| --- | --- |
| **3-Stage Context-Aware Translation** | Extracts visible page structure → resolves domain terms & proper nouns via knowledge bases and web search providers → translates in viewport-prioritized batches. |
| **Zero Layout Shift** | Mutates only `Text.nodeValue`, `placeholder`, and `document.title` in place. Preserves `<a>`, `<strong>`, `<em>` via `<tN>` slots and skips code blocks, `<kbd>`, math, editable areas, and icon fonts. |
| **Non-Intrusive Progress & Visuals** | Animated blue-purple 2px top viewport bar, dynamic tab favicon ring, per-tab action badge + popup, localized light-strip radar scan, and on-page term highlights—all isolated in closed Shadow DOM with zero `chrome.notifications`. |
| **Direct GitHub Login** | Uses GitHub OAuth Device Flow (`read:user`) directly with GitHub Copilot (`/chat/completions` & `/responses`) or GitHub Models. No local proxy or manual API keys. |
| **Cost Control & Smart Caching** | Viewport-lazy scrolling translation, server-side KV cache optimization, 3-tier DOM identity cache for SPA hover menus, and capacity-only persistent LRU cache (default 50 MB; never proactively purged while under cap). |
| **Token Usage Analytics** | Tracks real prompt, output, cached-input, and reasoning tokens per model and per page stage, with JSON export on the dedicated Usage page. |
| **System-Synced i18n** | Follows your browser UI language automatically (`en`, `zh_CN`, `zh_TW`) and translates into 12 target languages. |

## Quick Start

### Option 1: Install from GitHub Releases

1. Download the latest `youcanread-v*.zip` from [GitHub Releases](https://github.com/Sneezry/YouCanRead/releases) and unzip it.
2. Open `chrome://extensions/` (or `edge://extensions/`) and enable **Developer mode**.
3. Click **Load unpacked** and select the unzipped folder.

### Option 2: Build from Source

Requires [Bun](https://bun.sh/) (zero runtime dependencies) or Node.js 22+:

```bash
git clone https://github.com/Sneezry/YouCanRead.git
cd YouCanRead
bun run build
```

> Prefer Node.js? Run `npm install && npm run build:node`.

Load the generated `dist/` folder via **Load unpacked** in `chrome://extensions/`.

## Usage

1. **Sign in & pick preferences:** Open the extension **Options** page (click the toolbar icon → Settings, or right-click any page → `YouCanRead: Translate to ...` on first run):
   - Sign in with **GitHub** (copy the one-time device code and authorize).
   - Pick your preferred **LLM model** from the models available on your account.
   - Choose your **target language** (defaults to your browser UI language).
2. **Translate any page:** Right-click on a page and select **`YouCanRead: Translate to <Language>`**, or click the YouCanRead toolbar icon.
3. **Cancel or restore losslessly:** Click the context menu item again—or use the toolbar popup—to cancel mid-translation or restore original text cleanly.

## How It Works

```mermaid
flowchart LR
  A["1. DOM Extraction\nIn-place text & <tN> slots\n+ light-strip radar scan"] --> B["2. Context & Terms\nPage brief + knowledge bases & web search\n+ on-page term highlights"]
  B --> C["3. Batched Translation\nViewport-first + KV cache hints\n+ 3-tier identity & LRU cache"]
```

For full technical details (MV3 Service Worker keepalive, 3-tier DOM identity fingerprinting, capacity-only persistent cache, SPA virtual routing, and closed Shadow DOM geometry), see [`docs/architecture.md`](docs/architecture.md).

## AI-Native Repository

YouCanRead is structured as an **AI-native** codebase so both human developers and coding agents (GitHub Copilot, Claude Code, Codex, etc.) share one authoritative engineering contract:

| File | Role |
| --- | --- |
| [`AGENTS.md`](AGENTS.md) | Canonical project map, commands, and non-negotiable architecture invariants |
| [`.github/copilot-instructions.md`](.github/copilot-instructions.md) | Repository-wide GitHub Copilot custom instructions |
| [`.github/instructions/`](.github/instructions/) | Path-scoped rules for `src/content/`, `public/_locales/`, and extension UI/assets |
| [`.github/workflows/copilot-setup-steps.yml`](.github/workflows/copilot-setup-steps.yml) | Preinstalled Bun + Node environment for GitHub Copilot cloud agent |

## Development

```bash
bun install         # Install devDependencies (TypeScript, esbuild, Chrome types)
bun run typecheck   # Strict TypeScript validation (tsc --noEmit)
bun test            # Run full unit test suite
bun run build       # Build production extension to dist/
bun run icons       # Regenerate PNG icons from public/icons/logo.svg
bun run package     # Validate MV3 manifest & create deterministic release/*.zip + .sha256
```

## CI & Automated Releases

- **Continuous Integration ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)):** Runs `typecheck`, `bun test`, dual Bun + esbuild builds, MV3 packaging validation, and uploads preview `.zip` artifacts on every push/PR to `main`.
- **Automated Releases ([`.github/workflows/release.yml`](.github/workflows/release.yml)):** Triggered by pushing a version tag (`v*`, e.g. `v0.2.0`) or manually via **Run workflow** (`publish`, `staged`, or `draft_only`).
  1. Synchronize `version` in `package.json` and `public/manifest.json`.
  2. Push `git tag v0.2.0 && git push origin v0.2.0` to verify, package, create the GitHub Release (`.zip` + `.sha256`), and publish via **Chrome Web Store API v2**.
  3. Configure store publishing in repository Secrets/Variables or the `chrome-web-store` Environment (skipped safely when unconfigured):
     - Identifiers: `CHROME_PUBLISHER_ID`, `CHROME_EXTENSION_ID`
     - Auth (choose one): `CHROME_SERVICE_ACCOUNT_JSON` *(recommended)*, or `CHROME_CLIENT_ID` + `CHROME_CLIENT_SECRET` + `CHROME_REFRESH_TOKEN`

## Privacy & Security

- **No YouCanRead backend or telemetry:** When you request a translation, page text is sent directly from your browser to your selected GitHub Copilot or GitHub Models service.
- **Terminology lookup:** YouCanRead may send page-derived search terms and a short hint to clarify their meaning to Firecrawl, Parallel, Exa, DuckDuckGo, Wikidata, or Wikipedia.
- Full permission & data-flow breakdown: [`PRIVACY.md`](PRIVACY.md)
- Vulnerability reporting & security controls: [`SECURITY.md`](SECURITY.md)

## Contributing

Contributions from humans and AI agents are welcome! Read [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`AGENTS.md`](AGENTS.md) before opening a pull request.

## License

YouCanRead is licensed under the [MIT License](LICENSE).


