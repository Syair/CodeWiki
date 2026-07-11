# Coverage is a live file-tier accounting: mechanical universe, stamped-vs-authored tiers, never committed

> **Relates to [ADR-0013](0013-hierarchical-identity-forest-and-routing-map.md), [ADR-0022](0022-bootstrap-structure-from-code-graph.md), [ADR-0019](0019-symbol-level-source-overlap.md), [ADR-0020](0020-live-agent-endpoint-is-a-stdio-mcp-server.md), [ADR-0002](0002-drift-detection-per-symbol-hash.md).** Renames ADR-0020's *coverage check* to **dedup check** (glossary updated; the old name sits in its _Avoid_ list).

If the wiki is to be the source of truth for a codebase's context, it must account for what it does *not* cover — generating pages with an agent is cheap; sustaining full coverage is the hard part, and today nothing shows the gap. The Routing map's "detect coverage gaps" promise was aspirational: an agent would have to diff the filesystem against `byFile` itself. This ADR defines **Coverage**: a live tri-state accounting of every source file against the wiki, consumed by humans and agents from one computation.

## Decision

**The denominator is mechanical: the File universe.** Coverage is measured against the same file walk and fixed exclude set (tests, configs, generated output, vendored code) the bootstrap code-graph uses (ADR-0022, `DEFAULT_EXCLUDE`). A coverage claim is only trustworthy if nothing judged its way into or out of the denominator — which rules out concept-level universes (agent judgment all the way down) and defers symbol-level ones (the extractor cost ADR-0024 declined to pay).

**Three tiers, keyed on how a citation came to be — not on page-type merit.** Per file: **Unmapped** (no page cites it at all), **Mapped** (cited *only* by mechanically-stamped references), **Documented** (at least one *authored* reference). The forcing fact: Area overview pages carry their entire Louvain community in `references:` — Round-2 scoping recovers `area.files` from them (`areaFilesFromReferences`, ADR-0022 addendum) — so "any citation counts" would read ~100% the moment Round 1 finishes, on a wiki that is deliberately a map before territory. The line is stamped-vs-authored: an overview's bulk stamp is a claim of jurisdiction, never documentation; a citation an agent or human *chose* — including a thin Module export row — always counts, consistent with file-level granularity already accepting that one cited symbol covers its file.

**Coverage is computed live and never committed.** The numerator moves when pages change, but the denominator moves with every code commit — and Routing-map regeneration triggers are page-side, so a materialized coverage number goes silently stale: a wiki feature that lies about the code is the disease this product exists to cure. Same discipline as drift (ADR-0002): a view over current source, computed at read time (file walk + join against `byFile`/`bySymbol` and page types), cacheable in-process, never a stored fact. The Routing map's "detect coverage gaps" wording is corrected in the glossary.

**Flat metric, weighted worklist.** The headline numbers are flat, auditable counts — per Area and total — because trust needs an explainable number. The **Gap list** (Unmapped + Mapped files) is ranked by import-graph degree, load-bearing files first: graphify-borrowed god-node ranking ([#27](https://github.com/Syair/CodeWiki/issues/27)) lands in its natural home. Different jobs, different shapes.

**One computation, two consumers.** A human **Coverage view** at `/wiki/coverage` (sibling of `/wiki/drift` — coverage answers "what was never written?", drift answers "is what's written still true?"; different questions, different rooms), with gap rows wired into Area deepening (Round 2, ADR-0022). And a **Gap list** read operation on the Live endpoint (beside the dedup check and Capability search, ADR-0020), so an external agent fills real gaps instead of guessing. Two thin adapters over one core — the WikiTarget pattern.

**Rename: coverage check → dedup check.** The Live endpoint's pre-authoring precheck asks "would this page duplicate an existing one?" — a concept-level dedup question, never an accounting of covered code. With Coverage claiming the word, the overload would be a permanent trap for readers and agents alike.

## Consequences

- **New surface:** `/wiki/coverage` route, a Gap-list read op on the Live endpoint, and one shared tier-computation core beneath both.
- **Per-Area rollups recover `area → files` from overview pages' stamped references** — the same recovery Round-2 scoping uses, so Coverage and deepening stay consistent by construction. Files no overview claims are Unmapped — which doubles as the re-clustering signal (a growing Unmapped count means the bootstrap partition has drifted).
- **Pre-bootstrap wikis degrade gracefully:** no Areas means the Mapped tier is simply empty; Unmapped/Documented still work.
- **Symbol-level accounting stays open as the natural refinement:** Citation units (ADR-0019) already define the subsumption math; only the symbol enumerator is missing.
- **Glossary carries the contract:** `CONTEXT.md` gains a Coverage section (Coverage, File universe, Unmapped, Mapped, Documented, Gap list), the Dedup check rename, and a previously missing **Area** entry.

## Considered and rejected

- **Symbol universe as v1 denominator.** Honest granularity, but pays the multi-language symbol-extractor cost ADR-0024 deferred and needs a which-symbols-count policy. Deferred, not dropped — the file-level design upgrades without rework.
- **Concept universe.** A denominator an agent invents is unfalsifiable and unstable across runs; fine as narrative, untrustworthy as the accounting a source-of-truth claim rests on.
- **Binary covered/uncovered (any citation counts).** Reads ~100% after Round 1. Dead on arrival.
- **Four tiers (split Documented into Referenced/Documented by page type).** Hard-codes "Module ≠ real documentation" into the accounting, undercutting a page type the glossary's own example defends.
- **Materialize tiers into the Routing map.** Goes silently stale on the next code commit; regen triggers can't see code-side change.
- **Degree-weighted headline metric.** "Why did coverage drop 4% when nobody deleted a page?" — an unexplainable number corrodes the trust the feature exists to build.
- **Keeping the "coverage check" name, or coining a collision-free noun (census).** The first tolerates a permanent overload; the second invents vocabulary nobody will guess. Canonicalize real usage, rename the squatter.
