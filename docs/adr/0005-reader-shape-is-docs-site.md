# Reader uses a docs-site shape, not a Notion-style three-pane

> **Amended by [ADR-0013](0013-hierarchical-identity-forest-and-routing-map.md) and [ADR-0014](0014-demand-driven-expansion.md).** The left sidebar's page tree is now a **navigation forest** (multiple roots, sub-pages nested under their parent), not a type-grouped list — `type` is metadata only. The docs-site shape, right-rail TOC, and citation-modal decisions are unchanged. ADR-0014 adds a floating **selection** toolbar (find-related / expand) as a new reader affordance.
>
> **Extended by [ADR-0016](0016-knowledge-graph-view-is-page-centric.md) and [ADR-0017](0017-knowledge-graph-view-renders-with-sigma.md).** A new full-canvas **Knowledge graph view** route (`/wiki/graph`) is added as a top-nav destination — a force-directed, page-centric rendering of the **Page graph** for co-equal comprehension and navigation. It does not change the per-page reader layout described here.

The wiki reader has a top nav (project name + search + settings), a left sidebar with the page tree, the page content in the center, and a right rail with an in-page table of contents that scroll-tracks the current heading. Citations open as modal dialogs (not a right slide-over and not an inline expansion) with an "Open in editor" affordance.

We chose this over a Notion-style three-pane (sidebar + center + right slide-over) and over a reader-first minimal layout (no permanent sidebar; citations pinned to a bottom dock) because the right TOC adds load-bearing value that neither alternative has, the modal treats citations as deliberate context switches into code rather than ambient peeks, and the docs-site shape is one engineers already know how to navigate from Docusaurus / Mintlify / Stripe docs / etc. Onboarding friction against the "regain the mental model" thesis is harmful, so we don't make readers learn a new reader UI.

We accept the costs:

- **Recently-changed is quieter** than VISION.md's original brief intended (which surfaced it at the top of the sidebar). The drift signal in the reader is now only colored dots on the sidebar tree. A dedicated route or sidebar section can be added later if this proves too subdued; the dots are a deliberate floor.
- **Modal is heavier than a slide-over** for users who peek at many citations in sequence. Keyboard shortcuts (Esc to close; arrow-key citation navigation) will mitigate this in v1.1 but are out of scope for v1.
- **Right TOC needs ≥ lg viewport** and depends on the renderer being able to extract headings from the MDX page — in v1, a sidecar TOC generated at the same time as the page, or a runtime DOM walk, both work.

Considered options:

- Notion three-pane (sidebar + slide-over) — rejected for the reasons above; the slide-over also persistently steals visible prose width.
- Reader-first minimal (no permanent sidebar) — rejected because the bottom-dock citation pile becomes unwieldy past 2-3 pins and because the "Pages" popover hides the page tree behind a click, making navigation feel modal.
