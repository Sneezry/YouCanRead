## Summary

<!-- Briefly describe what changed and why. -->

## Verification

- [ ] `bun run typecheck` passes
- [ ] `bun test` passes (and new/fixed behavior has focused tests)
- [ ] `bun run build` succeeds

## Checklist (when applicable)

- [ ] **DOM & visual safety**: No page DOM structure mutation; injected visuals stay in closed Shadow DOM with `pointer-events: none` and clean teardown.
- [ ] **i18n symmetry**: Added/updated keys exist across `en`, `zh_CN`, and `zh_TW` in `public/_locales/`.
- [ ] **Brand icons**: If `public/icons/logo.svg` changed, PNGs were regenerated via `bun run icons`.
- [ ] **Manifest / packaging**: If `public/manifest.json` or release scripts changed, `bun run package` passes.
