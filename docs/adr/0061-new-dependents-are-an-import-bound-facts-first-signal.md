# ADR-0061: New dependents are an import-bound, facts-first signal

Status: Proposed (2026-09-23)

> **Depends on [ADR-0059](0059-wiki-updates-are-captured-on-the-code-trunk-and-integrated-by-review.md)** (Evidence placement, the Trunk basis) and **[ADR-0060](0060-evidence-commits-are-recorded-per-reference.md)** (Evidence commits, Commit carries, I5).
>
> **Amends** [ADR-0041](0041-lag-is-the-page-level-trust-signal.md) (facts on its surfaces; :43, :45, :54; Computation; the tool mapping), [ADR-0047](0047-page-writes-flow-through-one-publication-module.md) (three human-only rows), [ADR-0053](0053-import-graph-is-a-live-endpoint-read-surface.md) (a textual "mentions" filter), [ADR-0029](0029-live-file-tier-coverage.md) (Gap list rows) and CONTEXT.md, listed at the end. The facts land with P11; escalation waits for P14. ADR line numbers refer to main at cba7648.

Drift hashes only the declarations a Page cites (`classifyReference`, `classify.ts:81`), and Lag counts only commits that touched a cited file (`lag.ts:140-149`). New code that starts *using* cited code touches neither, so the Page stays Fresh at Lag 0 while its subject grows new consumers it never mentions. Coverage does not close the gap either: an undocumented dependent sits on the Gap list (`coverage.ts:195-205`) with no Page attributed and no recency (ADR-0041:54), and a dependent some other Page documents is not a gap at all.

Design research, using regex heuristics, measured the blind spot on this repository's own wiki:

- 110 of 175 content Pages had at least one strong dependent;
- 55 of the 97 dependent files were documented by some other Page, so no Coverage figure would ever show them;
- 159 of 477 strong pairs were invisible to Lag;
- `modal-shell-and-focus-management` read Lag 0 while `sidebar-shell.ts` and `project-switcher.tsx` had started using its `useDialogPanel`.

The user decided on 2026-09-23 that CodeWiki must address this downstream blind spot. A spawned Agent's decline never clears an item: only a structural resolution (named Citation resolution below) or a human acknowledgement does, and the direct change-author Agent may not acknowledge. The signal ships as facts first, and escalates only after calibration on a real team repository.

## Decision

**A New dependent is a fact about one Page and one file, measured from a recorded baseline, and it clears only through visible prose or a human.**

### Definition

A **New dependent** is keyed per (content Page P, file D). D is an item when all of these hold:

- D is an **Import graph** node that P's body does not cite;
- D imports a file F, where F is a file P cites or a **Withdrawn file** of P (the item is then flagged "withdrawn");
- the edge is confirmed in D's blob at the Trunk basis tip, so an edge that exists only in the working tree yields nothing;
- D arrived after P's effective baseline: it was added and is not a detected move, or it was newly wired (D's blob at the baseline does not import F);
- for a symbol via-Reference, D's added lines mention the symbol's name as a word. The payload says "mentions", never "calls". File and line References skip this filter.

Areas and Categories are excluded; an Area's jurisdiction is not a claim about its consumers. Every item says whether D is documented by other Pages or on the Gap list. Hubs are ranked by a rarity weight, Σ 1/ln(2 + citers), and flagged when every via file's in-degree is at or above the repository's 90th percentile, but never dropped. A New dependent is not a kinship detector and emits no Graph finding.

### Baselines and Withdrawn files

The **Dependents baseline** is `dependents_since` once set, else the Freshness anchor. P's effective baseline for D is the later of the baseline and P's acknowledgement of D. ADR-0060's I5 carries `dependents_since` on the first stamping write while it is absent, so no write that moves evidence forward also moves the baseline. Only `acknowledge-all-dependents` and `reset-dependents-baseline` advance it.

Two writes already withdraw References: a direct update replaces the Reference set with the body-derived one (`save-page.ts:537`), and regeneration derives References from the new body only (ADR-0057:16). Without a record, dropping a Reference would silently clear every item that ran through it. So from P8 Publication keeps `dependents_withdrawn: [path]` on content Pages, as a Commit carry:

- after a content write it is the parent's list, plus every file the parent referenced and the child does not, minus every file the child references;
- rows that only carry keep it; repair-anchor re-points a unit and withdraws nothing; link-rebind unions it;
- only the human acknowledgement rows prune it.

Dropping a Reference through `dropReferences` or the Broken auto-drop, or regenerating one away (P9), therefore clears nothing, and `dropReferences` can stay open to the direct Agent. Re-citing the file removes it from the list. Write results, PR bodies and the Integrity check's summary list withdrawn files, which needs only the frontmatter diff.

### Clearing

An item clears in exactly two ways.

- **Citation resolution**: P's body cites D, or P's body CrossLinks to a Page whose body cites D. Only body-derived Citations count, on both Pages; a Frontmatter-only Reference never resolves an item, because it is not prose a reader sees. The resolution is a visible change, reviewed in the wiki PR.
- **Dependent acknowledgement**, a human's attestation through one of three named rows:
  - `acknowledge-dependent` records `{path, acknowledged_at_sha}`, and prunes a Withdrawn file once no open item runs through it;
  - `acknowledge-all-dependents` names the full item set, withdrawn items included, folds `dependents_since` to the stamp and clears `dependents_withdrawn`;
  - `reset-dependents-baseline` applies only when the baseline cannot be placed, sets `dependents_since` to the stamp, and also clears the list.

**Publication mints the acknowledgement stamp**: the Trunk basis tip T. It refuses when the caller's listing tip differs from T or the basis has diverged, and re-derives the items at T for every row, so no caller can stamp a tip where no listing was measured (ADR-0047:33's reason, COD-137). `acknowledge-all-dependents` and `reset-dependents-baseline` also require C's HEAD to equal T and a clean tree (the wiki dir excluded), so the listing is complete, and so the acknowledger's own clone never reads its new baseline as past its checkout.

Nothing else clears an item: not an Evidence commit moving, not a withdrawn Reference, not Revalidation, which attests accuracy and never completeness. A spawned Agent's `decline` or `new-page` answer becomes a PR checklist line and leaves the item open. Unlike Revalidation (ADR-0039:9), **acknowledgement is human-only: the direct change-author Agent may not acknowledge**, and none of the three rows is on the Live endpoint. The Integrity check fails a bot commit that acknowledges.

### Placement makes items Unknown, never the verdict

A baseline or acknowledgement is placed like any commit value (ADR-0059). One not contained in HEAD makes P's New dependents Unknown, "measured past your checkout: pull `<trunk>`", counted as `pastCheckout`. One off-line, or absent and proven off-trunk, reads "reset required"; one absent from a wiki-repository clone reads "fetch, then reset". One older than the walk's cap reads "older than the commits read: reset". **None of these touches the verdict**, and Dependents baselines never feed Checkout behind, so Drift and every recommendation stay visible.

### Computation

- The trunk walk becomes `--raw --no-renames --diff-merges=first-parent`: status and blob oids per file, no blob content. It made 0 lazy fetches in 0.09 s on a blobless clone of this repository. Lag's file sets are unchanged, since both sides of a rename are listed as today.
- Exact renames pair by oid. For candidates that survive every other filter, one targeted `diff -M` over that commit's deleted paths detects inexact moves; this repository's two trunk renames were both inexact.
- Candidates come from the shared snapshot's importer index, memoized per snapshot.
- Blobs come through `readBlobs`: oids resolved from trees, then, in a partial clone, one explicit batched fetch of the blobs of placed commits, then one `cat-file --batch`. That batch is the only fetch CodeWiki ever makes (ADR-0059).
- The walk is bounded by the oldest placeable Evidence commit or baseline, capped at the trunk walk's retry ceiling; beyond it the items are Unknown as above. History reads get their own timeout and a "git timed out" reason.
- A process LRU caches only blob and edge facts, never items. Acknowledgements, CrossLinks and new Citations change the items while the code stays still, so caching items would break ADR-0041:45.
- Items are projected per request and never persisted. What is persisted is the human attestations (acknowledgements and baseline advances) and the `dependents_withdrawn` carry.

### Facts only, until calibrated

Until P14 New dependents feed no verdict input. The per-Page payload `newDependents {kind, basis, items (at most 10), total, hubOnly, truncated, pastCheckout, withdrawn}` reaches the reader banner, including on Fresh Pages, and every Agent-facing `get_page`, where it names no tool. The drift dashboard gains a column that streams after first paint, the Wiki freshness summary gains a line, Gap list rows gain `dependentOf` and `addedAt` with a recency sort (closing ADR-0041:54), and PR bodies gain a section. Every surface carries the basis label "measured at `<ref>@<tip>`; edges confirmed in tip blobs; candidates from this checkout's graph", and every surface names the blind spots: HTTP and fetch calls, events and queues (Handoffs), string registration, dependency-injection and config wiring, unsupported languages, and copied logic.

**Escalation waits for calibration** on a real team repository (P14). Then one threshold `t` in `policy.json` feeds a total Fresh-row function: at least `t` counted items gives a note that recommends refresh; otherwise high Lag gives a note that recommends regenerate; otherwise Up to date. In every other branch items stay facts. Unknown New dependents never count, and no escalator decides alone. Wider kinds (P15: existing importers that newly mention a cited symbol, new exports, barrel pass-through, delegates) ship as facts and are never counted until a bench run.

## We accept these costs

- **Items wait for a human.** Declines, new-page answers, withdrawals and regenerations all leave items open, so a busy wiki accumulates them until someone cites or acknowledges.
- **Acknowledging everything needs a clean checkout at the tip.** `acknowledge-all-dependents` and `reset-dependents-baseline` require C's HEAD at the Trunk basis tip with a clean tree.
- **The filter is textual.** "Mentions" is a word match over added lines, not a call graph, and the named blind spots stay blind.
- **Frontmatter carries two more lists** on Pages that withdraw References or acknowledge items.
- **It costs git and graph work.** A cold graph build and blob reads per request; the dashboard column streams so first paint is not delayed, and P11 reports the cost cold and warm.

## Considered and rejected

- **Measuring from the moving Freshness anchor.** Every refresh, regeneration or Revalidation would silently clear items.
- **Letting a spawned Agent's decline clear an item, or letting the direct change-author Agent acknowledge.** Both contradict the user's decision: a reason an Agent writes is a checklist line, and only a human attests that listed code needs nothing.
- **Deriving items from the file set cited at the baseline**, instead of keeping Withdrawn files. In a wiki repository that means reading W's history as of a C commit's date.
- **A call graph, a "neighbourhood" or a completeness score.** The Import graph is file-level by decision (ADR-0024); a textual mention over confirmed import edges is the claim CodeWiki can make honestly.
- **Dropping hubs over a cap.** It would drop most of the signal; hubs are ranked and flagged instead.
- **A verdict input before calibration.** Thresholds guessed on one repository would recommend refreshes nobody trusts.
- **Letting a baseline feed Checkout behind.** A New-dependents fact would then hide Drift and `investigate` before calibration.
- **A stored cursor or "last sweep".** Items are projected per request; only attestations and carries persist.

## Open questions

- **Acknowledgement friction.** Accept that `acknowledge-all-dependents` and `reset-dependents-baseline` need C checked out at the Trunk basis tip with a clean tree, or build a tip-tree import graph so a listing is complete from any checkout (dropped from an earlier design draft)?
- **Calibration** (deferred to P14 by the user): which real team repository, over what window, and what flag rate is acceptable before New dependents may escalate.

## What this amends

- **ADR-0041**: facts on its surfaces and a second escalator only at P14; :43 the walk bound and cap; :45 the LRU caches facts, never items; Computation lists the persisted kinds; :54 closed by `addedAt`; the tool mapping says acknowledgement is not on the Live endpoint.
- **ADR-0047**: the rows `acknowledge-dependent`, `acknowledge-all-dependents` and `reset-dependents-baseline`, human-only, with a Publication-minted stamp (:33); prepare maintains `dependents_withdrawn`.
- **ADR-0053** (import graph): a textual "mentions" filter over file-level edges confirmed in tip blobs, never a call-graph read.
- **ADR-0029**: Gap rows gain `dependentOf` and `addedAt`; tiers and the metric are unchanged.
- **CONTEXT.md**: Fresh (:221) shows New-dependent facts; Gap list (:289); new terms New dependent, Withdrawn file, Dependents baseline, Citation resolution, Dependent acknowledgement.
