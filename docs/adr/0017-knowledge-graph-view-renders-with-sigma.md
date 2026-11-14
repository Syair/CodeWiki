# The knowledge graph view renders with sigma.js + graphology behind a renderer boundary

> **Superseded by [ADR-0072](0072-the-knowledge-graph-view-is-removed.md):** the Knowledge graph view was removed on 2026-11-14.

The **Knowledge graph view** (ADR-0016) needs a force-directed renderer. The view's nodes are Pages, so at first glance the scale is small — dozens of nodes — which would point at a hand-rolled SVG/`d3-force` view. We instead choose **WebGL via `sigma.js` + `graphology`**, accessed through `@react-sigma/core`, and we isolate it behind a **renderer boundary** so the choice stays reversible.

**Why WebGL for a "small" graph.** CodeWiki is a *tool* pointed at unknown repos; a large monorepo with heavy **Expansion** can grow into hundreds — plausibly low thousands — of Pages. SVG/`d3-force` degrades past ~500–1,000 DOM nodes (force-tick reflows), exactly where a big wiki lands, so it is the wrong floor for an unbounded tool. `sigma.js` renders on WebGL and is purpose-built for large graphs, giving headroom we cannot bound in advance. We accept that for a 30-node wiki this is more machinery than strictly needed; the cost is paid once and the alternative is a forced migration later.

**Why graphology specifically.** `sigma.js` is built on `graphology`, and `graphology` ships the two algorithms this feature needs as one-call utilities: `graphology-communities-louvain` for cluster detection and `graphology-layout-forceatlas2` for positions. Choosing sigma gets the clustering pipeline for free rather than as a separate dependency we wire by hand.

**The renderer boundary is load-bearing.** Three things stay renderer-independent: (1) **graph data** — nodes from the **Routing map**, cross-link edges from `graph.ts` (ADR-0016); (2) **interaction state** — selection, hover/neighbor-highlight, type filters, color mapping; (3) **clustering** computation. Only the draw layer sits behind a `GraphCanvas` component contract. Swapping renderers later means rewriting that one component, not the feature. This is what makes the WebGL bet safe: if sigma proves wrong, the data and all interaction logic survive.

**Next.js integration.** `sigma.js` touches `window`, so the canvas component is a client component loaded with `dynamic(() => import(...), { ssr: false })` and `SigmaContainer settings={{ allowInvalidContainer: true }}` — the documented App Router pattern. Neighbor-highlight uses sigma's `nodeReducer`/`edgeReducer` (via `useSetSettings`) rather than React re-renders.

We accept these costs:

- **WebGL styling is further from the Tailwind/shadcn theme** than SVG would be — node/label colors are set as data attributes and reducers, not CSS classes. Color-by-type and dark-mode palettes are passed in explicitly. This is the main thing we give up versus a `d3-force`/SVG view.
- **Client-only rendering** — the graph route does not server-render; it shows a loading state until the dynamic import resolves. Acceptable for a full-canvas insight route.

Considered and rejected:

- **`d3-force` + SVG.** Best theme-styling fidelity and accessibility, but the weakest performer at scale; eliminated by the unbounded-repo requirement.
- **`react-force-graph` (canvas).** A lighter middle option that also scales reasonably, but does not bring graphology's clustering pipeline and tops out below sigma. Reasonable hedge if minimizing v1 effort were the priority; it is not, given the scale worry.
