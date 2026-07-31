# Exact Planning evidence pre-merges in code; the Agent only sees ambiguity

> **Amends [ADR-0031](0031-coverage-planning-workflow-slices.md)** (COD-108). Merge stays the one synthesis pass between scouts and review, but its exact half moves across the determinism boundary into code. Builds on [ADR-0043](0043-task-scoped-repository-access-for-agent-invocations.md) (merge already ran with repository access `none`) and [ADR-0044](0044-bounded-graph-first-micro-slices.md) (bounded scout scopes mean bounded merge evidence).

ADR-0031's merge sent *all* scout candidates and Handoffs to an Agent. Much of what that Agent did was rediscovering facts that are exact: two candidates with the same type and normalized title are the same page; an emit and a consume on the identical key join; a candidate whose title duplicates an existing Page is dropped; the budget caps the output. Paying a semantic model to re-derive exact facts costs tokens on every batch and hands the least-deterministic component work the most-deterministic layer already knows how to do.

**So merge is now two layers with a hard seam.** `merge-plan.ts` — pure, Agent-free, on the deterministic side of ADR-0031's boundary — validates identity fields (duplicate candidate/slice ids and empty Handoff keys fail loudly, never silently), removes exact overlap with existing Pages, groups exact duplicates by typed normalized identity (page `type` + case/whitespace-normalized title — never fuzzy), joins exact Handoff keys, and partitions everything left into **independent ambiguity components**:

- an *alias* component: same-type candidates with different titles but overlapping evidence (a shared seed gap or reference path), or a normalized-title collision across types — merge vs keep-separate is a judgment call;
- a *handoff* component: an exactly-joined emit/consume key — the join is mechanical, but whether it becomes a cross-Area Flow page, and what that page says, is semantic. The joined slices' candidates ride along as citable context.

If no components remain, `mergeScoutProposals` completes with **zero Agent calls**. Otherwise exactly one bounded semantic pass runs — repository access `none`, no tools — and receives *only* the components plus bounded resolved-title, existing-title, decision, and Planning-Brief context. The pass admits at most 16 independent components and 40,000 serialized component characters. Deferred alias components conservatively keep their exact-identity candidates separate; deferred Handoff components remain on the persistent frontier for a later bounded batch. Exactly-resolved candidates are never re-sent, so one ambiguous title cannot widen the prompt back to the whole batch.

## Semantic output is evidence-backed or rejected

The semantic pass may *select or combine* supplied evidence; it cannot *extend* it. Every page names a 1-based `component_index`, and its output is validated against that component rather than against a batch-global allow-list: `source_candidate_ids` must come from that component's candidates, `source_handoff_keys` from that component's exact join, and every `candidate_reference` must canonically equal a reference that component supplied. Handoff provenance is stored internally as `(kind, key)`, even though the prompt shows the human-readable key, so same-key HTTP, event, queue, and contract crossings remain distinct through evidence aggregation. A violation feeds back as a validation retry and ultimately fails the merge — an invented file reference or cross-component synthesis never reaches review.

Final assembly is deterministic in code on both paths: dedup by typed normalized identity, order by distinct gaps addressed then title, cap to the page budget, aggregate proposal evidence, then apply Planning decisions — the same existing-Page overlap test (`findDuplicate`) and locked/manual-Page behavior as before, applied in the same additive-only spirit.

## We accept these costs

- Exact-duplicate identity is strict (type + normalized title). Near-miss duplicates that once merged silently inside one big Agent pass now surface as alias components and cost one bounded call. That call is the point: the judgment is real, so it is paid for visibly.
- The mechanical path picks the representative candidate's prose (`purpose`/`topic`) rather than synthesizing blended prose. For exact duplicates the drafts are interchangeable by definition; review can still edit.
- Two code paths produce pages. The shared `finalizeMerge` keeps ordering, dedup, caps, and attribution identical for both, and the fake-Agent contract tests pin zero-call and one-call behavior.

## Considered and rejected

- **Make all merge decisions mechanical.** Alias resolution and Flow synthesis from a Handoff are genuinely semantic; forcing them into string heuristics would either over-merge distinct pages or duplicate real ones. Explicit non-goal.
- **Send resolved pages along as prompt context "for quality".** It re-widens the prompt the issue exists to shrink; resolved titles alone are sufficient to prevent duplication.
- **Fuzzy title similarity for exact grouping.** Fuzziness belongs to the *ambiguity* detector (shared evidence), not the *identity* rule; a fuzzy identity would silently merge pages nobody judged to be the same.
