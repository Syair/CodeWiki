# ADR-0061: New dependents are an import-bound, facts-first signal

Status: Accepted (2026-10-05; proposed 2026-09-23)

> **Amended by [ADR-0065](0065-a-single-writer-wiki-needs-no-review-gate.md) (2026-10-05): no Integrity check.** Human-only acknowledgement and the `dependents_withdrawn` recomputation are enforced only where writes happen; the passages that name the Integrity check describe a deployment with a second writer.

> **Depends on [ADR-0059](0059-wiki-updates-are-captured-on-the-code-trunk-and-integrated-by-review.md)** (Evidence placement, the Trunk basis) and **[ADR-0060](0060-evidence-commits-are-recorded-per-reference.md)** (Evidence commits, Commit carries, I5).
>
> **Amends** [ADR-0041](0041-lag-is-the-page-level-trust-signal.md) (facts on its surfaces; :43, :45, :54; Computation; the tool mapping), [ADR-0047](0047-page-writes-flow-through-one-publication-module.md) (three human-only rows), [ADR-0053](0053-import-graph-is-a-live-endpoint-read-surface.md) (a textual "mentions" filter), [ADR-0029](0029-live-file-tier-coverage.md) (Gap list rows) and CONTEXT.md, listed at the end. The facts land with P11; escalation waits for P14. ADR line numbers refer to main at cba7648.

Drift hashes only the declarations a Page cites (`classifyReference`, `classify.ts:81`), and Lag counts only commits that touched a cited file (`lag.ts:140-149`). New code that starts *using* cited code touches neither, so the Page stays Fresh at Lag 0 while its subject gains consumers it never mentions. Coverage misses them too: an undocumented dependent sits on the Gap list (`coverage.ts:195-205`) with no Page attributed and no recency (ADR-0041:54), and one that another Page documents is no gap at all.

Regex-heuristic research on this repository's wiki found strong dependents on 110 of 175 content Pages; 55 of the 97 dependent files were documented by another Page, beyond any Coverage figure, and 159 of 477 strong pairs escaped Lag. `modal-shell-and-focus-management` read Lag 0 while `sidebar-shell.ts` and `project-switcher.tsx` had started using its `useDialogPanel`.

On 2026-09-23 the user decided that CodeWiki must address this blind spot.

## Decision

**A New dependent is a fact about one Page and one file, measured from a recorded baseline, and it clears only through visible prose or a human.**

### Definition

A **New dependent** is keyed per (content Page P, file D). D is an item when:

- D is an **Import graph** node that P's body does not cite;
- D imports a file F that P cites, or a **Withdrawn file** of P (the item is then flagged "withdrawn");
- the edge is confirmed in D's blob at the Trunk basis tip, never only in the working tree;
- D arrived after P's effective baseline: added and not a detected move, or newly wired (D's blob at the baseline does not import F);
- for a symbol via-Reference, D's added lines mention the symbol's name as a word. The payload says "mentions", never "calls"; file and line References skip this filter.

Areas and Categories are excluded: an Area's jurisdiction is no claim about its consumers. Each item says whether other Pages document D or it is on the Gap list. Hubs are ranked by a rarity weight, Σ 1/ln(2 + citers), and flagged, never dropped, when every via file's in-degree is at or above the repository's 90th percentile. A New dependent is not a kinship detector and emits no Graph finding.

### Baselines and Withdrawn files

The **Dependents baseline** is `dependents_since` once set, else the Freshness anchor; P's effective baseline for D is the later of it and P's acknowledgement of D. ADR-0060's I5 carries `dependents_since` on the first stamping write, so no write that moves evidence forward moves the baseline. Only `acknowledge-all-dependents` and `reset-dependents-baseline` advance it.

A direct update derives its References from the body (`save-page.ts:537`) and regeneration from the new body only (ADR-0057:16), so without a record, dropping a Reference would silently clear every item through it. From P8 Publication keeps `dependents_withdrawn: [path]` on content Pages as a Commit carry:

- a content write sets it to the parent's list, plus every file the parent referenced and the child does not, minus every file the child references (re-citing a file removes it);
- rows that only carry keep it; repair-anchor re-points a unit and withdraws nothing; link-rebind unions it;
- only the human acknowledgement rows prune it.

So no drop, whether by `dropReferences`, the Broken auto-drop or regeneration (P9), clears an item, and `dropReferences` stays open to the direct Agent. Write results and PR bodies list withdrawn files, and the Integrity check recomputes the list from the frontmatter diff alone, so it enforces it even without C's token, and fails a PR that changes it any other way (ADR-0064).

### Clearing

An item clears in exactly two ways.

- **Citation resolution**: P's body cites D, or CrossLinks to a Page whose body cites D. Only body-derived Citations count, on both Pages: a Frontmatter-only Reference is no prose a reader sees. The resolution is visible and reviewed in the wiki PR.
- **Dependent acknowledgement**, a human's attestation through one of three named rows:
  - `acknowledge-dependent` records `{path, acknowledged_at_sha}` in `dependents_acknowledged`, and prunes a Withdrawn file once no open item runs through it;
  - `acknowledge-all-dependents` names the full item set, withdrawn items included, folds `dependents_since` to the stamp and clears `dependents_withdrawn`;
  - `reset-dependents-baseline` applies only when the baseline cannot be placed; it sets `dependents_since` to the stamp and clears the list.

**Publication mints the acknowledgement stamp**, the Trunk basis tip T. It refuses when the caller's listing tip differs from T or the basis has diverged, and re-derives the items at T for every row, so no caller stamps a tip no listing measured (ADR-0047:33's reason, COD-137). Every row requires C's HEAD at T, so the acknowledger's clone never reads the value as past its checkout and an in-repo stamp commit descends from T: a reviewer holding the Page file holds T, as ADR-0059's in-repo proof of absence needs. The whole-set rows, `acknowledge-all-dependents` and `reset-dependents-baseline`, also require a clean tree (wiki dir excluded) so the listing is complete; a per-item acknowledgement re-derives only its own item and refuses when a dirty tree hides it.

Nothing else clears an item: not a moved Evidence commit, a withdrawn Reference, or Revalidation, which attests accuracy, never completeness. By the user's decision, a spawned Agent's `decline` or `new-page` answer ([ADR-0062](0062-page-refresh-may-add-evidence-for-new-dependents.md)) only becomes a PR checklist line and leaves the item open, and, unlike Revalidation (ADR-0039:9), **acknowledgement is human-only**: the direct change-author Agent may not acknowledge, none of the three rows is on the Live endpoint, and the Integrity check fails a bot commit that acknowledges.

### Placement makes items Unknown, never the verdict

Baselines and acknowledgements are placed like any commit value (ADR-0059) but differ in reach.

- **An acknowledgement affects only its own item.** One HEAD does not contain, newer or absent, lists that item as `pastCheckout` with its placement reason ("measured past your checkout: pull `<trunk>`", or "fetch the code repository first"); every other item is still listed. One off-line, or absent and proven off-trunk, was never made at a trunk tip, so it stops counting: its item reopens, "acknowledged off `<trunk>`: acknowledge again", which keeps the item open until a human confirms it (the user's decision).
- **A baseline affects the whole set.** One not contained in HEAD makes P's New dependents Unknown, "measured past your checkout: pull `<trunk>`", and the Wiki freshness summary counts such Pages apart. One off-line, or absent and proven off-trunk, reads "reset required"; one absent from a wiki-repository clone, "fetch, then reset". One on the trunk line is measured however old, because the walk reads down to it (ADR-0060), so it never needs `reset-dependents-baseline`.

**None of these touches the verdict**: baselines and acknowledgements never feed Checkout behind, the Checkout remedy or I6 for an evidence stamp (ADR-0059), so Drift, every recommendation and every evidence write stay available.

### Computation

- The trunk walk becomes `--raw --no-renames --diff-merges=first-parent`: status and blob oids per file, no content (0 lazy fetches in 0.09 s on a blobless clone of this repository). Lag's file sets are unchanged: both sides of a rename are listed as today.
- Exact renames pair by oid. For candidates surviving every other filter, one targeted `diff -M` over that commit's deleted paths detects inexact moves; both of this repository's trunk renames were inexact.
- Candidates come from the shared snapshot's importer index, memoized per snapshot.
- Blobs come through `readBlobs`: oids resolved from trees, then one `cat-file --batch`. Historical blobs a partial clone lacks are fetched only on explicit request, the CLI's `--fetch-blobs` (which the blobless CI templates pass) or the app's "fetch missing blobs" action, as one batch of placed commits' blobs under `GIT_TERMINAL_PROMPT=0` and the history timeout, with an Unknown reason when it fails or the clone is offline. It is CodeWiki's only fetch (ADR-0059); without it, a Page whose items need missing blobs reads New dependents Unknown, "partial clone: blobs missing".
- A process LRU caches only blob and edge facts, never items, which acknowledgements, CrossLinks and new Citations change while the code stays still (ADR-0041:45).
- Items are projected per request; only human attestations (acknowledgements, baseline advances) and the `dependents_withdrawn` carry persist.

### Facts only, until calibrated

Until P14 New dependents feed no verdict input. The per-Page payload is `newDependents {kind, basis, items (at most 10), total, hubOnly, truncated, pastCheckout, withdrawn}`. It reaches the reader banner, Fresh Pages included, and every Agent-facing `get_page`, where it names no tool. The drift dashboard gains a column that streams after first paint, the Wiki freshness summary a line, PR bodies a section, and Gap list rows `dependentOf` and `addedAt` with a recency sort (closing ADR-0041:54). Every surface carries the basis label "measured at `<ref>@<tip>`; edges confirmed in tip blobs; candidates from this checkout's graph" and names the blind spots: HTTP and fetch calls, events and queues (Handoffs), string registration, dependency-injection and config wiring, unsupported languages, copied logic, the files the Import graph excludes by policy (tests, configs, generated and vendored code; ADR-0022, CONTEXT.md:286), which can never be items, and, until P15, consumers that reach cited code through a barrel re-export.

**Escalation waits for calibration** on a real team repository (P14). Then one threshold `t` in `policy.json` feeds a total Fresh-row function: at least `t` counted items gives a note recommending refresh; otherwise high Lag gives a note recommending regenerate; otherwise Up to date. In every other branch items stay facts. Unknown New dependents never count, and no escalator decides alone. Wider kinds (P15: existing importers that newly mention a cited symbol, new exports, barrel pass-through, delegates) ship as facts and are never counted until a bench run.

## We accept these costs

- **Items wait for a human.** Declines, new-page answers, withdrawals and regenerations leave items open, so a busy wiki accumulates them until someone cites or acknowledges.
- **Acknowledging needs C at the tip**, and the whole-set rows a clean tree (accepted by the user, 2026-09-24; revisited once P11 shows how often the whole-set rows are used).
- **Human-only is enforced at the surfaces, not proven.** A hand edit, or a local direct Agent committing as the human, passes I2 and I6, so the wiki PR's reviewer is the boundary (ADR-0064).
- **Partial clones read "blobs missing"** wherever historical blobs are needed, until asked to fetch.
- **The filter is textual.** "Mentions" is a word match over added lines, not a call graph, and the named blind spots stay blind.
- **Frontmatter carries two more lists** on Pages that withdraw References or acknowledge items.
- **Git and graph work**: a cold graph build and blob reads per request, which P11 reports cold and warm.

## Considered and rejected

- **Measuring from the moving Freshness anchor.** Every refresh, regeneration or Revalidation would silently clear items.
- **Letting a spawned Agent's decline clear an item, or the direct change-author Agent acknowledge.** Both contradict the user's decision: only a human attests that listed code needs nothing.
- **Deriving items from the file set cited at the baseline**, instead of keeping Withdrawn files. In a wiki repository that means reading W's history as of a C commit's date.
- **A call graph, a "neighbourhood" or a completeness score.** The Import graph is file-level by decision (ADR-0024); a textual mention over confirmed import edges is the claim CodeWiki can honestly make.
- **Dropping hubs over a cap.** It would drop most of the signal.
- **A verdict input before calibration.** Thresholds guessed on one repository would recommend refreshes nobody trusts.
- **Letting a baseline feed Checkout behind, the Checkout remedy or I6 for evidence stamps.** A New-dependents fact would hide Drift and `investigate` before calibration, and a teammate's acknowledgement at a newer tip would refuse every older checkout's refresh, Revalidation and regeneration of that Page.
- **Fetching missing blobs on every read.** Rejected for readers by ADR-0059: a banner render or `get_page` could stall on credentials or fail offline.
- **A stored cursor or "last sweep".** Items are projected per request; only attestations and carries persist.
- **A tip-tree import graph, for now.** It would make a listing complete from any checkout and drop the clean-tree requirement, at the cost of a second graph build over the tip's tree; the whole-set rows are rare enough to accept the friction first. The HEAD rule would stay either way: it keeps an acknowledgement contained in the acknowledger's clone.

## Open questions

- **Calibration** (deferred to P14 by the user): which real team repository, over what window, and what flag rate is acceptable before New dependents may escalate.

## What this amends

- **ADR-0041**: facts on its surfaces, and a second escalator only at P14; :43 the walk reads down to the oldest placed baseline (ADR-0060); :45 the LRU caches facts, never items; Computation lists the persisted kinds; :54 closed by `addedAt`; the tool mapping omits acknowledgement.
- **ADR-0047**: the three human-only acknowledgement rows, with a Publication-minted stamp (:33); prepare maintains `dependents_withdrawn`.
- **ADR-0053**: a textual "mentions" filter over file-level edges confirmed in tip blobs, never a call-graph read.
- **ADR-0029**: Gap rows gain `dependentOf` and `addedAt`; tiers and the metric are unchanged.
- **CONTEXT.md**: Fresh (:221) shows New-dependent facts; Gap list (:289); new terms New dependent, Withdrawn file, Dependents baseline, Citation resolution, Dependent acknowledgement.
