# ADR-0062: Page refresh may add evidence for New dependents

Status: Accepted (2026-10-05; proposed 2026-09-23)

> **Amended by [ADR-0065](0065-a-single-writer-wiki-needs-no-review-gate.md) (2026-10-05): human opt-in only.** The CI dispatch lane and unattended offering after P14 are deferred with [ADR-0063](0063-unattended-wiki-sweeps-for-a-wiki-repository.md); the human opt-in surfaces are unchanged.

> **Depends on [ADR-0060](0060-evidence-commits-are-recorded-per-reference.md)** (located claims, the refresh row) and **[ADR-0061](0061-new-dependents-are-an-import-bound-facts-first-signal.md)** (items, Citation resolution, acknowledgement).
>
> **Amends** [ADR-0039](0039-incremental-page-refresh-and-explicit-revalidation.md) (:7, :17), [ADR-0047](0047-page-writes-flow-through-one-publication-module.md) (the refresh row), [ADR-0043](0043-task-scoped-repository-access-for-agent-invocations.md), [ADR-0056](0056-generation-evidence-reuse-and-timing.md), [ADR-0031](0031-coverage-planning-workflow-slices.md) and [ADR-0034](0034-lifecycle-aware-outline-planning.md), and CONTEXT.md's Page refresh, Fresh and Stale entries. The amendments land with P12; unattended offering waits for P14. ADR line numbers refer to main at cba7648.

A New dependent (ADR-0061) is usually fixed by a paragraph and a Citation; on 2026-09-23 the user asked for an update that can add Citations. Page refresh cannot:

- its Citation and CrossLink contract must stay byte-identical, or the patch is refused (`page-refresh.ts:362-377`; the prompt says so at `refresh-prompt.ts:46`);
- it sees only the current text of the stale References;
- it runs with full repository access and skips the structure gate.

ADR-0039:17 froze the Reference set because frontmatter References and body Citations disagreed across the corpus, so a new Citation needs regeneration, which discards prose that was still right.

## Decision

**Page refresh may add evidence, never remove it.** The refresh row's Reference set becomes *additive*.

### The monotone-additive rule

A refresh result is accepted only when:

- the old body Citation and CrossLink multisets are subsets of the new ones;
- the old frontmatter unit set is a subset of the new one by unit identity (`referenceUnitKey`), Frontmatter-only References included;
- an old unit's entry changes only by strict recapture of a located stale unit (hashes and `at`), ADR-0060's clean-aware materialization of `at` when the Page-level `verified_*` is cleared, and I7's `verified_by` deletions; its location fields (`kind`, `path`, `symbol`, `lines`) are byte-preserved, as are a Frontmatter-only Reference's hashes, since refresh never locates it;
- every new unit is derived from new text, resolves strictly, and lies in scope: the Page's cited files plus those supplied for its items.

**The rule holds on a corpus that was never normalized.** Each set is compared only with its own former self, never with the other, so it needs none of the agreement ADR-0039:17 waited for, yet nothing a Page cited can disappear through refresh and nothing new can be cited without a visible Citation. P9's one-time regeneration (ADR-0060) still makes stale units locatable, but the rule's soundness does not depend on it.

### Additions and the items manifest

A refresh carries at most 3 additions per Page, each exactly one new `##` section of at most 4,000 characters, inserted after an exact existing heading or at the end, and citing at least one unit in its item's file. It may also add CrossLinks. The structure gate runs, and body growth is capped.

Every offered item gets an answer, with a reason, in the **items manifest**. `section` (an addition with a new Citation to D) and `crosslink` (a CrossLink to a Page whose body cites D) resolve it by ADR-0061's Citation resolution once published and reviewed. `decline` and `new-page` leave it open, listed in the result's `acknowledgementRequired[]` and the PR checklist, until a human acknowledges it or a later Citation resolution clears it; `new-page` writes nothing to the Proposal queue.

### What refresh is offered and given

- **Items**: at most 5 per Page, by rarity weight, hub-only items last. A D on the Gap list goes only to its owner Page (the highest-weight Page it depends on; ties go to Flow, then Module, then other types, then slug); a documented D goes to every Page it depends on.
- **Evidence**: the item files through `buildGenerationEvidence` within ADR-0056's bounds (12 files, 24,000 characters, whole files up to 8,000 and a 10,000-character share per file; ADR-0056:9, `generation-evidence.ts:8-13`), plus before-and-after text, read through `readBlobs`, for stale References whose Evidence commit is on the trunk. The source snapshot covers the supplied files and is re-checked at publication.
- **Access**: `repositoryAccess` is `scoped` to cited plus supplied files, hard-enforced for API Agents and advisory for CLI Agents (ADR-0043).
- **Lanes**: Pages with only stale units keep grouped calls of at most 3; a Page with offered items gets its own call.

### Publication and partial acceptance

The refresh row (ADR-0060) also captures the new units strictly, with `at` = the Run anchor. When additions still fail after the localized retry but the corrective edits are valid, those publish alone with `updated {additions: "rejected", errors}` and the items stay open: an explicit, reported partial acceptance, and the one exception to ADR-0039:7's all-or-nothing rule.

### Offering needs a human until calibration

Until P14, items are offered only on a human's opt-in: "Extend with refresh" on the banner, "include New dependents" on the drift dashboard, or `codewiki sweep --pages … --include-new-dependents`, run interactively or from a CI dispatch naming the Pages. That dispatch is an Unattended run in the lane [ADR-0059](0059-wiki-updates-are-captured-on-the-code-trunk-and-integrated-by-review.md) grants, where a named Page whose verdict recommends nothing takes additions only. Scheduled sweeps offer none, and the verdict is unchanged. From P14 the calibrated verdict recommends refresh for such Pages, unattended offering follows it, and the dispatch lane retires ([ADR-0063](0063-unattended-wiki-sweeps-for-a-wiki-repository.md)).

`pnpm bench` runs on New-dependent cases before any quality or latency claim, by ADR-0056's method.

## We accept these costs

- **Pages grow.** Within the caps, a Page that keeps gaining dependents keeps gaining sections; Consolidation and regeneration remain the tools for one that outgrows its shape.
- **More Agent calls.** Single-Page calls cost more than grouped refreshes and count toward a sweep's caps.
- **A decline costs a human click**, by the user's decision.
- **Scoping is advisory for CLI Agents**, as everywhere under ADR-0043.
- **An accepted section can cite D thinly.** Validation proves only that the Citation resolves in scope; the prose is the wiki PR reviewer's call.

## Considered and rejected

- **Leaving additions to regeneration.** It rewrites the whole Page for one paragraph, the churn ADR-0039 exists to avoid.
- **Letting refresh remove or replace Citations.** Removal needs the full evidence contract re-derived and reviewed, which explicit full repair does.
- **Requiring normalization before lifting ADR-0039:17's freeze.** The additive rule does not need it, and Consolidation merges can create Frontmatter-only References again, as every repair did before P8 (ADR-0060).
- **Offering every item.** Prompt size and review load grow with the item count; five by weight keeps a call bounded.
- **Recording `new-page` answers in the Proposal queue.** The queue is machine-local, so a CI run would lose the answer; the open item and its checklist line carry it.
- **Letting a CrossLink resolve through the target's Frontmatter-only Reference.** The reader following the link would find no prose about D.
- **Unattended offering before calibration.** Sweeps would spend Agent calls on items no verdict yet recommends.

## What this amends

- **ADR-0039**: :17 gives way to the monotone-additive rule and its justification; :7 allows explicit partial acceptance.
- **ADR-0047**: the refresh row's `referenceSet` is additive.
- **ADR-0043**: refresh runs `scoped` to cited plus supplied files.
- **ADR-0056**: refresh consumes the generation-evidence builder.
- **ADR-0031 / ADR-0034**: a D on the Gap list may be documented by its owner Page's refresh, reviewed in the wiki PR, beside the Planning path.
- **CONTEXT.md**: Page refresh (may add sections and Citations for offered items), Fresh and Stale (refresh is an action for New dependents from P12, and recommended only from P14).
