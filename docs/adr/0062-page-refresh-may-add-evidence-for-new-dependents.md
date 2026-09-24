# ADR-0062: Page refresh may add evidence for New dependents

Status: Proposed (2026-09-23)

> **Depends on [ADR-0060](0060-evidence-commits-are-recorded-per-reference.md)** (located claims, the refresh row) and **[ADR-0061](0061-new-dependents-are-an-import-bound-facts-first-signal.md)** (items, Citation resolution, acknowledgement).
>
> **Amends** [ADR-0039](0039-incremental-page-refresh-and-explicit-revalidation.md) (:7, :17), [ADR-0047](0047-page-writes-flow-through-one-publication-module.md) (the refresh row), [ADR-0043](0043-task-scoped-repository-access-for-agent-invocations.md), [ADR-0056](0056-generation-evidence-reuse-and-timing.md), [ADR-0031](0031-coverage-planning-workflow-slices.md) and [ADR-0034](0034-lifecycle-aware-outline-planning.md), and CONTEXT.md's Page refresh, Fresh and Stale entries. The amendments land with P12; unattended offering waits for P14. ADR line numbers refer to main at cba7648.

ADR-0061 lists the New dependents a Page does not mention. The natural fix is usually a paragraph and a Citation, and the user asked on 2026-09-23 for an update that can add Citations. Page refresh cannot write one today:

- its Citation and CrossLink contract must stay byte-identical, or the patch is refused (`page-refresh.ts:362-377`; the prompt says so at `refresh-prompt.ts:46`);
- it sees only the current text of the stale References;
- it runs with full repository access and skips the structure gate.

ADR-0039:17 froze the Reference set deliberately, because frontmatter References and body Citations did not agree across the corpus. The only path to a new Citation is regeneration, which rewrites the whole Page and discards prose that was still right.

## Decision

**Page refresh may add evidence, never remove it.** The refresh row's Reference set becomes *additive*.

### The monotone-additive rule

A refresh result is accepted only when:

- the old body Citation and CrossLink multisets are subsets of the new ones;
- the old frontmatter unit set is a subset of the new one, compared by unit identity (`referenceUnitKey`), Frontmatter-only References included;
- an old unit's entry changes only in three ways: strict recapture of a located stale unit (its hashes and `at`), ADR-0060's clean-aware materialization of `at` when the Page-level `verified_*` is cleared, and I7's deletions of `verified_by`. Its location fields (`kind`, `path`, `symbol`, `lines`) are byte-preserved, and so are a Frontmatter-only Reference's hashes, since refresh never locates it;
- every new unit is derived from new text, resolves strictly, and lies inside the supplied scope: the Page's cited files plus the files supplied for its items.

**The rule holds on a corpus that was never normalized.** It never pairs a frontmatter unit with a body Citation, so it does not need them to agree, which was ADR-0039:17's precondition. Each set is compared only with its own former self. A Frontmatter-only Reference keeps its location and hashes, an addition can only add, so nothing a Page cited can disappear through refresh and nothing can be cited without a visible Citation. The one-time regeneration of Pages with Frontmatter-only References (P9) is still worth doing, but for addressability, so refresh can locate stale units. The rule's soundness does not depend on it.

### Additions and the items manifest

A refresh may carry at most 3 additions per Page. Each is at most 4,000 characters and exactly one new `##` section, inserted after an exact existing heading or at the end, and it cites at least one unit in its item's file. It may also add CrossLinks. The structure gate runs, and body growth is capped.

Every offered item gets an answer in the **items manifest**, with a reason:

- `section`: an addition with a new Citation to D;
- `crosslink`: a CrossLink to a Page whose body cites D;
- `decline`;
- `new-page`.

A `section` or `crosslink` answer resolves the item by ADR-0061's Citation resolution once it is published and reviewed. A `decline` or `new-page` answer leaves the item open. It goes to the result's `acknowledgementRequired[]` and to the PR checklist, and only a human acknowledgement or a later Citation resolution clears it. A `new-page` answer writes nothing to the Proposal queue.

### What refresh is offered and given

- **Items**: at most 5 per Page, by rarity weight, hub-only items last. A D on the Gap list is offered only to its owner Page: the highest-weight dependent Page, ties broken Flow, then Module, then other types, then slug. A documented D is offered to every Page it depends on. This amends ADR-0031 and ADR-0034: a file on the Gap list may be documented by its owner Page's refresh, reviewed in the wiki PR, beside the Planning path.
- **Evidence**: the item files through `buildGenerationEvidence`, within ADR-0056's bounds (at most 12 files and 24,000 characters; whole files up to 8,000 characters, and a 10,000-character share per file; ADR-0056:9, `generation-evidence.ts:8-13`), plus before-and-after text for stale References whose Evidence commit is on the trunk, read through `readBlobs`. The source snapshot covers the supplied files and is re-checked at publication.
- **Access**: `repositoryAccess` is `scoped` to cited plus supplied files, hard-enforced for API Agents and advisory for CLI Agents (ADR-0043).
- **Lanes**: Pages with only stale units keep grouped calls of at most 3. A Page with offered items gets a single-Page call.

### Publication and partial acceptance

The refresh row captures strictly over located stale units plus the new units, with `at` = the Run anchor. Beyond that it changes only what ADR-0060's clean-aware materialization and I7's `verified_by` deletions change. When additions still fail after the localized retry but the corrective edits are valid, the corrective edits publish with `updated {additions: "rejected", errors}` and the items stay open. That is an explicit, reported partial acceptance, never a silent one, and it amends ADR-0039:7's all-or-nothing rule for this one case.

### Offering needs a human until calibration

Until P14, items are offered only when a human opts in: "Extend with refresh" on the banner, "include New dependents" on the drift dashboard, or `codewiki sweep --pages … --include-new-dependents` run interactively or from a CI dispatch that names the Pages. That dispatch is an Unattended run, and [ADR-0059](0059-wiki-updates-are-captured-on-the-code-trunk-and-integrated-by-review.md) lists this lane among its permissions: named Pages only, and additions only on a named Page whose verdict recommends nothing. Scheduled sweeps offer no items, and the verdict does not change. From P14 the calibrated verdict recommends refresh for such Pages, unattended offering follows it, and the dispatch lane retires ([ADR-0063](0063-unattended-wiki-sweeps-for-a-wiki-repository.md)).

`pnpm bench` runs on New-dependent cases before any quality or latency claim, by ADR-0056's method.

## We accept these costs

- **Pages grow.** Additions are capped per call and in total body growth, but a Page that keeps gaining dependents keeps gaining sections; Consolidation and regeneration remain the tools for a Page that has outgrown its shape.
- **More Agent calls.** Single-Page lanes for Pages with items cost more calls than grouped refreshes, and they count toward a sweep's caps.
- **A decline costs a human click.** That is the user's decision, not an accident.
- **Scoping is advisory for CLI Agents**, as everywhere under ADR-0043.
- **An accepted section can cite D thinly.** Validation proves the Citation resolves and lies in scope; whether the prose is good is the wiki PR reviewer's call.

## Considered and rejected

- **Leaving additions to regeneration.** It rewrites the whole Page for one paragraph and discards prose that is still right, which is what ADR-0039 exists to avoid.
- **Letting refresh remove or replace Citations.** Removal needs the full evidence contract re-derived and reviewed, which explicit full repair already does.
- **Requiring normalization before lifting ADR-0039:17's freeze.** The additive rule does not need it, and a Consolidation merge can always create new Frontmatter-only References afterwards, as every repair did before P8 (ADR-0060).
- **Offering every item.** Prompt size and review load grow with the item count; five by weight keeps a call bounded.
- **Recording `new-page` answers in the Proposal queue.** The queue is machine-local, so a CI run would lose the answer; the open item and the checklist line carry it instead.
- **Letting a CrossLink resolve through the target's Frontmatter-only Reference.** The reader following the link would find no prose about D.
- **Unattended offering before calibration.** Sweeps would spend Agent calls on items no verdict yet recommends.

## What this amends

- **ADR-0039**: :17 is replaced by this ADR's monotone-additive rule and its non-normalized justification; :7 allows explicit partial acceptance.
- **ADR-0047**: the refresh row's `referenceSet` is additive.
- **ADR-0043**: refresh runs `scoped` to cited plus supplied files.
- **ADR-0056**: refresh consumes the generation-evidence builder.
- **ADR-0031 / ADR-0034**: a D on the Gap list may be documented by its owner Page's refresh.
- **CONTEXT.md**: Page refresh (it may add sections and Citations for offered items), Fresh and Stale (refresh is offered for New dependents as an action from P12, and recommended only from P14).
