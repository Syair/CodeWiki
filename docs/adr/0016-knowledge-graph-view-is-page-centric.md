# The knowledge graph view is page-centric, not a code index

> **Superseded by [ADR-0072](0072-the-knowledge-graph-view-is-removed.md):** the Knowledge graph view was removed on 2026-11-14.

> **Amended by [ADR-0051](0051-knowledge-graph-view-is-a-structure-diagnostic.md):** the "co-equal comprehension+navigation" charter below is retired — the view's job is now diagnostic (surfacing Graph findings), with exploration surviving only as incidental chrome. The page-centric node decision this ADR makes is unchanged.

The "Knowledge graph view" renders the **Page graph** as a force-directed picture so a human can see the codebase's shape — clusters, dominant Flows, orphans — at a glance (CONTEXT.md "Page graph"). The open question was what a **node** is: only Pages, or Pages *plus* every code file (gortex-style, so an agent could traverse code→page→code to avoid missing files or duplicating methods). We choose **page-centric**: nodes are Pages; code appears only as **reference targets** and **reverse-index keys**, never as a first-class universe of file nodes.

**Nodes are Pages; code is a reference target, not a node.** The graph models the wiki's shape, not the repo's file tree. Every node is therefore a navigable destination — clicking it opens a Page — which keeps the view usable as the co-equal navigation surface it is meant to be (full-canvas route, ADR-0005 amendment). Code files surface in two scoped, derived ways: as the endpoints of a page's `references[]`, and as keys of the **Reverse index** (`byFile`). Neither requires a code node in the global layout.

**We rejected a bipartite / full code-index graph (the gortex model).** Indexing every code file as a node was considered and rejected on two grounds. First, *scale destroys the job*: a real repo has thousands of files; even restricted to cited files that is hundreds of mostly degree-1 leaves, which buries the few-dozen-node Page shape the view exists to show. Second, and decisive, *node density does not fix the problem it was proposed to fix.* The motivating failure — an agent adds a fetch in a child while the parent already fetches, instead of passing the data down — is not a code-*discovery* failure (an LSP can already find the parent). It is a *relationship-comprehension* failure: nothing told the agent "data flows down; children must not refetch." That rule lives in **Flow prose**, not in any edge. A denser code graph adds nodes and edges but still encodes no rule, so it would not have prevented the bug. CodeWiki's differentiator is the human mental-model layer *above* a code index, not a second, worse code index — the agent already has grep/LSP for raw code.

**Agent duplicate-prevention is a retrieval + coverage problem, served elsewhere.** The win comes from (1) a Flow that states the rule and (2) the agent retrieving it at edit time via a **Reverse-index** lookup ("I'm touching `ChildWidget.tsx` → which pages cover this area?"). Retrieval is owned by the **Live agent endpoint** project; the **Routing map** (ADR-0013) is already the offline contract that carries the reverse index. The *undocumented* case ("does a util like this already exist anywhere?") is precisely where prose gives nothing and the agent's own grep is the right tool, so we do not chase it. This ADR scopes those concerns *out* of the view.

We accept these costs:

- **No literal docs-over-code overlay in the global view.** You cannot see "all 2,000 files and which pages cover them" as one picture. That is served by the existing **Reverse index** surfaces and, on demand, by a focused **code neighborhood** (select one code file → reveal it as a transient node with edges to the pages that cite it). Code nodes appear scoped to a query, never globally.
- **Coverage of undocumented code is out of scope here.** Surfacing "this area has no page" is left to a separate, cheap **coverage-gap signal** (diff repo files against cited files — no symbol graph), per ADR-0014's "detect coverage gaps."

Considered and rejected:

- **Bipartite global graph (Pages + every cited code file).** Buries the Page shape under file leaves and breaks click-to-navigate (a code node is not a wiki destination). Rejected.
- **Full code/symbol index (gortex model).** A large new subsystem that duplicates the agent's own grep/LSP and still does not encode the workflow rules that are CodeWiki's actual value. Rejected.
