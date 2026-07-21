# Plan opens from the valid proposal queue

> **Extended by [ADR-0038](0038-bounded-continuation-preapproves-proposals-not-goals.md).** A future bounded continuation may execute several reviewed queue entries under one explicit authorization, but it may never authorize future scout output or a Coverage goal by itself.

**Status:** Accepted

## Context

The evidence-validated backlog can survive restarts and scout-ahead can warm it, but the established-wiki Plan entry still presented every action as a new Planning run. A fixed eight-Page merge budget also coupled review size to Agent work even when more valid proposals were already available.

## Decision

Opening Plan on an established wiki computes an Agent-free queue summary from live Coverage, the current Routing map, active Planning decisions, and the durable backlog. The entry surface reports ready proposals, stale or actively updating slices, represented Areas and target gaps, and remaining live gaps.

The user chooses a review preset of 8, 16, or 24. A preset caps only the ready entries copied into review; it never widens an individual scout prompt or skips evidence validation. Queue selection is deterministic and greedy: new Areas dominate repeated Areas, then marginal target-gap gain and cross-Area breadth break ties before stable proposal identity. The current additive duplicate and decision rules remain the eligibility gate.

Coverage and default entry use every currently eligible slice. Area entry filters the same queue to the selected Area and preserves its forced parent. A warm queue transitions directly to review without the foreground scout/merge pipeline. Slices without any ready proposal may refresh through the shared-capacity scout-ahead lane; a cold queue uses the existing bounded foreground pipeline. Approval revalidates selected entries again so a source or wiki change during review returns a conflict instead of generating stale Pages.

## Consequences

- Review size becomes a cheap queue operation rather than an Agent-budget decision.
- Warm entry is immediate and restart-safe; cold entry remains explicit about scouting.
- A larger preset can draw from the whole requested scope while retaining Area diversity.
- Queue inspection performs cache maintenance but no Agent invocation.
