# Widen capability authoring beyond Module pages: gate on reusable citations, not page type

> **Amends the authoring gate of [ADR-0025](0025-capability-reuse-index.md).** ADR-0025 authored Capabilities onto **Module** pages' frontmatter and told every other page type to omit them. Dogfooding showed that gate under-covers to the point of emptiness: page *type* is orthogonal to whether a page documents reusable functions. This ADR moves the gate from *page type* to *the presence of reusable-function citations*, and adds a symbol-level dedup rule so widening does not multiply duplicate hits. The Capability data model, drift handling, and Live-endpoint operation are unchanged.

## Context

ADR-0025 shipped with capability authoring scoped to `type: module` pages ("Non-module pages omit `capabilities` entirely", `prompts.ts`). The first dogfood run against CodeWiki's own wiki produced a reuse index with **zero capabilities**, and the cause was structural, not a bug:

- CodeWiki's wiki has **28 pages, of which exactly one is a Module page** — and that one documents `next.config.ts`, a single config *object* (`nextConfig`) with **no functions**. There was nothing reusable to author, so the empty result was *correct* for that page.
- The reusable code the feature exists to surface — `title-match.ts`, `capability-search.ts`, `routing-map.ts`, the whole `src/lib` surface — is documented by `flow`, `overview`, and `glossary` pages, all of which ADR-0025 tells to omit capabilities.

So the Module-page gate turned out to be a **proxy** for "where exports are described," and the proxy is wrong: which page *type* the outline/typing pass assigns to a subject is a navigational/presentational choice (ADR-0013), independent of whether that subject's code contains reusable functions. Gating capability authoring on page type therefore drops the index onto whichever pages happen to be typed `module` — here, a config file — and misses the reusable functions documented everywhere else.

The verified facts behind this (so the decision rests on evidence, not conjecture): the regenerated Module page carried `generated_at_sha` of the merge commit, so the merged prompt *was* active; and `stampIdentity` round-trips authored `capabilities` intact, so nothing in the write path strips them. The gate, not the plumbing, is the limiter.

## Decision

**Author capabilities wherever the wiki documents reusable functions — gate on citations, not page type.** Any page whose `references` include exported (or portable-internal, per ADR-0025's portability test) **functions/classes** SHOULD author a `capabilities` entry for each. A page that cites no reusable functions — a pure overview, a glossary, the `next.config.ts` module — naturally authors none, exactly as before. The gate becomes a property of *what the page cites*, which is the real signal, rather than a property of *how the page is typed*, which is a proxy that under-covers.

**The authoring boundary is unchanged; only its trigger moves.** ADR-0025's portability test still decides *which symbols* become capabilities (every export, plus internals general-purpose enough that the fix for a duplicate is "export this one"), and `purpose` is still authored in searcher's terms. What changes is that this test now runs on every code-documenting page, not only Module pages.

**A Capability is deduplicated by its symbol Reference (`path#symbol`).** Widening authoring means the same reusable function can be cited — and described — by more than one page (a Flow and an Overview both touching `computeCartValue`). **Capability search returns each `path#symbol` at most once.** When two pages author the same symbol, the search layer keeps a single hit deterministically (highest score, then owning page slug, then symbol) and records the page it came from. Dedup lives at the search/routing-map layer, not in authoring — authors keep describing what their page documents; the index reconciles overlaps. This keeps the indexed population bounded to *distinct reusable symbols* (≈ the codebase's export count), preserving ADR-0025/0016's scale constraint even though authoring now fires on more pages.

## Consequences

- **Prompt change.** The `## Capabilities` section of `buildPagePrompt` (`prompts.ts`) drops "For a **module** page … / Non-module pages omit `capabilities` entirely" in favour of "For **any** page that cites reusable exported or portable-internal functions, author a `capabilities` entry for each." The frontmatter-shape comment loses its "module pages only" qualifier. `buildReformatPrompt` continues to *preserve* existing capabilities regardless of type (already true — the shared `frontmatterShapeSection` carries them).
- **Search-layer dedup.** `searchCapabilities` / `capabilitySearchHits` collapse candidates by `path#symbol` before returning, with the deterministic tie-break above. Net-new, small; no change to the frontmatter shape, the drift pipeline, or the tool contract.
- **"The Module page gains a job" generalizes.** ADR-0025 gave the reuse-surface job to Module pages; it now belongs to any code-documenting page. Thinness is still preserved the same way — by scoping to *reusable* capabilities, not all methods — and a page that documents no reusable functions gains no job.
- **No data-model or migration change.** `capabilities[]` frontmatter, `CapabilitySchema`, `ROUTING_MAP_VERSION`, and the `capability_search` I/O are all as ADR-0025 left them. Pages authored under the old gate remain valid; they simply gain capabilities when regenerated under the new prompt.

## Considered and rejected

- **Keep the Module-only gate; make the typing pass emit more Module pages.** Rejected: page type is a reader-facing navigational choice, and bending the taxonomy so that function-rich files are forced to type `module` distorts navigation to serve one feature — and still strands reusable functions that legitimately belong on a Flow or Overview page. The gate is the wrong axis; fix the axis, not the type distribution.
- **Author capabilities on every page unconditionally.** Not needed and noisier: the "cites reusable functions" condition already excludes glossaries and pure overviews without a special case, and asking a page with no function citations to reason about capabilities wastes prompt budget.
- **Allow the same symbol to appear as multiple capabilities (one per authoring page).** Rejected: it pollutes search with near-duplicate hits for one function and pushes the "which one do I reuse?" decision back onto the caller — the opposite of the feature's purpose. Dedup by `path#symbol` yields one answer per capability.
- **Merge the divergent `purpose` prose when two pages describe the same symbol.** Deferred: concatenating or LLM-merging descriptions is a recall refinement with real cost; deterministic single-pick is sufficient for v1, consistent with ADR-0025's "lexical-over-authored-prose is enough because the synonyms were authored in."

## Costs accepted

- **Authoring work spreads across page types.** More pages now evaluate their citations for reusability. The *indexed* population is unchanged (dedup bounds it to distinct symbols); the incremental cost is per-page prompt reasoning, paid only by pages that actually cite reusable functions.
- **A better-phrased description can lose to the dedup tie-break.** When two pages describe the same symbol, search shows one; the deterministic pick may not be the clearest prose. Accepted for v1 — both are searcher's-terms intent-prose, and the merge upgrade is available later if word-matching proves to miss.
- **Retrieval, not enforcement** — inherited unchanged from ADR-0025.
