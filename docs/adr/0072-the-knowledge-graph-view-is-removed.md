# ADR-0072: The Knowledge graph view is removed

Status: Accepted (2026-11-14)

> **Supersedes** [ADR-0016](0016-knowledge-graph-view-is-page-centric.md), [ADR-0017](0017-knowledge-graph-view-renders-with-sigma.md) and [ADR-0051](0051-knowledge-graph-view-is-a-structure-diagnostic.md). [ADR-0053](0053-system-map-is-a-bounded-drill-down-of-the-forest.md) amended ADR-0051 and was never built; it is not revived by this ADR.

ADR-0051 kept the `/wiki/graph` view alive by giving it a diagnostic job, to be delivered in four slices (COD-191 to COD-194). Nearly three months later none of them had shipped. The view was still role-blind, so it still drew every Category as a floating "Overview" island. Every question it could answer already had a surface that answers it and owns the action: Drift for stale pages, graph health on the Drift dashboard for dangling links and unlinked pages, Consolidation for misfiled pages and near-duplicates, and the Coverage map for what the code holds. The findings rail would have shown Consolidation's own candidates again, one click away from Consolidation itself.

## Decision

**Delete the view.** The `/wiki/graph` route, its components (`src/components/wiki/graph/`), the graph payload serializer, and the sidebar and graph-health links to it go. So do the sigma, `@sigma/node-border` and ForceAtlas2 dependencies, which only the view used.

**The Page graph stays.** The Page graph is the data, and the view was only one reader of it. `scanCrossLinks` and `crossLinkEdges` still feed the related-pages rail, and `checkPageGraph` still feeds graph health on the Drift dashboard. `buildPageGraphData`, which shaped nodes, cited files and overlap edges for the canvas, goes with the view.

**graphology stays.** The import graph uses it for Louvain clustering (`src/lib/code/graph/cluster.ts`, ADR-0022).

## Consequences

- COD-191 to COD-194, ADR-0051's four slices, are closed without being built.
- The Unlinked condition keeps the meaning ADR-0051 gave it, and graph health still reports it. The code still names it `orphans`/`OrphanPage` in `checkPageGraph` and still exempts pages by `type !== "overview"` rather than by role. That rename and rule change were part of slice 1. They remain a correct follow-up to graph health, but nothing now depends on them.
- CONTEXT.md drops **Knowledge graph view** and **Graph finding**.
- The dogfood wiki's Pages that describe the view now cite deleted files. Drift reports them as Broken, which is the drift engine working. They are repaired or discarded through the normal repair flow.
