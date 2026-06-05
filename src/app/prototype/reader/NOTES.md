# Reader prototype — verdict

**Decided 2026-05-25.** Docs-site shape (Variant C) won.

## What was tested

Three radically different reader chromes, all wrapping the same page content (`VariantMDX`).

- **A — Notion three-pane**: permanent left sidebar (with Recently-changed rail), center page, right slide-over for citations. The most "knowledge-base" feel.
- **B — Reader-first minimal**: no permanent sidebar (page tree hidden behind a "Pages" pill); citations pin to a stacked dock at the bottom of the viewport; full-width prose.
- **C — Docs-site** (winner): top nav with search + settings, left sidebar with grouped tree, right TOC with scroll-tracking, citations open as modal dialogs with an "Open in editor" CTA.

## Why C

Three reasons converged:

1. **The right TOC** is unique to C and pulled real weight — on a long Flow page like Stripe checkout, the "On this page" rail with scroll-tracking lets the reader orient quickly without scrolling back to find headings. Neither A nor B has an equivalent.
2. **Modal citations focus attention.** A's slide-over covers part of the prose; B's bottom dock chews vertical space when multiple are pinned. The modal in C is disruptive on purpose — a citation is a *context switch into the code*, and the modal treats it as such. The reader either reads the code or returns to the page; no half-states.
3. **The chrome feels familiar.** Engineers already know how to use a docs-site reader (Docusaurus, Mintlify, Cloudflare, Stripe's own docs). A and B both required the reader to *learn* the surface. The product's job is to give back the mental model — making them learn a new reader UI is friction against that.

## What C costs

- **No "Recently changed" rail by default.** The drift signal is present only as colored dots in the sidebar tree, which is quieter than A's rail at the top. Mitigation: a dedicated `/recent` route is cheap to add later if the signal proves too quiet.
- **Modal is heavy for "just peek at the code".** A repeat-reader who clicks many citations in sequence will feel the modal-open-close churn. Mitigation: keyboard shortcut (`Esc` already closes; arrow keys could navigate citations) — not built yet.
- **Right TOC eats space below ~lg breakpoint.** Currently hidden under lg (1024px). On narrower screens the reader loses the orientation rail entirely.
- **Implementing in-page TOC requires reading the rendered page's headings.** In the prototype this is hardcoded; in production it has to be extracted from the MDX at render time (or generated as a sidecar at generation time).

## Status

VariantC is wired with mock data (PAGES, RECENT_CHANGES — though only the sidebar dots show drift in this variant; recent-changes is unused). The page content is the existing `VariantMDX` from the page-shape prototype.

Files retained:
- `variants/VariantC.tsx`
- `_data.ts` (mock page tree, drift states, recently-changed)
- `_mock-source.ts` (mock source bodies for citation modal)

Files removed:
- `variants/VariantA.tsx`
- `variants/VariantB.tsx`
- `src/components/prototype-switcher.tsx`

## Open follow-ups for the real implementation

- Wire the TOC entries from the rendered MDX (heading IDs, IntersectionObserver against the live document)
- Connect the search bar to a real index
- Pick the `Recently-changed` surfacing strategy (separate route, sidebar section, top banner)
- Decide where the "Verify this page" affordance lives — this is part of the next grill round (trust/verification)
