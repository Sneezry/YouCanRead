# Privacy Policy

*Last updated: December 12, 2026*

YouCanRead is a client-side browser extension. It does not operate a backend server, collect analytics, sell data, or track your browsing history.

## What Data Is Processed

YouCanRead only reads page text **when you explicitly trigger translation** on a tab (via the right-click context menu or toolbar popup).

| Data | Where It Goes | Purpose | Retention |
| --- | --- | --- | --- |
| GitHub OAuth token & profile (`login`, `name`, `avatarUrl`) | `https://github.com/*`, `https://api.github.com/*` | Authenticate with your GitHub account via OAuth Device Flow (`read:user` scope) | Stored locally in `chrome.storage.local` until you sign out or uninstall the extension |
| Visible page text, title, headings, placeholders | `https://*.githubcopilot.com/*` or `https://models.github.ai/*` | Context analysis and translation using your selected GitHub Copilot / GitHub Models LLM | Sent directly from your browser to GitHub's API; never proxied through third-party YouCanRead servers |
| Search terms derived from the page (such as names and technical terms); depending on the request, a short hint to distinguish meanings, the target language, or preferred source domains | Firecrawl (`mcp.firecrawl.dev`), Parallel (`mcp.parallel.ai`), Exa (`mcp.exa.ai`), DuckDuckGo (`html.duckduckgo.com`), Wikidata (`www.wikidata.org`), or Wikipedia (`*.wikipedia.org`) | Check established translations for names and technical terms | Third-party providers handle requests under their own privacy policies |
| Cached translations, page briefs, glossaries, and token usage counters | Local browser storage only (`chrome.storage.local` / `chrome.storage.session` / IndexedDB) | Instant translation reuse, cost control, and personal usage visibility | Kept locally within your chosen cache size cap (default 50 MB); clearable anytime in Settings / Usage |

Terminology lookup requests are sent directly from your browser and do not include the full page text or your GitHub sign-in token. The visible page text used for translation is sent separately to the GitHub Copilot or GitHub Models service you select.

## Browser Permissions Explained

| Permission | Why It Is Needed |
| --- | --- |
| `contextMenus` | Adds the native right-click menu item (`YouCanRead: Translate to ...`). |
| `storage` & `unlimitedStorage` | Stores settings, token usage summaries, and capacity-bounded translation cache locally. |
| `activeTab` & `scripting` | Injects the content script on demand if a tab was open before installation or reload, and reads/updates text on the active tab when you trigger translation. |

## What YouCanRead Never Does

- Never transmits page content in the background on tabs you did not ask to translate.
- Never injects advertisements, affiliate links, or third-party tracking scripts.
- Never sends telemetry, crash dumps, or usage metrics to the extension authors.

## Deleting Your Data

- **Clear cached translations:** Open **Settings → Translation Cache → Clear** (or set cache size to `0 MB`).
- **Clear token statistics:** Open **Usage → Clear data**.
- **Remove authentication:** Open **Settings → Sign out**.
- **Remove everything:** Uninstall the extension from `chrome://extensions/`.

## Contact

For privacy questions, open an issue at [Sneezry/YouCanRead](https://github.com/Sneezry/YouCanRead/issues).
