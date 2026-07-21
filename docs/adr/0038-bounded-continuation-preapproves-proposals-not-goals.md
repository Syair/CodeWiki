# Bounded continuation pre-approves proposals, not goals

**Status:** Accepted

## Context

The durable **Proposal queue**, review presets, shared Agent capacity, grouped generation, and scout-ahead remove most repeated Planning work. The remaining temptation is a continuous mode that keeps choosing and generating Pages until a broad Coverage goal is met. That would weaken the Planning Module's existing invariant: an Agent-proposed Page is reviewed before CodeWiki writes it.

The product needs a way to approve more work once without turning a Coverage goal into permission for unknown future Pages. The authorization must also remain truthful when evidence changes, generation partially fails, the CLI rate-limits, or the ephemeral application restarts.

## Options considered

| Contract | Human review | Efficiency | Risk | Decision |
| --- | --- | --- | --- | --- |
| Review every wave | Review each 8-Page wave before generation | Reuses the queue, but keeps the repeated-start/repeated-approval loop | Lowest autonomy, highest interaction cost | Rejected as the current behavior with larger buttons |
| Pre-approved Proposal queue | Review a concrete set of evidence-bearing proposals once; generate only those ids inside an explicit envelope | Removes repeated starts and allows grouped generation/scout-ahead | Bounded by known content; future proposals still wait | **Chosen** |
| Goal-based continuation | Authorize a goal such as “reach 80% Coverage” and let future scouts choose Pages | Maximum unattended progress | A metric silently becomes authority to generate unknown Pages; partition drift can change the goal underneath the run | Rejected for violating review-at-birth |

## Decision

**Bounded continuation is an execution permission over specific reviewed proposal ids and evidence hashes. It is never permission over a prompt, an Area in the abstract, or future scout output.** The user may approve a set from the current evidence-validated Proposal queue and ask CodeWiki to generate that set without another wave-level click. Scout-ahead may continue filling the queue, but newly discovered proposals are `queued`, not approved, and cannot enter generation until a person reviews them.

### Authorization envelope

Submitting the confirmation creates one durable, immutable **Planning authorization**. Every field is shown before approval; no “automatic” default is hidden.

| Bound | Contract |
| --- | --- |
| Approved content | Exact proposal ids plus the evidence hash reviewed by the user |
| Pages | Hard maximum of 8, 16, or 24 successful Page writes, never greater than the approved id count |
| Agent calls | Hard maximum across generation, validation retries, grouped fallback, and optional scout-ahead calls |
| Estimated tokens | Hard pre-call budget using the existing measured estimate; CodeWiki does not start a call when its estimate would cross the remaining budget, and reports any one-call estimation overshoot |
| Elapsed time | Hard wall-clock deadline measured from explicit Start/Resume, excluding time paused for review |
| Scope | Exactly one approved Coverage scope or Area id; a proposal leaving that live scope invalidates its approval |
| Coverage target | Optional explicit documented-file count or percentage that may stop work early; it never admits another proposal |
| Concurrency | Explicit value no greater than the configured global Agent capacity; all lanes still share the same semaphore |
| Failures | Explicit total and consecutive validation-failure thresholds; retries consume call/token/time budgets |

The initial UI presets may propose conservative call, token, time, and failure bounds derived from measured history, but confirmation always spells out the concrete numbers. A missing bound is invalid input, not infinity.

### State contract

The user sees one primary run state and per-proposal status. Similar words are intentionally not collapsed:

| State | Meaning | May invoke an Agent? |
| --- | --- | --- |
| `queued` | Fresh proposal exists but is outside any authorization | Scout-ahead may update its evidence; generation may not start |
| `approved` | Proposal id and evidence hash are inside the confirmed envelope and await capacity | Yes, within every remaining bound |
| `generating` | One approved proposal or compatible group owns Agent capacity | Yes |
| `paused-for-review` | No more authorized fresh work can run, while unapproved ready proposals or a revalidation decision need a human | No generation; bounded scouting may finish |
| `completed` | All authorized work finished or the explicit Coverage target was reached without a stop condition | No |
| `stopped` | Work ended with a stable reason code and evidence; resume is never implicit | No |

The UI always renders the reason beside `stopped`, plus consumed/remaining Pages, calls, estimated tokens, elapsed time, and the current queue counts. `paused-for-review` is not success and `stopped` is not a generic error.

### Stop and pause rules

The scheduler checks live truth before reserving every Agent call and again before each Page write.

- **Authorized proposals depleted:** `completed` if every approved proposal is done and no unmet target remains; `paused-for-review` when fresh unapproved proposals are ready; otherwise stop as `depleted-valid-proposals` when the target remains but no fresh authorized work can advance it.
- **Stale evidence:** release the affected reservation and stop the run as `evidence-changed`. The user returns to review; CodeWiki never silently swaps in a replacement proposal.
- **Partition drift:** stop as `partition-drift` before more generation. Refresh Areas is a separate reviewed structural operation.
- **Validation failures:** an individual Page may retry inside the envelope. Reaching either configured threshold stops as `validation-threshold`; successful sibling Pages remain written.
- **Rate limit or provider capacity rejection:** honor a bounded `Retry-After` only when it fits the remaining elapsed budget. Otherwise stop as `rate-limited`; there is no unbounded retry loop.
- **User cancellation:** abort queued and cancellable in-flight Agent work, stop as `cancelled`, and revoke all unused approvals.
- **Application restart:** never auto-resume. A recovered authorization is `stopped: application-restarted` until the user explicitly revalidates and resumes it.
- **Coverage target reached:** finish as `completed: target-reached`, even when unused approved proposals remain; those entries return to `ready` after revalidation.
- **Any hard bound reached:** stop with the specific reason `page-limit`, `call-limit`, `token-limit`, or `time-limit`. Concurrency is enforced rather than exceeded, so an impossible capacity setting fails confirmation.

### Cancellation, restart, and durable effects

Generated and validated Page files are ordinary committed-wiki candidates and always survive cancellation or restart. A Page is written only after its complete output passes validation; abandoned partial stdout is diagnostic data, not a Page.

On user cancellation, unused proposal approvals do **not** survive: their backlog entries return from `approved` to `ready` if still fresh. On application restart, the authorization record and unused approval ids survive for audit and possible explicit Resume, but no Agent starts. Resume first rebuilds live Coverage and the Routing map, refreshes decisions and evidence, drops invalid approvals to `stale`, recomputes all remaining counters, and presents the changed envelope for confirmation.

### Grouped generation and partial failures

Grouped generation is eligible only when every member is individually approved, evidence-fresh, scope-compatible, and admitted by the remaining Page/call/token/time bounds. One grouped invocation consumes one Agent call; every successfully validated Page consumes one Page slot. A malformed member may use the existing single-Page fallback, which consumes another call and token estimate.

A failed member does not roll back successful siblings and does not authorize a substitute. Independent approved proposals may continue while failure thresholds remain. The failed id stays visible with retry evidence; retrying it consumes the same authorization's remaining budgets. Page capacity counts successful writes, while call/token/time and failure bounds prevent retries from becoming unbounded.

## Reviewable interaction contract

1. **Queue:** Plan shows ready/stale/updating counts and the 8/16/24 review preset.
2. **Review:** The user edits, defers, marks not useful, and selects concrete proposals exactly as today.
3. **Authorize:** A new “Generate approved set” confirmation shows the exact proposal count and immutable scope, plus editable hard call, token, elapsed-time, concurrency, and failure bounds. It explicitly says that future scout results will pause for review.
4. **Run:** The progress surface separates `approved`, `generating`, successful, failed, and newly queued proposals. A fixed budget strip shows consumed versus remaining values and one Stop control.
5. **Pause:** When authorization is exhausted but the queue has new work, the surface becomes `paused-for-review` and offers “Review ready proposals”; it never auto-extends the envelope.
6. **Stop/Resume:** A stopped surface names the reason. Resume is offered only for resumable reasons and always opens revalidation plus a new confirmation before invoking an Agent.

## Follow-up implementation slices

The authorization model is closed; implementation should not reopen it. Work can be sliced vertically as:

1. Persist the authorization envelope, counters, reason codes, and pure state reducer.
2. Add the review confirmation and accessible bound controls with history-derived suggestions.
3. Add a reservation-based scheduler that enforces every bound before Agent calls and Page writes.
4. Integrate grouped generation, retry accounting, and partial-failure thresholds.
5. Add cancellation, restart recovery, revalidation, and explicit Resume.
6. Add progress/paused/stopped UI, throughput reporting, and end-to-end crash/rate-limit tests.

## Consequences

- CodeWiki can remove repeated wave starts without weakening review-at-birth.
- Scout-ahead remains useful but cannot smuggle new proposals into an existing authorization.
- Continuation is bounded in content and resources, not merely by a friendly label.
- Restart safety requires a small durable authorization record, while execution remains explicitly user-resumed in the ephemeral app model.
- Coverage goals may stop approved work early, but may never authorize additional work.
