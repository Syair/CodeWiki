# ADR-0060: Evidence commits are recorded per Reference

Status: Proposed (2026-09-23)

> **Depends on [ADR-0059](0059-wiki-updates-are-captured-on-the-code-trunk-and-integrated-by-review.md)** for stamps, I2, I6, Evidence placement and Location commits.
>
> **Amends** [ADR-0039](0039-incremental-page-refresh-and-explicit-revalidation.md) (:7, :9, :15), [ADR-0040](0040-freshness-anchors-are-trunk-only.md) (:7), [ADR-0041](0041-lag-is-the-page-level-trust-signal.md) (:7, :32, :43, the stale-branch recommendation), [ADR-0047](0047-page-writes-flow-through-one-publication-module.md) (the truth table; :19 and :27 for repair-anchor), [ADR-0057](0057-generated-pages-derive-code-owned-frontmatter.md) (:15, :22), [ADR-0027](0027-direct-authoring-replaces-expansion-on-the-live-endpoint.md) (:11, :13, :17), [ADR-0028](0028-drift-repair-at-the-point-of-change.md) (:13) and [ADR-0002](0002-drift-detection-per-symbol-hash.md), listed at the end. The amendments land with P8 and P10. ADR line numbers refer to main at cba7648.

A Page carries one evidence commit today, its Page anchor: `verified_at_sha ?? generated_at_sha` (`freshnessAnchor`, `lag.ts:79-84`). Every Reference inherits it, so the whole Page is the smallest unit anyone can attest. That costs three ways:

- Refresh restamps `generated_at_sha` and recaptures every Reference (`publication.ts:125`, `:518-523`). Patching one stale Reference also resets the Lag of every Reference the Agent never read.
- Revalidation is whole-Page only. A reviewer who checked two References must attest all of them or none.
- Lag counts from one commit, so a Page whose References were captured at different times has no honest number.

On 2026-09-23 the user chose per-Reference granularity.

## Decision

**Each Reference has its own Evidence commit, which moves only together with its hash and only through an intent entitled to recapture that Reference.**

- **Page anchor**: `verified_at_sha` when present, else `generated_at_sha`. It is today's `freshnessAnchor()`, renamed `pageAnchor()`.
- **Evidence commit**: the code-trunk commit a Reference's captured evidence describes: its `at` when present, else the Page anchor. It moves forward only by recapture, never by attestation alone.
- **Freshness anchor** (amended): the Page's oldest Evidence commit, derived and never stamped. It bounds Lag and is what surfaces display. It reads "verified at" only when it came from a non-void Revalidation, "generated at" for an inherited `generated_at_sha`, and "captured at" otherwise, including under a void attestation.
- **Run anchor**: the one code-trunk commit a refresh, sweep or generation run resolves before its first Agent call and stamps on everything it writes (`resolveRunAnchor`, `page-refresh.ts:761`). It stays valid while each Page's evidence revision matches at publication.

Two entitlements are kept apart, because a spawned Agent may have the first and never the second (ADR-0039:9):

- An intent is **entitled to recapture** a Reference when its row captures that Reference's evidence: the fold rows; `refresh`, for its located stale units and the units it newly derives; `reformat`, for the units it newly derives; and both Revalidation rows. Recapture moves the hash and the Evidence commit together.
- An intent is **entitled to attest** a Reference only through `revalidate` or `revalidate-references`, under human or direct authority. Attesting writes `verified_*` or a per-Reference `verified_by`. A spawned refresh Agent recaptures and never attests.

The new frontmatter fields are CodeWiki-owned, never taken from an Agent or caller:

- `references[].at`, written only when it differs from the Page anchor;
- `references[].verified_by` and `references[].verified_digest`, written by a subset Revalidation;
- `references[].located_at`, ADR-0059's Location commit, which is not an Evidence commit;
- the Page-level `verified_digest` (ADR-0059);
- `dependents_since`, `dependents_acknowledged` and `dependents_withdrawn`, whose schema lands here and whose meaning is [ADR-0061](0061-new-dependents-are-an-import-bound-facts-first-signal.md)'s.

Capabilities carry no commit field. They inherit their same-unit Reference's values and are recaptured with it.

**Migration is lazy and costs zero bytes.** An existing Page has no `at`, so every Reference inherits the Page anchor, and every Drift result, Lag figure and verdict stays byte-identical until the Page's first partial write. That write keeps the Drift result of every Reference it does not recapture. It keeps their Lag too, with one exception: a hashless Reference materialized under an unclean Revalidation (below). Full authoring and whole-Page Revalidation fold every `at` away again.

### What the signals read

- **Drift** stays per Reference. A hashless Reference's git baseline becomes `at ?? driftBaselineSha` (`drift/baseline.ts:24-33`), which equals today's value on every existing Page.
- **Lag** is the union of the per-Reference commit sets, still one trunk walk and still file-granular: a commit counts once when it touched a file some Reference cites after that Reference's Evidence commit. When some Evidence commits cannot be placed on the Trunk basis, Lag is **partial**, a lower bound shown as "≥ N over `<span>` (k of m References unplaceable)". Partial Lag takes the verdict's Lag-unknown branch, or ADR-0059's fetch-then-confirm branch when an unplaceable value is absent from a wiki-repository clone. Per-Reference Lag carries its span too (ADR-0041:32). Location commits never feed Lag.
- The walk reads exactly as deep as the oldest Evidence commit or Dependents baseline placed on the Trunk basis line. Placement already listed that line's first-parent shas, so the depth is known before the walk starts, and today's retry ceiling (`lag-trunk.ts:61-71`), which grows with the number of anchors a call asks about, is dropped. No value that placement put on the line is ever "beyond the walk", and a single-Page read and a wiki-wide read agree. A walk that exceeds the history timeout reads "git timed out", which is Unknown. This amends ADR-0041:43.

### Stamps and Commit carries

A stamp passes ADR-0059's I2 and I6. Every other commit value a write produces is a **Commit carry**, and these are all of them:

- **materialize**: before an intent moves or clears the Page anchor, each Reference that inherits it gets an `at` by the clean-aware rule below: a hashed Reference the old Page anchor, a hashless one `driftBaselineSha`;
- **link-rebind** (a Consolidation merge): the dissolved Page's References keep their Evidence commits, materialized by the same rule and without `verified_by`. Acknowledgements and withdrawn lists are unioned. The survivor's Dependents baseline is chosen clone-independently. In a wiki repository, link-rebind first refuses ("fetch the code repository first") when either baseline is absent from the clone; in the in-repo shape an absent baseline is proven off-trunk. Then: when both baselines lie on a trunk line (the tracking or local first-parent line of ADR-0059's placement), the older; when exactly one does, the other, unplaceable one; when neither does, the survivor's own;
- **repair-anchor**: the old hash and Evidence commit (COD-140), with the body Citations re-pointed (below);
- **reformat**: hashes and `at` by unit key;
- **clear-void-attestation**: it removes void stamps after materializing;
- the **I5 baseline** (below);
- `located_at`, kept unchanged by every carry;
- `dependents_withdrawn` (ADR-0061).

A carry moves no effective Evidence commit forward, gets no trunk check, and may be unplaceable. The Integrity check recomputes every one from the parent commit with Publication's own functions, except link-rebind's baseline. That one it judges by admissibility, since placement is per clone: the survivor's value must be one of the two parent baselines, and must be the older whenever the check places both on the trunk line. Any intent may carry.

**Materialization is clean-aware, and it is the one rule.** A hashed Reference gets the Page anchor, the commit its hash was captured against. A hashless Reference gets `driftBaselineSha`, which already refuses an unclean `verified_at_sha` as a git baseline (ADR-0039:15; ADR-0002:3). So an `at` on a hashless Reference is always a valid git baseline, and a hashless Reference's Drift is byte-identical after materializing. Its Lag is not always. On a Page revalidated with a dirty tree, a hashless inheritor's Evidence commit was the unclean `verified_at_sha`, and materializing moves it back to `generated_at_sha`. That backward move is allowed, because it is a carry and the Revalidation never gave that Reference a clean baseline. Its Lag grows, and the Page's Freshness anchor and its label can change on that first partial write.

### Invariants

- **I1**: a Reference's hash and Evidence commit move together, and only through an intent entitled to recapture that Reference.
- **I2**: stamps lie on the trunk (ADR-0059).
- **I3**: every carry equals its source, as listed above.
- **I4**: an `at` newer than a Reference's effective Evidence commit is written only when the same write recaptures that Reference's evidence: it re-resolves the Reference strictly and captures its hashes when it has any. A hashless Reference therefore advances with its resolution, as refresh and subset Revalidation need.
- **I5**: on the first stamping write to an existing Page while `dependents_since` is absent, Publication carries `baselineCarry(E, S)`, where E is the pre-write Evidence commits and the Page anchor, and nothing else: not Location commits, not acknowledgements. The value is the oldest member of E when every member is on S's first-parent history; else the Page anchor if it is unplaceable; else the unplaceable `at` with the smallest unit key, one of which must exist. Membership is exact, relative to S, so a writer's clone and a CI clone holding newer trunk commits compute the same value. I6 guarantees no member of E is newer than S and none is an unconfirmed absence. A create writes no baseline: a new Page's baseline is its Freshness anchor until its first stamping update carries it.
- **I6**: Monotone capture (ADR-0059): an evidence or Location stamp is judged against the Page's evidence values, an acknowledgement stamp against its baseline and acknowledgements.
- **I7**: attestation follows authorship. An intent not entitled to attest deletes `verified_by` on every unit whose hash or Evidence commit it changes, or whose `##` section's prose it edits. It clears the Page-level `verified_*` whenever it changes prose, after materializing. Prose is what the Attestation digest projects (ADR-0059), so re-pointing a Citation or CrossLink is not a prose change, while adding one is. Attestation digests make the rule checkable from file state: a stamp whose digest no longer matches is void on every surface, whatever history produced it.

### Publication intents

The truth table gains two columns, `refStamp` and `referenceSet`. Stamping rows assert I2 and I6 in prepare, and fold rows run I5 first.

| intent | Evidence commits | Reference set | `verified_*` |
|---|---|---|---|
| `generate`, `regen-in-place`, `direct-create`, `area-jurisdiction` | fold: every Reference at the Run anchor; every `at`, `located_at` and per-Reference `verified_by` deleted | derived (Areas: the mechanical set) | clear |
| `direct-update` | fold over body-derived References; inheriting Frontmatter-only References materialized | derived, plus kept Frontmatter-only References (minus Broken ones and `dropReferences`) | clear |
| `refresh` | strict over located stale units, `at` = the Run anchor; `generated_*` never moves | preserved (additive from [ADR-0062](0062-page-refresh-may-add-evidence-for-new-dependents.md)) | cleared after materializing when prose changes; I7 |
| `revalidate` | fold | preserved | stamp, with `verified_digest` |
| `revalidate-references` (new) | strict over the named subset | preserved | per-Reference `verified_by` with a section digest |
| `reformat` (new) | carried by unit key; new units strict | existing plus derived | cleared after materializing; every `verified_by` deleted |
| `clear-void-attestation` (new) | none | preserved | void stamps removed after materializing |
| `repair-anchor` | carried; a Location commit in a wiki repository (ADR-0059) | re-pointed, with its body Citations; now gated | preserve |
| `link-rebind` | carried | unioned | preserve |
| `structural-move`, `category-create` | unchanged | unchanged | unchanged |

`area-jurisdiction` stays a full restamp (ADR-0047:29). ADR-0061 adds the three acknowledgement rows.

### Refresh claims are located

The refresh proposal carries, per edit, `addresses: unitKey[]`, limited to the stale units shown to the Agent, and at top level `unaffected: [{unit, why}]`. A **Located claim** is accepted only when an applied edit touched the `##` section holding that unit's body Citation; text before the first `##` is section 0. It proves location, not accuracy. A Fresh unit never advances, even in an edited section. A Frontmatter-only Reference is never located. A dropped claim changes only which References are recaptured, never what is written, so it is not a partial write (ADR-0039:7). Refresh never writes `generated_*`; attribution goes in commit trailers and the PR body.

The refresh result's `revalidationRequired` holds unlocated stale units, unaffected units with the Agent's reason, and Frontmatter-only units. **The Agent's reason is never persisted.** It appears in the run result (the refresh result panel and CLI output) and the PR body, so no stored spawned-Agent claim exists for ADR-0041 to govern. The banner reads "k of n References Fresh at `<basis>`" and lists changed References as facts under the verdict's alternates; its revalidate alternate opens a subset dialog, so it is not a competing action. Every count covers all frontmatter References, Frontmatter-only ones included. `get_page`'s freshness payload keeps its `references` count, `changed[]` and `unchecked[]` (`page-freshness.ts:90-106`) and gains `fresh`, `unplaceable[]` and `checkoutOlder[]`, each entry with its Lag and span.

### Subset Revalidation

`revalidate-references {authority: human | direct, units}` recaptures only the named units and stamps each with `verified_by` and a `verified_digest` over the `##` sections holding its body Citations, or over the whole body for a Frontmatter-only Reference. It refuses dirty paths in the subset, so a per-Reference stamp is always clean. Naming every unit makes it `revalidate`. The Live endpoint's `revalidate_page` gains an optional `references`, and its description says to name only what was inspected.

### Frontmatter-only References

A **Frontmatter-only Reference** is a frontmatter Reference with no body Citation. They come from Pages generated before ADR-0057, from Consolidation merges (`wiki-pages.ts:265-277`, called at `consolidate-apply.ts:214`), from Area jurisdiction, and from every repair applied before P8: repair-anchor rewrites only the frontmatter entry (`repair-apply.ts:119-146`) and nothing else rewrites the body Citation, so after a repair the entry names the new location while the body still cites the old one. Refresh never changes one's location or hashes and never locates it; only materialization and I7 touch its entry. It never counts toward ADR-0061's Citation resolution.

**From P8, repair-anchor re-points the body Citations too.** In the same write it rewrites the `path`, `symbol` or `lines` attributes of every body Citation whose unit key equals the old key, so a repaired Reference keeps its body Citation and stays locatable, and refresh can recapture it once it reads Stale (`drift/repair.ts:16-19`). There is precedent: `canonicalizePageReferences` already rewrites body Citation and frontmatter spellings together (`repository-path.ts:323-340`). The write now changes body bytes, so it runs the renderability gate, which ends ADR-0047:27's exemption. It still captures nothing, carries hash and Evidence commit, and preserves attestation: a re-pointed Citation is not a prose change under the Attestation digest's projection (ADR-0059), so I7 deletes nothing. A Frontmatter-only Reference has no body Citation to re-point and stays Frontmatter-only.

**The verdict never recommends refresh for work refresh cannot locate.** When every stale unit on a Page is Frontmatter-only, the stale branch that would recommend refresh (`freshness-verdict.ts:207-218`) recommends regenerate instead. Sweeps select only Pages whose verdict recommends refresh ([ADR-0063](0063-unattended-wiki-sweeps-for-a-wiki-repository.md)), so they never loop on such a Page.

Today a `save_page` update replaces the whole Reference set with the body-derived one (`save-page.ts:537`), silently dropping them. From P8 a direct update keeps each one with its hash and `located_at`, and materializes its `at` by the clean-aware rule before the fold moves the stamp, so its hash and git baseline stay the ones it was captured against. A Broken one is dropped and reported in `droppedFrontmatterOnly`, so the direct author is never blocked, and one named in `dropReferences` is removed. A file dropped either way becomes a Withdrawn file (ADR-0061). ADR-0027:17's "comes out Fresh" narrows to the derived References.

The legacy corpus still holds many such References; design research counted 517 on 83 content Pages of this repository's wiki. A one-time regeneration, P9, amends ADR-0057 so that refresh can address them: it selects every content Page with non-direct Provenance that has a Frontmatter-only unit at run time, merge survivors and Pages repaired before P8 included, and regenerates it with ADR-0058's default Codex writer and the old References supplied as candidate evidence. A dry run first lists each selected Page with its units, verdict and Agent calls, and any evidence the builder's file limit will drop (`generation-evidence.ts:62`), with no Agent call. The run is capped by `--max-pages` and `--max-agent-calls`, token figures are reported only as estimates, and it publishes 20 Pages per PR. It stays one-time because `codewiki normalize` is removed in the next minor release, not kept as ADR-0010:17's declined "regenerate everything" tool. Its I5 carry keeps each Page's old Dependents baseline, and every file a regenerated Page stops referencing becomes a Withdrawn file, so no New dependent is lost.

## We accept these costs

- **Frontmatter grows.** An `at`, a `verified_by`, a digest or a `located_at` per touched Reference. Mitigated by 12-character stamps, `at` only where it differs from the Page anchor, and Capabilities that inherit; P8 reports the bytes.
- **The truth table grows by three rows and two columns.** Each is a reviewable act under ADR-0047, which is the point.
- **Revalidated Pages lose some textual merge-friendliness.** Two refresh PRs on disjoint References merge cleanly only on a Page without a Page-level `verified_*`. On a revalidated Page, materialization touches every inheriting entry, so the PRs conflict and the second refresh is re-run on the merged base.
- **Located is not accurate.** A located claim can still be wrong, and its unit then reads Fresh. The reviewer of the wiki PR is the check, with the Agent's reason in the PR body.
- **Partial Lag is a lower bound**, labelled as one.
- **Old evidence makes the walk deep.** The walk reads down to the oldest placed Evidence commit or baseline with no cap, so a Page anchored years back pays for years of first-parent history. It is one walk per Trunk basis tip, memoized, and the history timeout turns a walk that is too slow into "git timed out" rather than a wrong number.
- **An unclean Revalidation's hashless References lose Lag credit on the first partial write**, because clean-aware materialization moves them back to `generated_at_sha`.
- **Repairs become gated writes.** Re-pointing body Citations means repair-anchor runs the renderability gate, so a Page whose body fails the gate for another reason cannot be repaired until that is fixed.

## Considered and rejected

- **Page-level evidence only.** The status quo; it contradicts the user's per-Reference decision and keeps the three costs above.
- **Writing `at` on every Reference.** Frontmatter growth on every Page, and no zero-byte migration.
- **Materializing the raw Page anchor.** On a Page revalidated with a dirty tree it would hand a hashless Reference an unclean baseline, and the changed-file shortcut (`drift/check.ts:97`) would then report Fresh for changes the evidence never saw.
- **Hashless References keep `driftBaselineSha` and use `at` for Lag only.** It splits one field's meaning between two signals; clean-aware materialization keeps one meaning.
- **Direct-update keeping Frontmatter-only References without materializing.** Their inherited Evidence commit would move forward with the fold while the hash stayed put: I1 broken, Lag reset, and a hashless baseline moved past changes it never saw.
- **Capabilities with their own commit.** More bytes for a value always equal to their Reference's.
- **Refresh preserving `verified_*` or per-Reference `verified_by`.** A human's attestation would survive prose a spawned Agent wrote (I7).
- **Calling the claim "verifiably addressed".** It proves where the edit landed, not that it is right; "located" says only that.
- **Persisting the Agent's reason for the banner.** A stored spawned-Agent claim, and a second suggestion beside the one verdict.
- **Locating a repaired unit through the body Citation it was re-pointed from.** It would need a record of the old key on every repaired Reference, and the body would keep citing a location that no longer resolves, so the next body-derived write would bring the Broken key back.
- **Capping the walk and offering a baseline reset beyond the cap.** A cap that depends on the call makes a single-Page read and a wiki-wide read disagree, and a reset would discard a baseline that placement already proved is on the trunk.

## What this amends

- **ADR-0039**: :7 dropped claims and explicit partial acceptance; :9 per Reference, with the subset intent; :15 hashless baselines are clean-aware; refresh never writes `generated_*`; I7.
- **ADR-0040**: :7 Lag counts per Evidence commit.
- **ADR-0041**: :7 `pageAnchor`; union and partial Lag with spans (:32); :43 the walk reads exactly to the oldest placed value, with no cap; the stale branch recommends regenerate, not refresh, when every stale unit is Frontmatter-only.
- **ADR-0047**: the `refStamp` and `referenceSet` columns; the `revalidate-references`, `reformat` and `clear-void-attestation` rows; direct-update and link-rebind carries, with link-rebind's baseline judged by admissibility; :19 and :27 repair-anchor re-points the matching body Citations and runs the gate; recapture and attestation are separate entitlements.
- **ADR-0057**: :15 stamps come from the Run anchor; :22 reformat carries by unit key; P9's one-time normalization.
- **ADR-0027**: :11 Frontmatter-only References, `dropReferences` and `droppedFrontmatterOnly`; :13 and :17 kept References are materialized and only derived References come out Fresh; `revalidate_page` takes a subset. **ADR-0028**: :13 covers Frontmatter-only References.
- **ADR-0002** addendum: hashes are captured from the working tree and equal the Evidence commit's content only when captured clean; a hashless baseline is `at ?? driftBaselineSha`; a Location commit never changes hash semantics or the git baseline.
- **CONTEXT.md**: :164 (Direct authoring keeps Frontmatter-only hashes), :197, :238, :246, :250; new terms Page anchor, Evidence commit, Run anchor, Frontmatter-only Reference, Commit carry, Located claim, Partial Lag, and the two entitlements (recapture, attest). A Flagged ambiguity for "anchor": the location a repair re-points (ADR-0047:27; `drift/repair.ts:4-16`; CONTEXT.md:113) versus the commit sense, which is now always a named term.
