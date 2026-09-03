# The import graph is a Live endpoint read surface

> **Relates to [ADR-0022](0022-bootstrap-structure-from-code-graph.md) (amends "the code-graph is a transient structural input": it has been a live, shared input since COD-197 made one acquisition Module canonical for Coverage and Planning; this ADR makes it readable, not different), [ADR-0016](0016-knowledge-graph-view-is-page-centric.md) (unchanged — code is still never a node in the view; this is the Live-endpoint retrieval that ADR scoped *out* of the view and *into* the endpoint), [ADR-0020](0020-live-agent-endpoint-is-a-stdio-mcp-server.md) (two more read operations over the shared domain layer), [ADR-0024](0024-selective-reuse-from-graphify.md) (file-level only; symbol-level extraction stays deferred).**

Measured on the dogfood wiki, an agent asking "who depends on this file" or "what does this repo lean on" had no wiki answer and went to grep — which is the right tool for a symbol and the wrong one for a dependency shape (fan-in across a monorepo is dozens of greps, and no grep says which pages constrain the importers). CodeWiki already builds exactly this graph — the file-level import graph — for the bootstrap partition, the Gap list ranking and Planning slices, persists it under the wiki dir, and reuses it per repository state. It was simply not exposed to the caller the Live endpoint exists for.

## Decision

**Two read operations over the existing import-graph snapshot: the repository overview and one file's neighborhood.** `get_code_graph` returns the graph's size, its load-bearing files (the `rankLoadBearing` ranking the Gap list already orders by, barrels excluded) and its shortest import cycles. `get_file_imports` returns a file's importers and imports with edge weights, the cycles it is a member of, and — for the file *and every neighbor* — the pages citing it from the Routing map's reverse index. Both read the snapshot `loadImportGraph` builds for every other consumer (COD-197), so what an agent is told about a file's degree can never disagree with the Gap list that ranks it.

**The join to pages is the point, not the edges.** ADR-0016 argued that a denser code graph encodes no rule — the rule lives in Flow prose — and put "I'm touching this file, which pages cover it" on the Live endpoint. `get_source` answers that for one file. An edit's blast radius is the *importers*, and their constraints live on *their* pages; joining each neighbor to its citing pages is the retrieval step that turns an import edge into the prose that governs the change. The neighborhood is one call because the alternative is a `get_source` per importer.

**File-level, and honest about what is not a node.** The graph's nodes are what `isGraphNodePath` admits: tracked source files in a supported language, minus the policy exclusions ADR-0022 made load-bearing (tests, configs, generated and vendored code). A request for anything else is a caller-facing error that says which side of the policy the path fell on — never an empty neighborhood, which would read as "nothing depends on this". Symbol-level edges are not approximated: that is the roadmap question ADR-0024 defers, and a file-level answer labelled as such is more useful than a symbol-level guess.

**Bounded, like every other read.** Neighbors are capped per direction with a truncation flag and a full degree count; each neighbor carries at most five citing pages plus the total (a hub neighbor is cited by a dozen pages and would otherwise dominate every neighborhood it appears in — the subject file keeps its full list); cycles for one file come from a bounded repo-wide enumeration (the walk de-duplicates rotations by starting at each cycle's smallest member, so it cannot start from an arbitrary file) and the flag says when that pool itself was capped.

## Consequences

- `operations.ts` gains `codeGraphOp` and `fileImportsOp`; the read-tools register `get_code_graph` and `get_file_imports`; both survive the read-only gate. The pure core is `code-graph/neighborhood.ts`.
- CONTEXT.md gains **Import graph** as a term and the **Live endpoint** entry lists the reads. ADR-0022's "transient" framing is amended here rather than rewritten.
- A cold call on a large repository pays the graph walk once (then the persisted artifact and process LRU serve it), the same cost the first Coverage view pays.
- The MCP bundle already carried the tree-sitter import extractor for `get_coverage`; no new externals.

## Considered and rejected

- **One tool with an optional `path`.** Two output shapes under one declared schema means every field optional, which is a worse contract for the caller than two names.
- **Exposing the persisted `.clusters.json` Areas per file.** The artifact is an audit trail (ADR-0022); Area membership an agent should trust is the Area page's own citations, already served by `get_source`'s `citedBy` and the Routing map. Duplicating it from the artifact reintroduces the two-opinions problem.
- **A symbol-level "who calls this" read.** Wanted, and the honest answer today is that the extractor does not exist (ADR-0024). Shipping a file-level tool under a call-graph name would teach agents to trust an edge that is not there.
- **Leaving it to grep.** Right for a symbol, wrong for a shape: the dependency picture across a monorepo is many greps and no prose, which is the measured failure this ADR starts from.
