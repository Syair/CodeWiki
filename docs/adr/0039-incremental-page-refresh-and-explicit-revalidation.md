# Incremental Page refresh with explicit Revalidation

> **Extended by ADR-0041.** Choosing between localized refresh and full repair was left to the user here; **Lag** paired with the stale-reference ratio now *recommends* one, advisorily and without gating. ADR-0040 further constrains where Revalidation may capture an anchor: the trunk only.

> **Amended (2026-09-23): how a dashboard batch runs.** A batch adjudicates its groups concurrently, always below the shared Agent capacity (ADR-0036), publishes each group as it lands, gives every Agent call one transient retry, mints its one **Run anchor** before the first Agent call (after preparation has bound every source revision) and returns it on the result, and refuses before any Agent call a Page whose stale Reference points into a file dirty against HEAD (`needs-clean-source`), since the committed-and-clean rule below is the only condition under which a stamped sha can stand for the evidence.

Per-page regeneration currently replaces a complete Page even when drift is a one-line source change and most of the Page remains accurate. That wastes Agent tokens and time, discards deliberate prose, and magnifies the risk of unrelated content churn. Drift detection already identifies the affected References, so Stale maintenance should be localized by default.

**Page refresh is the default Stale action.** A spawned Agent receives the current Page, the stale References, and bounded current source context. It returns either exact anchored edits (`find` plus `replaceWith`) or an `unchanged` proposal. Anchors must be unique and non-overlapping. CodeWiki applies them only to the exact Page and source revisions the Agent reviewed, materializes the complete candidate Page, and runs the existing schema, semantic-shape, citation, completeness, and compile checks before an atomic write. A stale revision, ambiguous anchor, invalid result, or structurally unsafe change writes nothing and returns `needs-full-repair`; CodeWiki never silently falls back to complete regeneration.

**Revalidation is a separate explicit operation with stricter authority.** It performs no Agent generation and changes no Page prose. It re-resolves References, recaptures their hashes, and records who verified the Page and when separately from its generation metadata. A human or the direct change-author Agent from ADR-0028 may authorize Revalidation because either has the intent needed to attest that the prose remains true. A spawned Page-refresh Agent may propose `unchanged`, but its proposal remains review-required and cannot make the Page Fresh by itself.

**The external interface exposes intent, not patch transport.** Callers use separate `refreshPage(...)` and `revalidatePage(...)` operations. The anchored-edit protocol stays private to Page refresh; direct `save_page` updates remain complete-Page replacements under ADR-0027. Batch repair is a thin coordinator over the same per-Page operations rather than a second write path.

**Dashboard batches share bounded adjudication, not publication.** A bulk run groups at most three Stale Pages into one Agent response with an explicit manifest and independently extractable Page sections. Every returned proposal is bound to the Page and source revisions included in that grouped prompt, then re-enters the ordinary per-Page refresh seam for patch application, validation, hash capture, locking, and atomic write. A missing or malformed member gets only its own localized repair retry; it cannot discard a valid sibling. The run reports Agent calls, estimated prompt/output tokens, elapsed time, outcome and fallback-reason counts, avoided full regenerations, and an estimated full-Page output baseline. Token counts are estimates from text because the current CLI adapters do not expose billed usage.

**Optimistic concurrency protects both prose and evidence.** Refresh and Revalidation require the Page revision and source evidence revision they inspected. A git SHA is a valid source shortcut only when the recorded baseline was committed and clean; with a dirty working tree, current content hashes remain authoritative. Revalidation never converts unknown evidence into Freshness.

**The first incremental implementation preserves the existing Reference set.** The current corpus is not guaranteed to have one-to-one agreement between frontmatter References and body Citations. Until that format is normalized, localized refresh may change prose around existing evidence but not Page identity, title, type, role, capabilities, hierarchy, Citations, or References. A required change to any of those fields escalates to explicit full-Page repair, where CodeWiki can re-derive and validate the complete evidence contract.

We accept these costs:

- An `unchanged` proposal still needs an authority-bearing confirmation, so the cheapest safe path is not fully autonomous.
- Exact anchors are less flexible than a free-form rewrite and can fail after concurrent edits. Failure is intentional because applying a plausible patch to the wrong prose is worse than asking for repair.
- Refresh and Revalidation add two public concepts. They stay separate because one delegates authorship while the other asserts that no authorship is needed.
- Preserving References initially leaves some legitimate citation edits to full repair. This narrows the first implementation around the corpus CodeWiki can validate truthfully.

Considered and rejected:

- **Always regenerate the complete Page.** Simple, but repeats almost all reading and writing work for localized drift and creates unrelated churn.
- **Let the spawned refresh Agent automatically Revalidate after returning `unchanged`.** Cheap but circular: the same bounded Agent that chose not to edit would also erase the warning that asks for independent judgment.
- **Expose a general patch tool to direct agents.** It would create a second public update contract and weaken ADR-0027's body/References coherence boundary.
- **Use stable section ids immediately.** Potentially stronger than text anchors, but it changes the Page format before the simpler private protocol has demonstrated that anchor ambiguity is a material problem.
