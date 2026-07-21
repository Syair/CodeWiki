# Planning proposals form a durable evidence-validated backlog, not serialized UI state

> **Relates to [ADR-0011](0011-outline-pass-pipeline-and-review-surface.md), [ADR-0029](0029-live-file-tier-coverage.md), [ADR-0031](0031-coverage-planning-workflow-slices.md), and [ADR-0034](0034-lifecycle-aware-outline-planning.md).**

## Context

Workflow-slice Planning made the expensive unit smaller, but the application still discarded successful scout/merge proposals on process restart. Re-running unchanged slices wastes Agent calls and prevents Planning from scouting ahead of review. Persisting the whole `OutlineState` would preserve contradictory phases, stale selections, and stdout while competing with live Coverage and the Routing map.

## Decision

Successful evidence-bearing proposals enter a versioned machine-local backlog at `.codewiki/.cache/planning-backlog.json`. The backlog is runtime cache, never committed wiki truth. Interactive phase, selection, logs, and abort state remain process-local.

Each entry has a stable content/evidence identity; one status from `ready`, `approved`, `generating`, `covered`, `stale`, `deferred`, or `not-useful`; target and one-hop context source hashes; source-slice scout hashes; relevant Area and nearby-Page signatures; candidate references; decision evidence; and any forced parent. Atomic serialized writes prevent concurrent generation status changes from losing sibling entries. A schema mismatch, malformed file, or malformed entry is ignored and rebuilt.

Freshness is selective. Source changes affect only entries whose target/context file fingerprint changed. Nearby Page or Area changes affect only entries whose local slice signature or forced jurisdiction changed. Page changes are candidates only on plausible title, reference, nearby-Page, or parent-Area overlap. Decision outcomes map to backlog states without a second decision system.

The backlog never declares Coverage or identity truth. Before an entry reaches review, CodeWiki compares it with current source hashes, selected slices, durable decisions, the complete Routing map, and the live Gap list. Approval repeats the current Routing-map and Coverage-graph check immediately before generation. Covered, duplicate, stale, deferred, and not-useful entries cannot silently enter the generation queue.

## Consequences

- A process restart can restore unchanged proposals without new Agent calls.
- Unrelated source, Page, and Area changes preserve useful work.
- The state machine stays ephemeral and simple; only evidence-bearing proposal records are durable.
- Backlog corruption loses cached work, never surfaces untrusted work.
- Live Coverage and the complete Routing map remain authoritative, so this does not introduce stored Coverage or duplicate-page truth.
