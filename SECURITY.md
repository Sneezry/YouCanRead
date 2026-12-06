# Security Policy

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, use [GitHub Private Vulnerability Reporting](https://github.com/Sneezry/YouCanRead/security/advisories/new) on this repository and include:

- Affected component or file path
- Steps to reproduce or proof of concept
- Potential security impact (e.g., XSS, token leakage, privilege escalation)

## Security Boundaries & Design Controls

- **Authentication:** Uses GitHub OAuth Device Flow (`read:user` scope) directly against `https://github.com` and exchanges short-lived Copilot tokens directly with GitHub endpoints. No credentials are sent to any third-party backend.
- **No remote code execution:** All JavaScript is bundled statically at build time (`dist/`). No `eval`, remote script loading, or `innerHTML` interpolation of untrusted web/LLM strings.
- **Closed Shadow DOM isolation:** All visual feedback injected into web pages (top progress bar, radar scan canvas, proper-noun highlights) is isolated inside closed Shadow DOM roots with `pointer-events: none`.
- **In-place text updates:** Translations only update `Text.nodeValue`, `placeholder`, and `document.title`, preventing HTML injection from LLM outputs into host pages.
- **CI/CD least privilege:** GitHub Actions workflows default to `permissions: contents: read`; only the release job elevates `contents: write`. Chrome Web Store publishing uses API v2 via scoped GitHub Secrets/Environment credentials.
