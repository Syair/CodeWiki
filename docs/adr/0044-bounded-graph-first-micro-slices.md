# Oversized Planning scopes subdivide into bounded, graph-first micro-slices

> **Amends [ADR-0031](0031-coverage-planning-workflow-slices.md)** (COD-107). The planning unit stays the mechanically-built slice; this ADR bounds it. Blocked-on work: [ADR-0043](0043-task-scoped-repository-access-for-agent-invocations.md) made scout evidence enforceable per invocation — this ADR makes the evidence itself small enough for that enforcement to mean something.

ADR-0031's Area slice seeds *all* of an Area's gaps, and its one-hop context grows with the import graph. On a large Area that is an unbounded scope: the scout burns tool rounds (and, before ADR-0043, wandered the whole repository), the serialized evidence dwarfs the prompt budget, and one changed file invalidates the single cache entry covering the entire Area. A breadth-first folder walk would cap exploration, but folder boundaries do not reliably match business workflows — a login Flow crosses `ui/`, `routes/`, `services/`, and `persistence/`.

**So subdivision is graph-first, and directory locality is only a packing/splitting guide.** `buildPlanningSlices` now subdivides any oversized Area, boundary, or Unmapped scope before an Agent sees it:

1. **Units** are connected components over the seed gaps *plus their one-hop connectors*, projected back onto the seeds. Two gaps joined only through an already-Documented connector file still form one unit, so an import-connected workflow stays whole across folders.
2. Only a unit larger than the hard target cap is split, and the **controlled split follows directory locality**: whole directories stay together when they fit; only a directory larger than the cap falls back to path-run chunking. Locality partitions — it never joins files the graph did not join.
3. Small units **pack into bins bucketed by the directory of their first file**. Packing never crosses a bucket, so an edit re-bins at most its own directory bucket; every other micro-slice keeps its identity and its scout-cache entry stays valid. Micro-slice ids are content-derived (`area:<areaId>/<first seed>`), never positional.

## The bounds are enforced constants, not prompt guidance

`MAX_SLICE_TARGETS` (12), `MAX_SLICE_CONTEXT_FILES` (24), `MAX_SLICE_EDGES` (80), `MAX_FRONTIER_EDGES` (40), `MAX_BRIEF_PAGES` (24), `MAX_SLICE_EVIDENCE_CHARS` (32,000). Rationale: a scout does its best work on a workflow-sized scope of about a dozen targets; context exists to orient, not to become a second scope (≈2× targets); and the serialized evidence must stay a small fraction of any Agent's context window (~8k tokens at 4 chars/token) so prompt, retry feedback, and output all fit. Context under the cap is chosen by rank — connectors touching more seeds first, Documented connectors before undocumented — then re-sorted by path for stable presentation. When the serialized payload still exceeds the ceiling, the lowest-ranked context is shed first; targets are never shed.

## Ownership and frontier

**One documented ownership policy:** micro-slices partition their scope's gaps — every live gap is a *target of exactly one* micro-slice per build. Boundary scopes use the same target and edge caps as Area and Unmapped scopes, so no alternate slice producer can bypass the bound. Connector files appear only as context and are never counted as Coverage targets or estimated gain (unchanged from ADR-0031's `seedGaps` contract).

**What a bound cuts off is retained, typed.** `frontierEdges` on each slice are the import edges with exactly one endpoint among its seeds — the workflow continuations crossing the micro-slice boundary. Continuations whose far endpoint is invisible to the scout (outside the supplied evidence) survive the cap first, because nothing else records them. Frontier edges are scheduling evidence for later batches; they enter neither the scout prompt nor its cache identity. The persistent cross-batch Handoff frontier remains separate follow-up work (COD-109).

**Selection keeps the ADR-0031 floor semantics at the Area level, not the micro-slice level.** Round 1 seats at most one representative micro-slice per gap-bearing Area (highest degree, stable id on ties); leftover micro-slices compete in round 2's marginal-gain fill, so every gap remains eligible and rotation still falls out of live Coverage.

## We accept these costs

- More slices exist per Area, so a single batch documents a large Area more slowly. That is the point: each invocation is bounded, and rotation plus round-2 fill still reach every gap (the ~1000-file fixture proves no permanent starvation).
- Packing by directory bucket can seat two graph-unrelated small units in one micro-slice. The alternative — packing purely by size — made bin membership global, so any edit anywhere re-keyed the whole Area's caches.
- A workflow whose import chain exceeds the target cap is split even though it is one business flow. The cut is recorded as frontier evidence rather than silently lost, and merge can still join the halves through scout-reported Handoffs.

## Considered and rejected

- **Breadth-first folder walk as the subdivision.** Bounded, but folder ≠ workflow; the motivating UI→route→service→persistence chain would shatter by construction. Rejected as the model; retained only as the tie-breaker/controlled-split guide.
- **Louvain/label-propagation communities inside an Area.** Non-trivial determinism burden for marginal gain over connected components at this scale; component-plus-connector projection already captures the workflow chains the fixture cares about.
- **Cap by serialized size alone.** A single size ceiling lets one dimension (say, 60 tiny targets) starve another (edges); per-dimension caps keep each slice shaped like a workflow, and the size ceiling is the final backstop.
- **Index-suffixed micro-slice ids (`area:x#3`).** Positional ids re-key every sibling when one bin shifts, defeating local cache invalidation. Content-derived first-seed ids change only when the slice itself changes.
