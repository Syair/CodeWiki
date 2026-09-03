# Reuse from graphify by reimplementing selectively, not by depending on it or porting its code

> **Amended (2026-09-03).** The **inline intent markers** borrow below (`NOTE`/`WHY`/`HACK`, [#29](https://github.com/Syair/CodeWiki/issues/29)) was not adopted: its scanner (`src/lib/wiki/code-graph/intent-markers.ts`) was never wired into any authoring or graph path and has been removed. Every other borrow in the list stands.

> **Relates to [ADR-0022](0022-bootstrap-structure-from-code-graph.md), [ADR-0016](0016-knowledge-graph-view-is-page-centric.md), [ADR-0018](0018-page-relatedness-adamic-adar-source-overlap.md).** We evaluated [graphify](https://github.com/safishamsi/graphify) (MIT — Copyright (c) 2026 Safi Shamsi) — a Python "code → knowledge graph" tool with a large, active community — to see whether we should reuse it. This ADR records the comparison and the decision: graphify and CodeWiki share a real core (build a repo graph → community-detect → emit a markdown wiki), but the overlap is small, standard, and cross-runtime. We take a handful of its *ideas* and reimplement them natively; we do **not** take a dependency on it, port its code, or adopt its wiki generator.

## What graphify is, versus what we are

| Dimension | graphify | CodeWiki |
| --- | --- | --- |
| Runtime | Python CLI / AI-assistant skill | TypeScript / Next.js web app |
| Graph source | tree-sitter, symbol-level, 25–36 languages, local | import edges, file-level ([ADR-0022](0022-bootstrap-structure-from-code-graph.md)) |
| Clustering | Leiden (graspologic), Louvain fallback, seeded `42` | Louvain (`graphology-communities-louvain`), seeded (`mulberry32`) |
| Oversized clusters | recursively splits communities > 25% of the graph | only merges *up*; never splits a giant Area |
| Wiki output | deterministic plain markdown, **no LLM** | LLM-authored **MDX**, persisted across regens ([ADR-0004](0004-pages-stored-as-mdx.md), [ADR-0003](0003-page-persistence-across-regens.md)) |
| Reader graph | code entities are nodes | page-centric; **code is never a node** ([ADR-0016](0016-knowledge-graph-view-is-page-centric.md)) |
| Beyond generation | god nodes, surprising connections, confidence tags | drift detection ([ADR-0002](0002-drift-detection-per-symbol-hash.md)), catch-up ([ADR-0012](0012-monday-catchup-delta-view.md)), demand-driven expansion ([ADR-0014](0014-demand-driven-expansion.md)), Adamic-Adar relatedness ([ADR-0018](0018-page-relatedness-adamic-adar-source-overlap.md)), Sigma view ([ADR-0017](0017-knowledge-graph-view-renders-with-sigma.md)) |

graphify is stronger on **extraction breadth** (symbol-level, many languages); CodeWiki is stronger on the **narrative/agentic** side (LLM pages, drift, persistence). Its wiki generator is philosophically the opposite of ours — deterministic structural markdown vs. authored MDX — so adopting it wholesale would discard our differentiator.

## Decision

**Reimplement specific graphify ideas natively in TypeScript; do not depend on, vendor, or port the Python.** Because the two projects are in different languages, "port" is never a literal copy — it is a re-implementation either way. The reusable substance (a recursive split, a cycle walk, a degree rank, a comment scan) is small and standard; the expensive part is wiring it into our import-graph model, determinism, and existing guardrails — and that part graphify's code cannot give us regardless. So the honest value of graphify here is **validation that the ideas are worth doing**, not reusable code.

Each idea we adopt is filed as its own issue and carries a one-line attribution comment crediting graphify + MIT.

### What we reuse (reimplement on the import graph we already build)

- **Split over-large communities** — [#25](https://github.com/Syair/CodeWiki/issues/25). Our partition ([ADR-0022](0022-bootstrap-structure-from-code-graph.md), `cluster.ts`) only merges up; graphify re-runs clustering on any community over a size fraction. We add a recursive split (re-seeded for determinism) before `mergeTiny`/`capCount`.
- **Import-cycle detection** — [#26](https://github.com/Syair/CodeWiki/issues/26). We have the import edges but never mine cycles; graphify's `find_import_cycles` (length-bounded, rotation-deduped) is a high-value coupling insight for a wiki.
- **Load-bearing files ("god nodes")** — [#27](https://github.com/Syair/CodeWiki/issues/27). `cluster.ts` partitions but never ranks; degree-ranking the import graph tells us which files deserve a page and what the Overview should foreground.
- **Low-cohesion split trigger** — [#28](https://github.com/Syair/CodeWiki/issues/28). Splitting on size alone is blunt; a cohesion score makes the split (from #25) fire on tangled Areas, not just big ones.
- **Inline intent markers** (`NOTE`/`WHY`/`HACK`) — [#29](https://github.com/Syair/CodeWiki/issues/29). The most on-brand borrow: feed documented rationale to the page-authoring agent. For us these are an authoring *signal*, not graph nodes ([ADR-0016](0016-knowledge-graph-view-is-page-centric.md)).

### Already covered — explicitly not reused

- **Orphan/isolated nodes** — we already flag orphans at the more meaningful *page* level (`isOrphan` in `page-graph.ts`).
- **Surprising connections** — our shared-citation / Adamic-Adar overlap layer ([ADR-0018](0018-page-relatedness-adamic-adar-source-overlap.md)) is our version, grounded in real co-citation rather than a composite heuristic.
- **Content-hash caching / incremental** — covered by page persistence ([ADR-0003](0003-page-persistence-across-regens.md)) and demand-driven expansion ([ADR-0014](0014-demand-driven-expansion.md)).
- **"Open questions"** — our drift detection ([ADR-0002](0002-drift-detection-per-symbol-hash.md)) + catch-up review queue ([ADR-0021](0021-review-queue-for-autonomous-growth.md)) are the same "what needs attention" surface, and richer.

### Deferred and strategic — not reused now

- **Edge confidence levels** (`EXTRACTED`/`INFERRED`/`AMBIGUOUS`) — a taxonomy whose assignment logic assumes symbol-level call graphs; far less meaningful for file-level import edges. Revisit if extraction goes symbol-level.
- **minhash dedup** — investigate against our existing incremental model ([ADR-0003](0003-page-persistence-across-regens.md)/[ADR-0014](0014-demand-driven-expansion.md)) before adding anything; likely redundant.
- **Symbol-level multi-language extraction** — graphify's real moat and our biggest capability gap. A roadmap question (do we want sub-file granularity? cf. [ADR-0019](0019-symbol-level-source-overlap.md)), not a reuse.
- **DB schema + infra in the graph; media transcription; NL query/path/explain; git-hook auto-refresh** — out of scope or separate product bets.

## License

graphify is **MIT** — we may use, modify, and reimplement freely. The only obligation is to reproduce the copyright + permission notice in any **copy or substantial portion** of *their* source we ship. Because we reimplement natively rather than copy files, that obligation is not triggered; we nonetheless add a one-line attribution comment at each borrowed idea as good practice. Caveats noted for the record: the **"graphify" name/brand** is not MIT-licensed; and a literal port would pull in graphify's transitive deps (graspologic, tree-sitter grammars — mostly permissive, verify per-dep). None of these bind us under the reimplement-natively path.

## Considered and rejected

- **Take a dependency on graphify (shell out to the CLI or import the package).** Rejected: bolts a Python runtime onto a TS/Next.js web app for a small amount of standard graph computation. Heavy cross-runtime coupling, license-clean but not worth it.
- **Port graphify's code literally.** Rejected as a category error: different language, different graph model (symbol-level vs import edges), different clustering library (graspologic Leiden vs graphology Louvain). The reusable logic is small enough that native reimplementation is both cheaper and a better fit.
- **Adopt graphify's wiki generator.** Rejected: its deterministic plain-markdown output is the opposite of our LLM-authored MDX + drift + persistence stack and would throw away our differentiator.
- **Add edge confidence / minhash now.** Rejected for now: the first needs extraction we don't have; the second likely duplicates our incremental model. Deferred, not dropped.

## Costs accepted

- **Reimplementation, not reuse.** We re-derive each borrowed idea in TypeScript and own the tests and determinism. Accepted: the wiring is the real work and is ours either way.
- **No automatic upstream improvements.** Because we don't depend on graphify, its future fixes don't flow to us. Accepted: the borrowed pieces are small and stable.
- **An attribution comment per borrowed idea.** Minor, and the right thing to do.
