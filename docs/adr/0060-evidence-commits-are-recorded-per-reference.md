# ADR-0060: Evidence commits are recorded per Reference

Status: Accepted (2026-10-05; proposed 2026-09-23)

> **Amended by [ADR-0065](0065-a-single-writer-wiki-needs-no-review-gate.md) (2026-10-05): no Attestation digests.** `verified_digest`, Page-level and per-Reference, is not added; I7 stays a Publication rule but is no longer checkable from file state. Everything that names the Integrity check below describes a deployment with a second writer.

> **Depends on [ADR-0059](0059-wiki-updates-are-captured-on-the-code-trunk-and-integrated-by-review.md)** for stamps, I2, I6, Evidence placement and Location commits, and on **[ADR-0064](0064-the-integrity-check-guards-wiki-prs.md)** for Attestation digests and the Integrity check.
>
> **Amends** [ADR-0039](0039-incremental-page-refresh-and-explicit-revalidation.md) (:7, :9, :15), [ADR-0040](0040-freshness-anchors-are-trunk-only.md) (:7), [ADR-0041](0041-lag-is-the-page-level-trust-signal.md) (:7, :32, :43, the stale-branch recommendation), [ADR-0047](0047-page-writes-flow-through-one-publication-module.md) (the truth table; :19 and :27 for repair-anchor), [ADR-0057](0057-generated-pages-derive-code-owned-frontmatter.md) (:15, :22), [ADR-0056](0056-generation-evidence-reuse-and-timing.md) (candidate References for P9), [ADR-0027](0027-direct-authoring-replaces-expansion-on-the-live-endpoint.md) (:11, :13, :17), [ADR-0028](0028-drift-repair-at-the-point-of-change.md) (:13), [ADR-0002](0002-drift-detection-per-symbol-hash.md) and CONTEXT.md, listed at the end. The amendments land with P8, P9 and P10. ADR line numbers refer to main at cba7648.

Today every Reference inherits one Page anchor, `verified_at_sha ?? generated_at_sha` (`freshnessAnchor`, `lag.ts:79-84`), so the Page is the smallest attestable unit. Refresh restamps `generated_at_sha` and recaptures every Reference (`publication.ts:125`, `:518-523`), resetting Lag for References the Agent never read; Revalidation is all or nothing; and Lag, counted from one commit, has no honest number for References captured at different times. On 2026-09-23 the user chose per-Reference granularity.

## Decision

**Each Reference has its own Evidence commit, which moves only together with its hash and only through an intent entitled to recapture that Reference.**

- **Page anchor**: today's `freshnessAnchor()`, renamed `pageAnchor()`.
- **Evidence commit**: the code-trunk commit a Reference's captured evidence describes: its `at`, else the Page anchor.
- **Freshness anchor** (amended): the Page's oldest Evidence commit, derived and never stamped, which bounds Lag and is what surfaces show: "verified at" only when it came from a non-void Revalidation, "generated at" for an inherited `generated_at_sha`, else "captured at", void attestations included.
- **Run anchor**: the one code-trunk commit a refresh, sweep or generation run resolves before its first Agent call and stamps on all it writes (`resolveRunAnchor`, `page-refresh.ts:761`), valid while each Page's evidence revision matches at publication.

A spawned Agent may recapture but never attest (ADR-0039:9). **Recapture** belongs to the fold rows, `refresh` (its located stale units and units it newly derives), `reformat` (units it newly derives) and both Revalidation rows; **attestation**, the `verified_*` and `verified_by` stamps, only to `revalidate` and `revalidate-references`, under human or direct authority.

New CodeWiki-owned fields, never taken from an Agent or caller: per Reference, `at` (only where it differs from the Page anchor), `verified_by` and `verified_digest` (subset Revalidation) and `located_at` (ADR-0059's Location commit, not an Evidence commit); per Page, `verified_digest` (ADR-0064) and the `dependents_since`, `dependents_acknowledged` and `dependents_withdrawn` schema, whose meaning [ADR-0061](0061-new-dependents-are-an-import-bound-facts-first-signal.md) owns. Capabilities carry no commit field; they inherit and are recaptured with their same-unit Reference.

**Migration is lazy and costs zero bytes.** With no `at`, an existing Page's Drift, Lag and verdict stay byte-identical until its first partial write, which keeps the Drift and Lag of every Reference it does not recapture (except a hashless Reference's Lag under an unclean Revalidation, below). Full authoring and whole-Page Revalidation fold every `at` away.

### What the signals read

- **Drift** stays per Reference; a hashless Reference's git baseline becomes `at ?? driftBaselineSha` (`drift/baseline.ts:24-33`).
- **Lag** is the union of per-Reference commit sets, still one file-granular trunk walk: a commit counts once if it touched a file some Reference cites after that Reference's Evidence commit. Per-Reference Lag carries its span (ADR-0041:32); Location commits never feed Lag.
- **Partial Lag**: with some Evidence commits unplaceable on the Trunk basis, Lag is a lower bound, "≥ N over `<span>` (k of m References unplaceable)", on the verdict's Lag-unknown branch unless a Checkout remedy (ADR-0059) comes first.
- **The walk reads exactly as deep as** the oldest Evidence commit or Dependents baseline placed on the Trunk basis line, a depth placement already knows; the call-dependent retry ceiling (`lag-trunk.ts:61-71`) is dropped. A walk past the history timeout reads "git timed out" (Unknown). This amends ADR-0041:43.

### Stamps and Commit carries

ADR-0059 defines stamps, which pass I2 and I6, and **Commit carries**, every other commit value a write produces. These are all the carries:

- **materialize**: before an intent moves or clears the Page anchor, each inheriting Reference gets an `at` by the clean-aware rule below;
- **link-rebind** (a Consolidation merge): the dissolved Page's References keep their Evidence commits, materialized likewise, without `verified_by`; acknowledgements and withdrawn lists are unioned. For the survivor's Dependents baseline, chosen clone-independently, link-rebind in a wiki repository refuses ("fetch the code repository first") when either baseline is absent (in-repo, absence proves off-trunk), then takes the older when both lie on a trunk line (ADR-0059's tracking or local first-parent line), the unplaceable one when exactly one does, else the survivor's own;
- **repair-anchor**: the old hash and Evidence commit (COD-140), body Citations re-pointed (below);
- **reformat**: hashes and `at` by unit key;
- **clear-void-attestation**: void stamps removed after materializing;
- the **I5 baseline**; `located_at`, which every carry keeps; `dependents_withdrawn` (ADR-0061).

Any intent may carry; a carry moves no effective Evidence commit forward, gets no trunk check (ADR-0059) and may be unplaceable. The Integrity check (ADR-0064) recomputes each carry from the parent commit with Publication's own functions, except link-rebind's baseline, judged by admissibility since placement is per clone: one of the two parent baselines, and the older whenever the check places both on the trunk line.

**Materialization is clean-aware, and it is the one rule.** A hashed Reference gets the Page anchor, against which its hash was captured; a hashless one gets `driftBaselineSha`, which already refuses an unclean `verified_at_sha` (ADR-0039:15; ADR-0002:3), so its `at` is always a valid git baseline and its Drift is unchanged. After a dirty-tree Revalidation this moves a hashless inheritor's Evidence commit back to `generated_at_sha`, as a carry may, since that Revalidation never gave it a clean baseline.

### Invariants

- **I1**: a Reference's hash and Evidence commit move together, only through an intent entitled to recapture it.
- **I2**: stamps lie on the trunk (ADR-0059).
- **I3**: every carry equals its source, as listed above.
- **I4**: an `at` newer than a Reference's effective Evidence commit is written only with a strict re-resolution of that Reference and a capture of its hashes, if any, so a hashless Reference advances with its resolution.
- **I5**: the first stamping write to an existing Page without `dependents_since` carries `baselineCarry(E, S)`, E being the pre-write Evidence commits and Page anchor, not Location commits or acknowledgements: E's oldest member when all lie on S's first-parent history; else the Page anchor if unplaceable; else the unplaceable `at` with the smallest unit key (one must exist). Exact membership relative to S makes clones holding newer trunk commits agree; I6 excludes members newer than S or unconfirmed absences. A create writes no baseline; a new Page's baseline is its Freshness anchor until its first stamping update carries it.
- **I6**: Monotone capture (ADR-0059).
- **I7**: attestation follows authorship. An intent not entitled to attest deletes `verified_by` on each unit whose hash or Evidence commit it changes or whose `##` section's prose it edits, and, after materializing, clears the Page-level `verified_*` on any prose change. Prose is what the Attestation digest projects (ADR-0064), so the rule is checkable from file state.

### Publication intents

The truth table gains two columns, `refStamp` and `referenceSet`. Stamping rows assert I2 and I6 in prepare, and fold rows run I5 first.

| intent | Evidence commits | Reference set | `verified_*` |
|---|---|---|---|
| `generate`, `regen-in-place`, `direct-create`, `area-jurisdiction` | fold: all at the Run anchor; `at`, `located_at` and `verified_by` deleted | derived (Areas: the mechanical set) | clear |
| `direct-update` | fold over body-derived References; inheriting Frontmatter-only ones materialized | derived plus kept Frontmatter-only ones, less Broken ones and `dropReferences` | clear |
| `refresh` | strict over located stale units at the Run anchor; `generated_*` never moves | preserved (additive from [ADR-0062](0062-page-refresh-may-add-evidence-for-new-dependents.md)) | cleared after materializing on prose change; I7 |
| `revalidate` | fold | preserved | stamp, with `verified_digest` |
| `revalidate-references` (new) | strict over the named subset | preserved | per-Reference `verified_by` and section digest |
| `reformat` (new) | carried by unit key; new units strict | existing plus derived | cleared after materializing; all `verified_by` deleted |
| `clear-void-attestation` (new) | none | preserved | void stamps removed after materializing |
| `repair-anchor` | carried; a Location commit in a wiki repository (ADR-0059) | re-pointed with body Citations; gated | preserve |
| `link-rebind` | carried | unioned | preserve |
| `structural-move`, `category-create` | unchanged | unchanged | unchanged |

`area-jurisdiction` stays a full restamp (ADR-0047:29). ADR-0061 adds the three acknowledgement rows.

### Refresh claims are located

Each proposal edit carries `addresses: unitKey[]`, limited to the stale units shown to the Agent; the proposal carries `unaffected: [{unit, why}]`. A **Located claim** is accepted only when an applied edit touched the `##` section holding that unit's body Citation (text before the first `##` is section 0); it proves location, not accuracy. A Fresh unit never advances, even in an edited section. A dropped claim changes only which References are recaptured, not what is written, so it is not a partial write (ADR-0039:7). Refresh attribution goes in commit trailers and the PR body, never `generated_*`.

`revalidationRequired` lists unlocated stale units, unaffected units with the Agent's reason, and Frontmatter-only units. **The reason is never persisted**, reaching only the run result (refresh panel, CLI output) and the PR body. The banner reads "k of n References Fresh at `<basis>`", listing changed References as facts under the verdict's alternates, whose revalidate alternate opens a subset dialog. Every count covers all frontmatter References, Frontmatter-only ones included. `get_page`'s freshness payload keeps `references`, `changed[]` and `unchecked[]` (`page-freshness.ts:90-106`) and gains `fresh`, `unplaceable[]` and `checkoutOlder[]`, each entry with Lag and span.

### Subset Revalidation

`revalidate-references {authority: human | direct, units}` recaptures only the named units, stamping each with `verified_by` and a `verified_digest` over the `##` sections holding its body Citations (the whole body for a Frontmatter-only Reference). It refuses dirty paths in the subset, so per-Reference stamps are always clean. Naming every unit makes it `revalidate`. The Live endpoint's `revalidate_page` gains an optional `references`, described as "name only what was inspected".

### Frontmatter-only References

A **Frontmatter-only Reference** has no body Citation. They come from Pages generated before ADR-0057, Consolidation merges (`wiki-pages.ts:265-277`, called at `consolidate-apply.ts:214`), Area jurisdiction, and every pre-P8 repair, which rewrote only the frontmatter entry (`repair-apply.ts:119-146`). Refresh never locates one or changes its location or hashes; only materialization and I7 touch it.

**From P8, repair-anchor re-points the body Citations too**, rewriting the `path`, `symbol` or `lines` of each body Citation whose unit key equals the old key, as `canonicalizePageReferences` already does for spellings (`repository-path.ts:323-340`), so a repaired Reference stays locatable and refresh can recapture it once Stale (`drift/repair.ts:16-19`). Changing body bytes, the write runs the renderability gate, ending ADR-0047:27's exemption; it still captures nothing, carries hash and Evidence commit, and preserves attestation (I7). A Frontmatter-only Reference has nothing to re-point.

**The verdict never recommends refresh for work refresh cannot locate.** When every stale unit is Frontmatter-only, the stale branch (`freshness-verdict.ts:207-218`) recommends regenerate, so sweeps, which select only Pages whose verdict recommends refresh ([ADR-0063](0063-unattended-wiki-sweeps-for-a-wiki-repository.md)), never loop on the Page.

**Direct updates keep them.** Today a `save_page` update replaces the Reference set with the body-derived one (`save-page.ts:537`), silently dropping them; from P8 it keeps each with its hash and `located_at`, materializing its `at` before the fold moves the stamp. A Broken one is dropped and reported in `droppedFrontmatterOnly`, never blocking the direct author; one named in `dropReferences` is removed; either way its file becomes a Withdrawn file (ADR-0061). ADR-0027:17's "comes out Fresh" narrows to derived References.

**P9 regenerates the legacy corpus once** (517 Frontmatter-only References on 83 content Pages here, by design research), amending ADR-0057 so refresh can address it. It selects every content Page with non-direct Provenance holding a Frontmatter-only unit at run time, merge survivors and pre-P8 repairs included, and regenerates it with ADR-0058's default Codex writer, the old References as candidate evidence. A dry run, with no Agent call, first lists each Page's units, verdict, Agent calls and any evidence the builder's file limit drops (`generation-evidence.ts:62`). The run is capped by `--max-pages` and `--max-agent-calls`, reports tokens only as estimates, and publishes 20 Pages per PR. It stays one-time because `codewiki normalize` is removed in the next minor release, not kept as ADR-0010:17's declined "regenerate everything" tool. The I5 carry and Withdrawn files (ADR-0061) keep every New dependent.

## We accept these costs

- **Frontmatter grows** per touched Reference, mitigated by 12-character stamps, `at` only where it differs from the Page anchor, and inheriting Capabilities; P8 reports the bytes.
- **The truth table grows** by three rows and two columns, each a reviewable act under ADR-0047.
- **Revalidated Pages merge less cleanly.** Materialization touches every inheriting entry, so refresh PRs on disjoint References conflict and the second is re-run on the merged base.
- **Located is not accurate.** A wrong located claim leaves its unit Fresh; the wiki PR's reviewer, given the Agent's reason, is the check.
- **Partial Lag is a lower bound**, labelled as one.
- **Old evidence makes the walk deep**: years of first-parent history for a Page anchored years back, in one memoized walk per Trunk basis tip. The history timeout yields "git timed out", never a wrong number.
- **An unclean Revalidation's hashless References lose Lag credit** on the first partial write, which can change the Page's Freshness anchor and label.
- **Repairs become gated.** A Page whose body fails the renderability gate for another reason cannot be repaired until that is fixed.

## Considered and rejected

- **Page-level evidence only.** The status quo: against the user's decision, with the three costs above.
- **`at` on every Reference.** Growth on every Page, and no zero-byte migration.
- **Materializing the raw Page anchor.** After a dirty-tree Revalidation a hashless Reference would get an unclean baseline, and the changed-file shortcut (`drift/check.ts:97`) would report Fresh for changes the evidence never saw.
- **Hashless References keeping `driftBaselineSha`, with `at` for Lag only.** One field, two meanings.
- **Direct-update keeping Frontmatter-only References unmaterialized.** The fold would move their inherited Evidence commit but not their hash: I1 broken, Lag reset, a hashless baseline moved past unseen changes.
- **Capabilities with their own commit.** Bytes for a value always equal to their Reference's.
- **Refresh preserving `verified_*` or `verified_by`.** A human's attestation would survive prose a spawned Agent wrote.
- **Calling the claim "verifiably addressed".** It proves where the edit landed, not that it is right.
- **Persisting the Agent's reason for the banner.** A stored spawned-Agent claim for ADR-0041 to govern, and a second suggestion beside the verdict.
- **Locating a repaired unit through its pre-repair body Citation.** Every repaired Reference would need its old key recorded, and the body would keep citing a dead location that the next body-derived write turns back into a Broken Reference.
- **Capping the walk, with a baseline reset beyond the cap.** A call-dependent cap makes single-Page and wiki-wide reads disagree, and the reset discards a baseline placement proved on the trunk.

## What this amends

- **ADR-0039**: :7 a dropped claim is not a partial write; :9 per-Reference and subset Revalidation; :15 clean-aware hashless baselines; refresh never writes `generated_*`; I7.
- **ADR-0040**: :7 Lag counts per Evidence commit.
- **ADR-0041**: :7 `pageAnchor`; :32 union and partial Lag with spans; :43 the uncapped walk; the Frontmatter-only stale branch.
- **ADR-0047**: the new columns and rows; the direct-update and link-rebind carries and the admissibility check; :19 and :27 repair-anchor re-points body Citations and is gated; the two entitlements.
- **ADR-0057**: :15 stamps from the Run anchor; :22 reformat carries by unit key; P9.
- **ADR-0056**: P9's regeneration passes a Page's previous References to the evidence builder as candidate References, alongside Planning's.
- **ADR-0027**: :11 Frontmatter-only References, `dropReferences` and `droppedFrontmatterOnly`; :13 and :17 kept References are materialized and only derived ones come out Fresh; subset `revalidate_page`. **ADR-0028**: :13 covers Frontmatter-only References.
- **ADR-0002** addendum: hashes come from the working tree and equal the Evidence commit's content only when captured clean; a hashless baseline is `at ?? driftBaselineSha`; a Location commit changes neither hash semantics nor the git baseline.
- **CONTEXT.md**: :164 (Direct authoring keeps Frontmatter-only hashes), :197, :238, :246, :250; new terms Page anchor, Evidence commit, Run anchor, Frontmatter-only Reference, Commit carry, Located claim, Partial Lag and the two entitlements. A Flagged ambiguity for "anchor": the location a repair re-points (ADR-0047:27; `drift/repair.ts:4-16`; CONTEXT.md:113) versus the commit sense, now always a named term.
