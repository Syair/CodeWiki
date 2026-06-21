# Source overlap is symbol-level, via a hierarchical citation-unit model

ADR-0018 shipped **page relatedness** as Adamic-Adar-weighted *source overlap* but accepted one explicit cost: it was **file-level**. Two pages citing *different* symbols in the same big file read as related, because the reverse index (`byFile`) is path-level. In this corpus that cost is large: ~80% of all references are symbol-anchored (`kind: "symbol"`), so the dominant evidence is being thrown away and the "big-file false-positive" is the common case, not a corner. This ADR lifts overlap to **symbol granularity**. It is the work the "Source-state provenance tier" project was repurposed to do, and the foundation COD-19 was waiting on.

It stays a pure derivation over the **Routing map** — no new generation, no page-frontmatter migration. The per-symbol citation data already exists in frontmatter (`kind: "symbol"` references); we surface it into the map.

## The unit of overlap is a *citation unit*, not a file

We generalize "shared file" to a **citation unit** — the atom two pages can share:

- a **symbol** reference contributes `path#symbol`,
- a whole-**file** reference contributes `path`,
- a **lines** reference contributes `path#Lstart-end`.

Overlap is the weighted intersection of two pages' citation units. This is the same Adamic-Adar + cosine-normalization machinery as ADR-0018, re-keyed from paths to units; the scoring math, the breakdown return, the top-k+threshold edge rule, and the inverted-index candidate generation are all unchanged in shape.

## Additive index, not a restructure (routing map v2)

The routing map gains, alongside the untouched `references`/`byFile`:

- per page entry: the page's symbol units and its whole-file citations (enough to drive hierarchical matching),
- `bySymbol`: a reverse index `path#symbol → [page ids]`, the symbol-level twin of `byFile`.

`ROUTING_MAP_VERSION` goes 1 → 2. There is **no data migration**: the map is a derived cache, fully rebuildable from page frontmatter (`writeRoutingMap`), and a version mismatch already makes `loadRoutingMap` return null so the next load rebuilds. We regenerate and re-commit `.codewiki/index.json` as part of this change.

`byFile` stays because the **code neighborhood** (COD-14) and the graph's file-focus depend on it, and because the routing map is the offline contract an external agent reads (ADR-0014) — putting symbol citations *in the map* (not computing them view-side) means symbol-level coverage analysis is available to agents too, not just our two UI surfaces.

We chose this over (a) restructuring the flat `references: string[]` into structured refs — bigger churn and a larger committed diff on every page for no extra signal — and over (b) computing the symbol index view-side from frontmatter — which would keep it out of the agent-facing contract.

## Matching is hierarchical: whole-file subsumes its symbols

Citation units do **not** match purely identically. The rule:

- **symbol ↔ symbol**: match only when identical (`a.ts#x` ≠ `a.ts#y`). This is what kills the false-positive — two pages citing different symbols in one file no longer overlap.
- **file ↔ symbol**: a whole-`file` citation of `a.ts` **subsumes** every `a.ts#*` symbol unit. A high-level page citing the whole file *should* relate to a detail page citing one of its symbols (the overview→detail relationship), so this recall is kept deliberately.
- **lines**: their own units, subsumed by a whole-file citation of the same path, but **not** matched against symbol units (we don't resolve a line range to its enclosing symbol at index time).

Strict identity-only matching was rejected: with 64 whole-file references in the corpus it would silently drop legitimate overview→detail relationships. Keeping file-level overlap *as well* (additive) was rejected the other way: it barely dents the false-positive, since the two different-symbol pages still share the file.

## Weighting uses *effective* degree

Adamic-Adar weights a shared unit by `1/ln(degree)`, degree = how many pages cite it. Under hierarchical matching the degree of a symbol unit counts **explicit citers plus whole-file citers** of its path — its *effective* degree. If a whole-file citation is good enough to *create* overlap on a symbol (above), it must also *count* toward that symbol's commonness; otherwise a rare-looking symbol inside a file everyone cites whole gets over-weighted, reintroducing a softer false-positive. Matching and weighting must agree. The existing hub cap applies to the effective degree.

## Both surfaces sharpen; the explanation gets finer

The change lands in the shared `relevance.ts` core, so its two consumers — the graph's shared-citation edge layer (COD-12) and the reader's related-pages rail (COD-18) — both go symbol-level from one change. The breakdown field `sharedFiles` becomes `sharedUnits`; explanations show shared **symbols** ("shares `scorePair`") with a file-name fallback for whole-file/lines units. The displayed reason now matches the actual signal instead of being coarser than it.

## Scope and non-goals

- **Drift is untouched.** Drift detection is already symbol-precise via captured `body_hash`/`signature_hash` (ADR-0002); this project is overlap-only. The new `bySymbol` index *enables* future symbol-level drift queries ("all pages citing this symbol") but does not change drift now.
- **Symbol identity is `path#symbol`.** Name ambiguity within a file (overloads, same-named methods on different classes) collapses to one unit. Accepted for v1 — co-citing the same name in the same file is still a reasonable relatedness signal, and tree-sitter resolution already keys by name.
- **Constants stay hand-tuned** (`LINK_BONUS`, top-k, thresholds, hub cap), as in ADR-0018 — documented and tunable, not learned.

## Consequences

- Page relatedness becomes symbol-precise; the big-file false-positive named in ADR-0018 is resolved for symbol references and reduced (via subsumption + effective degree) for the mixed file/symbol case.
- The committed `index.json` grows by a symbol-level reverse index — bounded by the number of distinct cited symbols, the same order as references.
- ADR-0018 stands; its "file-level only in v1 / symbol-level deferred" accepted-cost is **superseded** by this ADR.
