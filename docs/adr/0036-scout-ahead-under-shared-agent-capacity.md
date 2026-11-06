# Scout ahead under one shared Agent capacity

> **Amended (2026-09-23).** The default bound is five calls, not three. ADR-0007's amendment of the same date raised it and made the generation batch runner use this pool's `CODEWIKI_AGENT_CONCURRENCY` bound. Bulk **Page refresh** (ADR-0039) now runs several grouped calls at once from this same pool. Its width (`CODEWIKI_REFRESH_CONCURRENCY`, default three) is clamped to at most one below the cap whenever the cap is at least two. A long refresh run therefore cannot take every slot of the FIFO queue from foreground generation and Scout-ahead. At a cap of one there is no room below it: the refresh lane then shares the single slot in FIFO turns, re-queuing behind every other waiter after each call.

> **Amended (2026-11-06).** Completed scout results persist in the scout cache, keyed by their slice evidence, and nowhere else. The separate provisional file (`.cache/scout-ahead.json`) was written on every speculation and never read, so it is gone: a cancelled lane's paid work is reused by the next scout of an unchanged slice through that cache. The foreground wait avoided is the hidden Planning time (`hiddenPlanningMs`), recorded once rather than under a second name. The lane folds its Handoffs into the frontier and its proposals into the backlog through the same locked read-modify-write the foreground batch uses, so neither lane's fold can overwrite the other's.

**Status:** Accepted

## Context

Durable proposal reuse removes repeated work after a proposal reaches review, but review and Page generation still leave the Agent idle. Starting the next full Planning run in parallel would be unsafe: foreground generation changes Coverage and the Routing map, while independent Planning and generation concurrency limits could oversubscribe the same Agent provider.

## Decision

When a Coverage batch is approved, Page generation starts immediately and Planning may scout the next bounded slice selection in the background. Both lanes acquire capacity from one per-project semaphore, configured by `CODEWIKI_AGENT_CONCURRENCY` and bounded to three calls by default. Queued speculative work has its own cancellation signal; canceling it does not cancel active foreground generation.

Scout output is provisional evidence, not a reviewable proposal. CodeWiki persists completed scout results so cancellation does not erase paid work, waits for the foreground batch, then rebuilds live Coverage and the Routing map. It retains only slices whose current local/source evidence hash matches, merges against current Page titles and active Planning decisions, and writes surviving proposals to the durable backlog. Missing, changed, overlapping, or failed results are discarded; speculative errors never change the foreground batch outcome.

Throughput telemetry records speculative Agent calls, cache hits, discarded work, hidden Planning time, and the equivalent foreground wait avoided. This makes the optimization measurable without pretending that background work is free.

## Consequences

- The next review can be warm without delaying the generation launch that triggered it.
- One explicit capacity bound covers Planning, generation, grouped generation, and scout-ahead calls.
- A Routing-map or Coverage change during generation prefers a false negative over a stale proposal.
- Cached scout results are recoverable evidence only; the evidence-validated backlog remains the source for review reuse.
