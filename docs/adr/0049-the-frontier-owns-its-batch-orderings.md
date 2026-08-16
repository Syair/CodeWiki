# The Handoff frontier owns its batch orderings

> **Extends [ADR-0046](0046-cross-batch-handoff-frontier.md)** (COD-168). The lifecycle that ADR ruled on is unchanged; this ADR moves the enforcement of it out of the caller.

ADR-0046 gave the frontier a careful lifecycle — selective staleness, group-consistent match dissolution, aging toward `exhausted`, revival by fresh observation. It did not say where that lifecycle would be *executed*, and it landed in two very different places.

**Completion** got one operation: `updateFrontierAfterScouts` read, recorded, matched, resolved aliases, marked proposed, and persisted, behind a single call.

**Preparation** got an eight-call sequence open-coded in `planning-ops` — read, reconcile, stale, age, seed, match, plan the flow lane, write — surrounded by its own `try`/`catch`, its own fingerprint plumbing, and its own `run-${Date.now()}`. The steps were individually well-tested. The *order* between them was tested nowhere, and the order is where the lifecycle actually lives:

- **Age before stale** charges an observed run to evidence the same run found stale, pushing an entry toward `exhausted` on evidence that no longer holds — the double-count ADR-0046's lifecycle forbids.
- **Seed before stale** refreshes fingerprints before anyone compares them, so changed evidence is never detected and a match group survives on evidence that moved underneath it — the "schedule a Flow from vanished evidence" case ADR-0046 rules out.
- **Seed before age** charges a revived entry an observation for the very run that revived it.

Each of these is one line-swap away, in a file whose subject is Planning, not frontier lifecycle.

**So preparation becomes one operation that owns its order**, mirroring completion: `prepareFrontierBatch` in `handoff-frontier.ts`, with the six ordering constraints stated as the reason the operation exists and each pinned by a test that fails when the steps are swapped. The individual steps — and the normalization/identity helpers no caller needed either — stop being module exports and move behind `_frontierInternals`, a handle marked for unit tests. The exported function surface goes from seventeen to five: the two operations, the run-id mint, and the persistence pair. Any code reaching past that says so at its import site.

**One batch is one observed run.** Preparation minted `run-<now>` and completion minted a second one minutes later, so a single batch left two different `lastObservedRun` stamps in a store whose aging and pruning are both keyed on observations. The identity is now minted once at preparation as a `BatchRunId`, carried on the prepared run, and reused at completion.

**The Area exclusion moves into the operation.** ADR-0046 excludes Area-scoped plans from the flow lane, because injecting cross-Area workflow work into an explicit single-Area intent violates the scope the user asked for. That rule was an `if (!overview)` at the call site — the same "each caller remembers" shape this ADR is removing. `prepareFrontierBatch` now takes the scope and returns an empty lane for `area` without touching the frontier at all, which also means an Area run can no longer age, seed, or prune evidence belonging to the batch lane's lifecycle.

**The Agent stays outside the core.** Completion needs one bounded semantic alias comparison, which needs an **Agent**; the frontier core must not. `completeFrontierBatch` takes `resolveAliases` as an injected comparator, and `frontier-update.ts` shrinks to the adapter that supplies the Agent-backed one. Tests supply a deterministic fake — two adapters, so the seam is real rather than hypothetical.

## Consequences

Accepted:

- **A test-only handle in the public surface.** `_frontierInternals` is exported, so "the surface is two operations" is a convention the underscore announces rather than something the compiler enforces. The alternative — deleting ~30 well-aimed per-step unit tests to prove a point about encapsulation — would trade real coverage for a nominal win.
- **Fail-open moved inside.** `prepareFrontierBatch` catches, logs, and returns an empty lane. Callers can no longer choose to let a frontier failure propagate; ADR-0046 says they never should.
- **An Area run now carries a `frontierRunId`.** It prepares no lane, but its scouts' Handoffs still fold in at completion, and stamping them with the run's own identity is what makes that observation attributable.

Rejected:

- **A separate `frontier-batch.ts` holding both operations.** It would leave `handoff-frontier.ts` exporting all twelve steps to its new neighbor — the surface would move, not shrink.
- **Passing the Agent into `completeFrontierBatch`.** Simpler by one indirection, at the cost of dragging Agent construction, capacity, and metering into a module whose determinism is what makes restart recovery an ordinary read.
- **Keeping the exclusion in `planning-ops`.** It reads naturally next to the Area branch, but it is precisely the class of caller-held invariant that made preparation drift from completion in the first place.
