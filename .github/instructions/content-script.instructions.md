---
applyTo: "src/content/**"
---

# Content Script Guidelines (`src/content/**`)

- **In-place text updates only:** Modify `Text.nodeValue`, input `placeholder`, and `document.title`. Never wrap text nodes in new elements or reorder DOM children.
- **Preserve inline markup via `<tN>` slots:** Keep `<a>`, `<strong>`, `<em>`, and immutable inline tags (`<code>`, `<pre>`, `<kbd>`, math, `translate="no"`, icon fonts) intact. Restore original text losslessly on restore/cancel.
- **Closed Shadow DOM isolation:** Mount all injected UI (`progressIndicator.ts`, `translationOverlay.ts`) inside closed Shadow DOM roots with `pointer-events: none`, high z-index, and clean teardown on completion or cancellation.
- **Canvas & scrollbar-gutter alignment:** Always size and scale the overlay `<canvas>` from its actual CSS `getBoundingClientRect()` (not `window.innerWidth`) to prevent horizontal drift on pages with `scrollbar-gutter: stable`.
- **Visual design unity:** Keep the animated blue-purple gradient palette consistent across the top progress bar, favicon ring, radar light-strip scan, and proper-noun highlight boxes. Radar scan illuminates chunk outlines locally inside the passing light strip rather than flashing full containers.
- **Visibility & Shadow DOM safety:** Respect `domVisibility.ts` clipping/SR-only filters (`.sr-only`, `clip-path`, `opacity: 0` skip links, slotted screen-reader content). Reuse a single `MutationObserver` across `document.body` and discovered ShadowRoots, and skip detached roots.
- **Transport resilience:** Never bisect or permanently blacklist text blocks when `TRANSLATE_BATCH` fails with `BackgroundTransportError` (transient MV3 SW disconnect).
- **Subframe guards:** Page-level indicators (`TopProgressBar`, `FaviconProgressIndicator`) must no-op inside iframes (`window !== window.top`).
