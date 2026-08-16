# A persistent Handoff frontier closes workflows across Planning batches

> **Extended by [ADR-0049](0049-the-frontier-owns-its-batch-orderings.md)** (COD-168). The lifecycle below is unchanged; its enforcement moved out of the Planning caller into two frontier operations — preparation and completion — which own the step order, share one batch run identity, and own the Area-scope exclusion.

> **Extends [ADR-0031](0031-coverage-planning-workflow-slices.md)/[ADR-0044](0044-bounded-graph-first-micro-slices.md)** (COD-109). Micro-slices bounded what one scout sees; this ADR remembers what the bounded scouts saw, so bounding does not cost workflow discovery. Consistent with [ADR-0038](0038-bounded-continuation-preapproves-proposals-not-goals.md): everything the frontier produces still enters the mandatory Plan review gate.

Merge joins Handoffs only within one batch. With bounded micro-slices, a business workflow's UI, route, service, and persistence endpoints are routinely discovered in *different* batches — the emit side of `POST /api/orders` in batch 1, the consume side in batch 3 — and the join never happens. The alternative, one Agent scanning the whole repository, is exactly what ADR-0042/0044 exist to prevent.

**So Planning keeps a small, restart-safe evidence frontier** (`.cache/handoff-frontier.json`, atomic writes, bounded at 500 entries): operational planning state, never wiki truth, never Coverage input. An entry is one observed workflow edge — a scout-reported semantic Handoff, or a mechanical import-boundary edge a micro-slice retained (COD-107 `frontierEdges`) — carrying typed normalized evidence only: endpoint key and direction, kind, source micro-slice and Areas, cited paths, a content fingerprint, counterpart candidates, a state (`unmatched → matched → proposed`, with `stale` and `exhausted` exits), and the last-observed run. No prompts, completions, or source bodies, ever.

## Matching is mechanical first, semantic only for evidenced aliases

Exact matches — same kind and normalized key, opposite directions, different slices — are code, and they work across process restarts because matching is a pure function over the persisted store. Alias pairs (near-miss keys, e.g. `POST /api/login` vs `POST /api/login/submit`) are first *filtered mechanically* to evidence-backed candidates (same kind, opposite directions, ≥50% key-token overlap), hard-capped per run, and then submitted to ONE bounded no-tools semantic comparison whose verdicts are validated against the supplied pair indexes. A failed comparison means the pairs wait — it can never fail a Planning run.

## Two lanes, explicit budgets, pause not failure

Batch preparation schedules through two interleaved lanes: the **breadth lane** (ADR-0031/0044 selection, unchanged) and the **flow lane** — one stable boundary slice per matched-but-unproposed group (id `frontier:<kind>:<hash>`), plus the current slices owning counterpart paths of unmatched import entries. The flow lane is capped at a quarter of the scout budget (at least 1 when flow work exists), so neither lane starves the other. Flow work beyond the budget is recorded as `pendingFlowSliceIds` and remains eligible — reaching a budget is a pause, never an Agent/tool-limit failure.

## Truthful lifecycle

- **Proposed is earned by completion.** Scheduling a boundary slice does not mark its group `proposed`; only a run that finished scouts and merge does. A cancelled run persists nothing, so its workflow stays eligible and the stable slice id makes the retry a duplicate-free re-enqueue.
- **Staleness is selective and group-consistent.** Each entry's fingerprint covers only its own cited paths; an edit or deletion stales exactly the entries that cited it (deleted files hash to a sentinel). A match is a group invariant: if one member becomes stale or loses its source slice, every live peer is atomically returned to `unmatched`, so a singleton cannot schedule a Flow from vanished evidence.
- **Area churn is remapped, not leaked.** A vanished source-slice id remaps to the current slice owning any cited path; with no owner an `unmatched`, `matched`, or `proposed` entry goes stale rather than pointing at a slice that no longer exists.
- **Nothing lives forever.** Entries unmatched after 12 observed runs become `exhausted` (revivable by a fresh observation); pruning discards exhausted, then stale, then oldest entries beyond the cap.
- **The review gate is untouched.** A matched workflow becomes a boundary *slice* that flows through scouts → merge → review like any other; the frontier never creates a Page, a proposal, or a parent change by itself.

## We accept these costs

- One more machine-local state file with a lifecycle. Corrupt or missing state degrades to re-discovery (empty frontier), never to a crash — the same fail-open posture as every other `.cache` artifact.
- A workflow closes one batch *after* its last endpoint is observed (the flow lane schedules the boundary slice at the next preparation). Progressive discovery is the design; immediacy would require same-batch global joins again.
- The alias comparison spends a bounded Agent call on judgment that can be wrong in both directions. Verdicts only pair *already evidence-backed* candidates, unsure defaults to "different", and a wrong "different" merely waits for more evidence.

## Considered and rejected

- **Persist raw scout outputs and re-run merge over history.** Unbounded growth, re-pays semantic work every batch, and duplicates the proposal backlog's job. The frontier stores only the crossing evidence merge actually joins on.
- **Match aliases with string similarity alone.** `POST /api/orders` vs `POST /api/order` may be one endpoint or two; thresholds guess silently. The mechanical filter finds candidates; a bounded semantic verdict decides, and its uncertainty defaults closed.
- **Auto-propose (or auto-generate) on match.** Violates ADR-0038's review contract and would let operational state mutate wiki truth. Explicit non-goal.
- **A frontier cursor for folder-depth traversal.** Folder depth is not the workflow model (ADR-0044); the frontier follows graph and Handoff evidence instead.
