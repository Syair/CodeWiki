# Coverage campaign schedules gated batches to a fixed point

**Status:** Accepted

## Context

Reaching full Coverage on a large repository takes dozens of Planning batches, and today every batch is one manual click: `startPlanning` prepares and scouts, the run parks in review, approval generates, and `summary` is terminal. ADR-0038 already rejected goal-based continuation — a Coverage metric must never become authority to generate unknown Pages — but it bounded a single authorization, not a schedule.

Two gaps block any "run until done" flow. Nothing records that a gap was considered and yielded nothing: a slice whose scout proposes zero pages is rebuilt and re-selected every run, and the progress-ascending Area rotation seats a permanently stuck Area *first* each batch, so a loop has no termination signal. And no run state survives between batches except the evidence artifacts (proposal backlog, handoff frontier, scout cache) — run state is deliberately ephemeral (ADR-0011) — so a long-lived flow needs its own explicit contract for interruption and restart.

## Options considered

| Review model | Human oversight | Verdict |
| --- | --- | --- |
| Fully autonomous until a Coverage goal | None at birth | Already rejected by ADR-0038; not reopened |
| Post-hoc review: generate ungated, land Pages in the Review queue like Expansion | After the spend | Rejected — outline-provenance Pages would lose review-at-birth, and Agent spend lands on pages review would have declined |
| Async review-at-birth: the campaign never idles while approved work remains; the user reviews in parallel | Before every write, unchanged | **Chosen** |

## Decision

A **Coverage campaign** is a scheduling wrapper over the existing gated machinery. It never holds authority: generation consumes only explicitly approved Proposal queue entries, exactly as ADR-0038 defines, and the campaign's job is to keep the lanes busy — generate while approvals exist, scout while the queue is below its stock, wait otherwise.

- **Bounded unattended scouting.** When approvals run dry, scouting continues only until the queue holds a bounded stock of ready proposals (default about twice the review preset, set at launch), then idles. Reviews stay warm without open-ended unattended spend, and evidence rot is limited to a small stock.
- **Explicit envelope.** A campaign is launched with hard Agent-call, token, and elapsed-time bounds. A missing bound is invalid input, not infinity — ADR-0038's rule, applied to the schedule, and needed more here because the scouting lane spends with no per-item approval.
- **Fixed-point termination via exhausted slices.** A slice scouted at its current evidence that yields no surviving proposal is recorded **exhausted**: machine-local, evidence-hash-keyed bookkeeping beside the backlog and frontier, revived by any change to the underlying evidence, never Coverage truth. The campaign completes when every remaining gap's slice is exhausted at current evidence, no ready or approved proposal remains, and nothing is generating; the completion report lists the residue and why. Coverage stays tri-state and mechanical — exhausted files remain honest gaps.
- **Stale approvals skip, not stop.** An approved proposal whose evidence changes before generation loses its approval and returns for re-review at the new hash; the campaign continues with the rest. This narrows ADR-0038's `evidence-changed` stop rule for the continuous context only — both of its invariants stand (nothing unreviewed is generated; nothing is silently swapped in), the halt consequence alone is softened, because a halt-on-any-commit campaign on an active repository degenerates to manual batches.
- **Interruption and restart.** Stop aborts in-flight Agent work through the existing per-run cancellation path; validated Pages survive, unused approvals revoke to ready. A durable campaign record exists for audit and explicit Resume; restart never auto-resumes (ADR-0038), and Resume revalidates evidence before any Agent starts.

## Consequences

- Slice selection must treat exhaustion as a filter, and the progress-ascending Area rotation must not re-seat exhausted Areas first — today's rotation actively prefers the slices a campaign has proven fruitless.
- Two new machine-local artifacts: the slice-exhaustion store and the campaign record, siblings of the proposal backlog and frontier under the wiki dir's cache. Neither is ever committed nor read as Coverage.
- The single-run phase machine is unchanged: the campaign sequences legal runs rather than adding phase edges, and it is a per-project singleton beside the existing planning and refresh run stores, sharing the same Agent-capacity semaphore.
- Campaign scale exposes existing caps as real limits (scout cache 256 entries, frontier 500 entries): overflows must surface in the campaign report rather than silently re-spending.
- The completion report is the product's first explicit statement that "not everything deserves a page": residue is a designed outcome, not a failure.
