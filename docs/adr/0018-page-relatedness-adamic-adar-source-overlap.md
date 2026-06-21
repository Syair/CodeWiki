# Page relatedness is Adamic-Adar-weighted source overlap, not a four-signal model

CodeWiki needs a **page→page relatedness** score: to draw the knowledge graph's shared-citation edge layer (COD-12) and to rank a page's related pages. The reference design (from nashsu/llm_wiki) was a four-signal model — direct links + shared citations + Adamic-Adar + type affinity. We adopt a **smaller, interpretable model**: two signals — direct cross-links and **Adamic-Adar-weighted, cosine-normalized source overlap** — folding Adamic-Adar *into* overlap and dropping type affinity. It is a pure derivation over the **Routing map**; no new generation, no schema change.

**The model is page→page; query-based find-related stays separate.** Every signal here (links, citations, type) is anchored on a *source page*; a free-text **Selection** has none of them. So the core is `relatedPages(map, pageId)`, and the existing query→page `findRelated` (text-token overlap against page titles) is left alone. Two inputs, two functions, one shared signal library. Conflating them would force the four signals onto a query that can't carry them.

**Adamic-Adar is the *weighting* of source overlap, not a fourth signal.** Plain shared-citation count over-rewards **hub files** (everything cites `index.ts`/`types.ts`, so everything looks related). Computing Adamic-Adar over the **page↔file bipartite graph** weights each shared file by `1/log(pages_citing_it)`, so sharing a rarely-cited file dominates sharing a hub file. We then **cosine-normalize** by the two pages' citation breadth (`overlap / sqrt(|files_A|·|files_B|)`) so a page citing 50 files doesn't over-relate to everyone. The result is bounded, comparable across pairs, and self-explaining ("shares `retry.ts`, `queue.ts`"). Adamic-Adar over the *cross-link* graph (the brief's reading) was rejected: that graph is sparse, the same reason Louvain clustering is deferred (ADR-0017 / COD-13).

**Type affinity is dropped.** "Same type ⇒ more related" is often backwards for this product: the most valuable relation is frequently **cross-type** — a Flow and the Module whose code it narrates, an Overview and its Flows. A same-type boost would bury exactly those links. We could not name a case where it produces wanted behavior, so it is out.

**Return a breakdown, not just a number.** `relatedPages` yields `{ pageId, overlapScore, sharedFiles[], linked }` plus a convenience blended `score = overlapScore + LINK_BONUS·linked` with a single documented constant. Consumers pick: the **graph** uses the pure `overlapScore` (cross-links are already drawn as the authored layer), the **ranked list / find-related blend** uses `score`. No learned weights — we have no training data; this is an honest, tunable heuristic.

**Graph edges: top-k + threshold, excluding already-linked pairs.** The shared-citation layer (COD-12) draws, per page, its top-k overlaps (k≈3–5) above a minimum score, undirected and de-duplicated, **excluding pairs already joined by a cross-link** — so the layer surfaces only "related but *un*linked" kinship (a consolidation/coverage hint), complementing the authored edges instead of doubling them. The `relatedPages` *list* keeps linked pages (different consumer, different rule).

**Computed on demand via an inverted index.** Pure `relevance.ts` over the **Routing map** (`references` + `byFile`). Candidates for a page are only the pages co-citing one of its files (via `byFile`), never all pairs — with **hub files above a citation-count cap skipped** during candidate generation (Adamic-Adar already near-zeros them, so they add O(n²) cost for ~no score). Computed server-side at view time for the graph route, matching ADR-0016's "don't materialise into the map" stance; nothing is persisted.

We accept these costs:

- **File-level only in v1.** Two pages citing *different* symbols in the same big file read as related. References carry symbols, but the reverse index is path-level; symbol-level overlap needs a routing-map schema change and is deferred. Adamic-Adar blunts the failure mode (big files are widely cited → down-weighted).
- **Hand-tuned constants** (`LINK_BONUS`, top-k, thresholds, hub cap) with no ground truth — documented and tunable, not learned.

Considered and rejected:

- **The full four-signal model.** Adamic-Adar is subsumed into overlap weighting; type affinity is dropped as likely counterproductive. Fewer knobs, fully interpretable.
- **Adamic-Adar over the cross-link graph.** Too sparse to be informative.
- **Raw (un-normalized) overlap.** Broad pages dominate; cosine normalization fixes it.
- **Materialising relatedness/edges into `index.json`.** Offline-agent concern, out of scope here; kept a pure on-demand derivation.
