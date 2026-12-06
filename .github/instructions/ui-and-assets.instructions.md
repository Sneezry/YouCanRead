---
applyTo: "public/**,src/options/**,src/usage/**,src/popup/**"
---

# Extension UI & Brand Asset Guidelines

- **Minimalist disclosure:** Show only information that affects normal use. Omit verbose helper text, redundant labels, and internal diagnostics.
- **Unified shell & tokens:** `public/options.html` and `public/usage.html` share `public/ui.css`. Respect shared tokens, navigation shell, and `[hidden] { display: none !important; }`—never break panel mutual exclusivity (e.g., GitHub signed-out / device-flow / signed-in states in `src/options/authUi.ts`).
- **Safe DOM rendering:** Populate dynamic user/model/page strings via `textContent` or safe DOM helpers—never interpolate untrusted strings into `innerHTML`.
- **Modal confirmation:** Use `src/shared/confirmDialog.ts` (`role="alertdialog"`) rather than blocking `window.confirm`.
- **SVG logo source of truth:** `public/icons/logo.svg` is the single vector source of truth for the Dual Lens brand mark. Render `icons/logo.svg` directly in HTML UI pages (without `border-radius` clipping) and regenerate `public/icons/icon-{16,32,48,128}.png` with `bun run icons` whenever `logo.svg` changes.
