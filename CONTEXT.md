# CodeWiki

A web app that generates and maintains a Notion-style wiki for a local codebase, with citations back to code that stay accurate as the code drifts. The goal is to let a human retain the mental model of a codebase where most of the code is now being written by AI agents.

## Language

### Page types

**Page**:
An MDX file in the **WikiTarget**'s wiki dir representing one unit of the user's mental model of the codebase. The body is mostly markdown prose; JSX is reserved for a fixed, small set of structural primitives (see _Component_). Authored by the chosen Agent (see _Agent_), owned by the user, and version-controlled in one of two deployment shapes, derived from git and never configured. In the **In-repo shape**, the single-user default, the wiki dir travels in the documented repo's own commits; CodeWiki's own `.codewiki/` is its worked example. A **Wiki repository**, the team shape, is a git repository of its own: code and Pages change in separate commits, in separate histories, and no single commit edits both, which is what makes wiki change independently reviewable. In either shape every sha a Page carries (`generated_at_sha`, `verified_at_sha`, and each Reference's **Location commit**, `located_at`) names a commit in the *code* repo, never in the wiki's own. CodeWiki alone stamps them, each new stamp 12 hex characters, and stamps a Location commit only in a **Wiki repository**.
_Avoid_: Doc, article, entry, note; "committed alongside the code" (that is one deployment, not the model)

**Component**:
A typed React primitive available inside MDX pages. The vocabulary is intentionally small and stable: `<AtAGlance>`, `<Citation>`, `<CrossLink>`, `<DataShape>`, `<Mermaid>`, `<Step>`/`<StepList>`, `<Screenshot>`/`<ScreenshotAnnotation>`, `<CodeEmbed>`, `<Note>`, `<Tabs>`/`<Tab>`, and `<WorkedExample>`. `<Tab>` and `<ScreenshotAnnotation>` are child elements only — they carry no meaning outside their `<Tabs>` or `<Screenshot>` parent, and validation counts them in the same locked list (`component-vocabulary.ts`). An attribute's value is literal data: a quoted string, or a number, an array, a plain object or a template literal with no `${…}` written in braces. The Page compile reads it from the syntax tree and never evaluates it, and refuses anything else in braces (`expression-gate.ts`), so a Page holds no code. `<StateChart>` is in that list like any other: the authoring guide teaches it to an **Agent** and to a **Direct authoring** caller, because every **Publication** intent judges the **State chart**s in the bytes it writes. Adding a new component is a deliberate design decision because each one becomes part of the page format every existing page must keep working with.
_Avoid_: Block, widget, primitive (as nouns for these specifically)

**Page graph**:
The full set of pages plus their *link* relationships — cross-links between pages and references from pages to code. Many-to-many: pages link to each other freely. Distinct from the **Navigation forest**, a separate tree-shaped overlay for sidebar placement; a page's position in the link graph and in the forest are independent.
_Avoid_: Wiki tree, doc tree (the link graph is not the navigation tree)

**Flow**:
A page type. Cross-cutting narrative explaining how a behavior unfolds across the codebase (e.g., "Login flow", "Request lifecycle", "Data pipeline"). Highest-priority page type — this is where the mental model lives.
_Avoid_: Concept, sequence, walkthrough

**Overview**:
A page type. Single root page describing what the codebase is at a glance.

**Module**:
A page type. Reference page anchored to a directory or package. Lists exports and links to the Flows that touch this code. Intentionally thin — Modules are navigational, not narrative.
_Avoid_: Package page, folder doc

**Glossary** (as a page type):
A page type. Defines key domain terms specific to *the user's* codebase. Distinct from this file, which is CodeWiki's own glossary.

### Page identity & hierarchy

**Page id**:
An immutable identifier stamped into a page's frontmatter at creation, which cross-links and reader routes resolve against — so a page keeps its identity and inbound links when it is moved, re-parented, or retitled. Reader URLs are hybrid `/wiki/<current-title-slug>--<id>` permalinks: the title portion is descriptive and canonicalized on read; the id resolves identity. The page's `slug` is its stable flat filename key, not its public permalink.
_Avoid_: slug-as-identity, title-as-identity, URL-slug-as-storage-key

**Sub-page**:
A Page whose **Parent** is another Page; a full Page in every other respect (own id, references, drift state) — "sub" describes only its position in the forest.
_Avoid_: Section, child doc, nested note

**Root**:
A Page with no **Parent**. Once a wiki is large enough to warrant grouping, its roots are its **Category** pages; every otherwise-root Page is filed directly under one. A small wiki leaves its short top-level Page list flat. Not a single mandatory top.
_Avoid_: Home, index

**Role** (structural axis):
A page's *job* in the **Navigation forest** — `category`, `area`, or `content` (the default) — orthogonal to its **Type** (the reading lens). Navigation and **Coverage** constraints key off role; **Type** drives nothing structural. Retires the old overload where an `overview` **Type** secretly also meant "**Area** root." Stamped in code at write time, never chosen by the **Agent** — like **Parent**.
_Avoid_: Tier, level, depth (role is a job, not a position — the forest already carries depth via **Parent**)

**Category** (a **Role**):
The bounded top tier of the **Navigation forest**: a **reference-less grouping Page** that groups every otherwise-top-level **Page** by meaning, including both **Area**s and `content` Pages. A full Page in every structural respect (own **Page id**, visitable, cross-linkable) but carrying *no* **Reference**s, so **Coverage** — which joins on `references:` — never sees it and it can never claim to cover code. The one structural boundary that is *not* mechanical: it is **Agent**-drawn for reader legibility, licensed because it makes no coverage claim ("mechanical where it accounts, semantic where it only navigates") — grouped by meaning, not by import topology. Owned by **Consolidation**: seeded at bootstrap and rebalanced whenever the top-level Page set changes, kept to a small band by gated split/merge, with its **Page id** preserved across regrouping by Page-membership overlap. Its body is a mechanical child-Page index plus a short authored intro that Consolidation regenerates when membership changes — a category's freshness is *membership* drift, since reference-based **Drift** never fires on a page with no References. Categories do not nest (single tier).
_Avoid_: Section, folder, super-Area, hub (a hub is an existing page an orphan re-parents under, not a grouping tier)

**Area** (a **Role**):
A page with `role: area` born from the bootstrap partition: one Louvain community of the code-graph, which the chosen **Agent** names and overviews but does not draw the boundaries of. It is one kind of direct **Category** child once categorization is active (and a freshly-born Area sits at root until the next categorization pass). Its overview page carries mechanically-stamped references to the community's whole file set — the record from which Round-2 scoping and **Coverage**'s per-Area rollups both recover `area → files`.
_Avoid_: Cluster, community (those name the partition input, not the page), section

**Navigation forest**:
The tree-shaped sidebar overlay — multiple Roots, each Page reachable by exactly one path — that replaces the type-grouped sidebar. **Type** (flow/overview/module/glossary) survives as page metadata (drift sorting, outline bias) but no longer drives navigation.
_Avoid_: Page hierarchy (ambiguous with the link graph)

### Citation model

**Reference**:
A citation from a Page to a specific piece of code. Symbol-anchored when possible (e.g., a named function or class in a specific file); line-range fallback only when no enclosing symbol exists (config blocks, top-level constants, prose comments). Resolved against the current source at view time via tree-sitter.
_Avoid_: Link, pointer, citation

**Forward index**:
Page → code. A page's `references:` list lets the reader open any cited symbol inline.

**Reverse index**:
Code → pages-that-document-it. Computed by inverting all pages' `references:` lists; materialized into the **Routing map** at two granularities — `byFile` (file path → pages) and `bySymbol` (`path#symbol` → pages). Lets a reader land on a code file *or symbol* and discover the wiki pages that cover it.

**Source window**:
The bounded slice of *current* source that a **Reference** opens onto — symbol-anchored when the Reference names a symbol (a fixed window around the line where the symbol resolves), explicit when it carries a line range, whole-file otherwise; always subject to hard byte/line caps with truncation that is never silent. Resolved at view time against the **WikiTarget**'s source root. Served to the human reader through the citation modal, and to an external **Agent** through the **Live endpoint**'s `get_source` read — which returns the window alongside its **Reverse index** `citedBy`, so the caller lands on the pages covering that code.
_Avoid_: Snippet, excerpt, preview

**Citation unit**:
The atom two pages can *share* for **Source overlap**: a symbol **Reference** contributes `path#symbol`, a whole-file Reference contributes `path`, a line-range Reference contributes `path#Lstart-end`. Overlap is the weighted intersection of two pages' citation units. Matching is **hierarchical**: identical symbols match; a whole-`file` citation *subsumes* every symbol unit of that file (the overview→detail relationship); line ranges are their own units.
_Avoid_: Token, granule

**Source overlap**:
Two pages are *related* when they cite the same code, even if neither cross-links the other — derived for free from the **Reverse index**. The shared atom is a **Citation unit** (symbol-level, with a file-level fallback). The strength is **Adamic-Adar-weighted**: a shared unit counts more the *fewer* pages cite it (sharing a rarely-cited symbol is strong evidence; sharing a hub everything cites is near-noise) — weighted by *effective* degree, where a whole-file citer also counts toward its symbols' commonness — and the total is cosine-normalized for citation breadth. The basis of **Page relatedness**; not the same as a **Reference** (a citation to code) or a cross-link (an authored page→page link).
_Avoid_: Co-citation, similarity (as the canonical noun)

**Page relatedness**:
A page→page relevance score combining two signals — direct cross-links and **Source overlap** — used to rank a page's related pages and to draw the graph's shared-citation edge layer. Page-anchored (needs a source page), distinct from query-based *find related* (which ranks pages by text match against a **Selection**). Symbol-level: scored over **Citation units**, so two pages citing different symbols of the same file are not falsely related.
_Avoid_: Relevance (ambiguous with text search), recommendation

**Routing map**:
A committed, derived index (`.codewiki/index.json`) of the whole wiki — each page's id, title, path, parent, type, one-line purpose, referenced code paths, and **Capability** entries with their drift hashes — regenerated on every structural change and rebuildable from page frontmatter at any time. The pages stay the source of truth; the map is a cache that materializes the **Reverse index**, the search index, and the **Capability** layer into one artifact, and is the offline contract an external **Agent** reads to navigate the forest and find reusable code. Its bytes are a deterministic function of the committed Page bytes: code point order, LF, and no absolute path, stat time or corpus digest. It is rewritten only when those bytes change, and sorted order confines a wiki PR's diff to the neighborhood of the entries it changed. Two PRs still conflict in it when they change the same Page's entry or the reverse-index entry of the same file or symbol, or when their new entries sort into the same place: two new Pages whose slugs fall between the same neighbors or both after the last one, or newly cited files and symbols that land between the same two keys. The conflict is confined to `index.json`, and a rebuild resolves it. Whether the file on disk still matches the Pages is decided by a machine-local key under `.cache/`, never by the file itself. **Never hand-merge it**: resolve the `.mdx` files, then rebuild. Until a rebuild command exists, the next CodeWiki write (or any reader that persists the map) rebuilds it. What is and isn't covered is never read from the map — **Coverage** is computed live, because its denominator moves with every code commit. Its live counterpart is the **Live endpoint**.
_Avoid_: Sitemap, manifest, TOC (it is read by agents, not only humans)

**Live endpoint**:
The local process through which an external agent *invokes* CodeWiki operations rather than only reading the static **Routing map**. The live counterpart to the map's offline contract: the map is read, the live endpoint is called. Its write operation is **Direct authoring** — the caller authors a page and the endpoint validates, stamps, and integrates it — honoring **dedup-at-source** (a page for already-covered content is turned away toward the existing page) and serializing writes so concurrent authors can't duplicate a page. Its read operations are the **Dedup check** (the duplicate-page precheck), the **Gap list** (**Coverage**'s ranked worklist), query-based *find related*, body search, **Capability search** — "does something already do X?" — answered over the **Capability** layer of the **Routing map**, and the **Import graph** reads (a file's importers and imports joined to the pages citing them; the repository's load-bearing files and import cycles). It does not perform **Expansion**: the caller is itself an agent, so CodeWiki never spawns a nested **Agent** on its behalf. Operates on the codebase it is pointed at, never the desktop app's current project. It holds the direct authority of the Agent that spawns it, or runs as an **Unattended run**, which creates Pages but never updates or Revalidates one, save for `repair_crosslink`'s link fixes, which carry the Page's evidence unchanged.
_Avoid_: API, server, MCP, HTTP (these name how it is realized; the domain term is the live endpoint)

### Reuse

**Capability**:
An authored, reusable unit of behavior — a function another **Module** could legitimately call — carrying an *intent-prose* description (what it does, in the words a searcher would actually type) and a **reuse status** (`exported` or `internal`). Reuse-worthiness is the **Agent**'s judgment at authoring time: export is the common *signal*, portability is the real *test* — a general-purpose `internal` function is a Capability, while an export welded to one component's local state need not be foregrounded as one. Authored during generation onto the frontmatter of any **Page** that cites the function — not only **Module** pages; page *type* is orthogonal to whether a page documents reusable code — so it is symbol-level *description* without a symbol-level *extractor* (a deliberately deferred cost). Exists to answer a calling Agent's **Capability search** ("does something already do X?") so it exports-and-reuses instead of duplicating; when the match's status is `internal`, the corrective answer is "export this one," not merely "here it is."
_Avoid_: Method, function-map, helper, symbol (the symbol is the tree-sitter anchor; a Capability is the described-reusable-thing that sits on one)

**Capability search**:
The **Live endpoint**'s read-only "does something already do X?" query — an Agent's intent-words matched against the **Capability** layer of the **Routing map**, returning candidate Capabilities with their reuse status and location. Each reusable function appears once even when several pages document it (deduplicated by `path#symbol`). The retrieval counterpart to **Expansion**'s generation: it prevents duplicate logic the way dedup-at-source prevents duplicate pages. Distinct from query-based *find related* (which ranks **Pages** by text match against a **Selection**); Capability search ranks *code to reuse*, not pages to read.
_Avoid_: Method search, symbol search, code search (it searches authored intent, not raw code — that is what grep is for)

**Ask**:
The read-only conversational overlay that answers questions no single **Page** answers — an **Agent** retrieves through the shared read operations (`search_wiki`, `get_page`, *find related*), quotes Page bodies verbatim, and lands every answer on **Page id**-validated links; when the wiki cannot answer, Ask says so and offers the miss to the **Gap list** instead of reading source. Strictly synthesis: recall belongs to body search. Grounding is checked server-side (slugs against the **Routing map**, quotes against the body), never trusted from the Agent.
_Avoid_: Chat, chatbot, wiki chat (too generic beside Agent conversations at large), assistant, Q&A

### Targeting

**WikiTarget**:
The pair of directories every read/write resolves against: the **source root** (`cwd` — the codebase being documented, used for git, file-tracing, and Agent runs) and the **wiki dir** (`wikiDir` — where the wiki is written and read). "Which codebase, which wiki dir" is one decision with one shape, resolved once at each request/render boundary and threaded into the wiki layer as explicit values. Two sibling adapters resolve it: the **app** adapter (`resolveAppWikiTarget`) honours the multi-project registry and a project's `outputPath` override and tolerates a not-yet-generated wiki; the **agent** adapter (`resolveAgentWikiTarget`) bypasses the registry and resolves explicit launch configuration — `CODEWIKI_TARGET` plus optional `CODEWIKI_WIKI_DIR`, falling back to in-repo `<cwd>/.codewiki` — then validates the wiki exists (COD-104). An external environment pair is process-scoped, so a differing per-call `cwd` is rejected rather than combining one project's source root with another project's wiki; and a `CODEWIKI_WIKI_DIR` that is `CODEWIKI_TARGET`, or contains it, is refused, as the registry refuses such an `outputPath`. The adapters diverge by design: the registry tracks the human's GUI selection, the wrong thing for a headless Agent working inside some repo. Which deployment shape the pair forms (**In-repo shape** or **Wiki repository**) is derived from git in each operation, never configured or passed.
_Avoid_: project dir, target dir (as the canonical noun for the resolved pair)

**Workspace**:
A named group of projects the user has registered, kept in `~/.codewiki/workspaces.json` beside the registry. It holds a name and a member list and nothing derived: each member keeps its own **WikiTarget**, **Trunk**, **Trunk basis** and **Lag**, and no combined **Routing map**, trunk or version of the whole exists. A member is the registry's canonical project identity. Machine-local and per-user like the registry, never committed and never part of a wiki dir, so two people on one team hold two unrelated sets of workspaces. Its one operation is *workspace search*: body search and **Capability search** run once per member against that member's own WikiTarget, read-only, with results grouped by member and never merged into one ranking, since a score is relative to its own corpus. A member that cannot be read (no longer registered, source root gone, no wiki generated) is a named gap that never fails the others, and removing a project from the registry edits no workspace. Opening a result switches the app's one current project. App only: the **Live endpoint** and the CLI never read it, as they never read the registry.
_Avoid_: Monorepo, system, product (a workspace claims nothing about how its members relate), project group, multi-repo wiki (there is no wiki of the whole)

**In-repo shape**:
The deployment shape in which the wiki dir belongs to the documented code repository's own history: git's top level for the wiki dir is the source root's, no path component down to it is a gitlink, and git does not ignore it. Pages then travel with the code's commits, so a clone holding a Page holds every trunk commit it was stamped on, and an evidence value the clone lacks is proven never to have been on the **Trunk**. The single-user default and the fallback when no wiki dir is configured; CodeWiki's own `.codewiki/` is its worked example. Derived per operation, never declared.
_Avoid_: Embedded wiki; "inside the repo" (lying inside the work tree is not enough: a wiki cloned there, or one git ignores, is a **Wiki repository**)

**Wiki repository**:
The deployment shape of every wiki dir that is not **In-repo**: a git repository of its own, located per clone through `outputPath` or `CODEWIKI_WIKI_DIR`, including one cloned inside the code's work tree, one in a submodule and one the code repository ignores. The team shape. Its commits never touch the code, so a clone's code checkout and wiki checkout move independently, and an evidence value the clone lacks may simply be newer than its last fetch: a stamping write over one waits for a human's **Missing-evidence confirmation**. Its **Wiki policy** records which code repository it documents (`code.root`). When git cannot answer a shape question, the wiki reads as this shape, which proves nothing about an absent value.
_Avoid_: External wiki, docs repo (as this shape's name); output location (that is the setting that points at one)

### Generation

**Agent**:
The repository-aware runtime CodeWiki invokes for generation. A CLI Agent (for example `claude` or `codex`) is discovered on `PATH` and inspects the project from its process `cwd`; an API Agent is a CodeWiki-owned provider adapter with bounded read-only repository tools and server-side credentials. Every invocation carries a **repository-access policy** — `none` (self-contained prompt, no repository evidence), `scoped` (reads restricted to a caller-supplied allowlist), or `full` (the whole tracked universe, the default) — hard-enforced by API adapters and advisory-only for CLI Agents. The model is what the Agent talks to, never a synonym for the Agent.
_Avoid_: Model, provider, LLM (as nouns for this specifically — Agent is the repository-aware execution boundary)

**Agent capacity**:
The one per-project ceiling on concurrent **Agent** invocations (`agents/capacity.ts`), a semaphore with a queue that every lane acquires from — foreground generation and speculative **Scout-ahead** alike — so two independently-bounded lanes can never oversubscribe the same provider. Five calls by default, configured by `CODEWIKI_AGENT_CONCURRENCY`; bulk **Page refresh** keeps its share at least one below that ceiling whenever the ceiling is two or more, so it can never hold every slot; at a ceiling of one it shares the single slot in FIFO turns, re-queuing behind other waiters after every call. A waiter can be abandoned by its own abort signal without disturbing the calls already holding capacity.
_Avoid_: Rate limit (a provider's concern, not this), thread pool, throttle

**Model Setup**:
The `/wiki/models` surface: which **Agent**s this machine can reach — CLI Agents detected on `PATH`, the DeepSeek API Agent when a credential exists — plus the server-side credential entry that makes the API Agent available. Machine-local configuration, never wiki content.
_Avoid_: Settings, model picker (the page configures Agents; the model is what an Agent talks to)

**Decision provider**:
A runtime that evaluates typed questions over evidence CodeWiki supplies, without repository tools or text generation. Separate from an **Agent**. Model Setup configures one machine-local provider/model and independent `off` / `shadow` / `active` modes for Consolidation review, Planning Handoff alias matching, and the Scout context experiment. Consolidation snapshots per review; foreground and speculative Planning snapshot per batch. Shadow preserves the original Agent result or Scout input. Active decisions fall back when uncertain or unavailable; Scout selection can omit only optional purpose summaries, preserving page identities, source scope and required evidence. Structural changes still require the existing review boundary.

**Survey pass**:
The whole-codebase Agent read used by fresh bootstrap and explicit Discovery. Established Coverage and Area planning skip it in favor of deterministic live slices plus bounded Planning Briefs.

**Discovery**:
The one **Planning** intent that is not Coverage-driven (`{ kind: "discovery" }`): a **Survey pass** plus a global **Planning Brief**, asking the **Agent** for genuinely emerging concepts the mechanical **Gap list** cannot see, because they are cross-cutting rather than file-shaped. Requires an established wiki — refused on a fresh one, where bootstrap already surveys everything. It has a second target beside new Pages, the **Feature map** (see **Map proposal**), which only a person starts and which never goes through a new-Page proposal. Its proposals are cached against source, Survey, and prompt identity (`discovery-cache.ts`) so a restart reuses them; explicit Re-propose bypasses that cache.
_Avoid_: Exploration, brainstorm, re-survey (Discovery is a planning intent, not a second Survey)

**Planning Module**:
The lifecycle-aware, review-gated flow that decides which Pages should exist next. A fresh wiki bootstraps its Area/Category structure; an established wiki plans the next live-Coverage workflow-slice batch; explicit Area intent filters that same machinery; Discovery surveys for genuinely emerging concepts. One tagged intent enters one deep Module and every proposal carries its purpose and evidence into generation.
_Avoid_: Outline mode, Plan pages (as the name of a separate whole-project mode)

### Growth & maintenance

**Expansion**:
On-demand growth of the wiki at a specific anchor, producing a **Sub-page** that *deepens* that anchor — triggered by a user **Selection** in the reader, with CodeWiki spawning the chosen **Agent** to generate the page. Additive and autonomous (no review gate), in contrast to the top-down **Planning Module**. Dedup-at-source: an expand for already-covered content returns the existing page instead of creating a duplicate. The external agent's counterpart is **Direct authoring** — same additive growth, but the caller writes the page itself.
_Avoid_: Elaboration, drill-down (as the canonical noun)

**Direct authoring**:
The write flow of the **Live endpoint**: an external agent — one CodeWiki does *not* spawn, already working in the repo with its own context — authors a page's content itself (title, type, body, references, capabilities) and submits it; CodeWiki validates it against the page format, enforces **dedup-at-source** under the write lock, and stamps everything it alone may assert (page id, slug, **Provenance** `direct`, `generated_at_sha`, drift hashes — captured at write time, never taken from the caller). The third growth flow beside **Expansion** (additive, CodeWiki-generates) and **Consolidation** (structural, gated): additive and ungated like Expansion. Content-only on update — re-parenting, merging, and deleting remain **Consolidation**'s alone.
_Avoid_: Submission, contribution, push, write API

**Dedup check**:
The **Live endpoint**'s read-only "would this page duplicate an existing one?" query — the dedup-at-source precheck an external agent runs *before* authoring, so it doesn't spend the work on a page that will be turned away. Advisory only: the authoritative check runs again under the write lock at **Direct authoring** time. Renamed from *coverage check* when **Coverage** claimed the word: this is a concept-level duplicate question, and never was an accounting of covered code.
_Avoid_: Coverage check (former name), expand (its old carrier), existence check

**Selection**:
A range of text a reader highlights in a rendered page, the anchor for the reader's two selection actions — *find related* (read-only retrieval over the **Routing map**) and *expand* (generate a deepening **Sub-page**).
_Avoid_: Highlight, span

**Consolidation**:
The gated reorganization that counters **Expansion** sprawl: it merges duplicate pages, re-parents orphans and mis-filed pages (a direct **Category** child descends only within its own shelf — cross-shelf placement stays rebalance's semantic call), and forms and rebalances the **Category** tier (the "grouping pages" this vocabulary long reserved). The *only* flow in which AI proposes structural change (merge / move / **Category** seed-split-merge / **Refresh Areas**) — the user approves before anything is written, and a merge rewrites inbound id-links before deleting the dissolved page. Triggered by accumulation, or by Coverage partition drift (the Refresh Areas trigger), which also refiles new **Area**s into Categories.
_Avoid_: Cleanup, refactor, regroup (as the canonical noun)

**Category rollup**:
The **Agent**-drawn pass inside **Consolidation** that partitions top-level **Page**s into named **Category** shelves (`category-rollup.ts`) — the counterpart to Round-1 **Area** *naming*, inverted: there the Louvain partition is mechanical and the Agent only names it, here the grouping itself is the Agent's judgment, because reader shelves are semantic rather than topological. Licensed to be agent-drawn precisely because a Category is reference-less and so makes no coverage claim. The Agent sees only Page titles, purposes, and **Role**s — never source — so a rollup cannot smuggle a file into the **Coverage** denominator; its input is a fixed Page set and its output a partition of exactly those Pages into shelves of a bounded band.
_Avoid_: Categorization (the whole gated operation, of which this is the Agent step), bucketing, tagging

**Orphan**:
A `role: content` **Page** with no **Parent** — sitting at root until **Consolidation** re-parents it under the best existing page (its *hub*) or rebalance shelves it under a **Category**. A **Navigation forest** condition only: it says nothing about inbound links (that is **Unlinked**, an independent condition).
_Avoid_: Unlinked (the link-graph condition), unfiled, floating page

**Unlinked**:
A `role: content` **Page** no other page cross-links to — unreachable by traveling the **Page graph**, however well-filed it is in the **Navigation forest**. Only content pages qualify: a **Category** or **Area** is navigation structure whose reachability the forest itself provides, so "no inbound link" says nothing wrong about them. Surfaced as graph health on the drift dashboard, beside dangling links. Independent of **Orphan**: a page can be either, both, or neither.
The code has **not** caught up: `checkPageGraph` in `page-graph.ts` still calls this condition `orphans`/`OrphanPage`, and still exempts pages by `type !== "overview"` rather than by **Role** (the rename and the role rule were decided, then kept as a graph-health follow-up when the knowledge graph view was removed). Read `orphans` there as **Unlinked**.
_Avoid_: Orphan (the forest condition; also this condition's current name in `checkPageGraph`), island (a disconnected cluster, not a single page)

**Refresh Areas**:
The Coverage-triggered **Consolidation** operation that re-clusters files into **Area**s when a rising **Unmapped** count signals the bootstrap partition has drifted. Boundaries stay mechanical (Louvain / import-edge-weight assignment, never agent-drawn); the default *assign* mode places new files into existing Areas without touching any Area identity, while opt-in *re-cluster* mode re-partitions and matches new communities to existing overviews by claimed-file overlap so persisting Areas keep their **Page id**. Editing an Area's jurisdiction *is* rewriting its overview's stamped `references:` — the record **Coverage** and Round-2 scoping already read. Every structural change is reviewed and approved before any write; the result hands newly-**Mapped** files off to the **Gap list** and Area planning, which document them.
_Avoid_: Re-cluster (names one mode, not the operation), re-bootstrap, repartition

**Publication**:
The single flow by which any draft or edit becomes an accepted **Page**, whichever growth or maintenance flow produced it. CodeWiki — never the caller — decides the **Freshness anchor** (on the **Tracking ref**'s first-parent line), stamps identity, **Provenance**, and drift evidence, applies the write intent's capture strictness, renderability gate and authoring rules, and integrates the result through the one wiki transaction (prior re-checks, writes before removals, one Routing map rebuild), which a single write, a batch and a structural commit each drive. Every stamping write is judged by **Monotone capture** against the Page on disk, as the writer read it under the wiki lock, never against the candidate it is about to write, and the transaction re-checks those bytes before it writes. Every write names its caller's authority (human, direct or an **Unattended run**), which is per-call data: what it permits derives inside the flow and fails closed. Intents are a **closed set**: each fully determines its policies, a new policy combination is a new named intent, and no call site may override one — that closure is what makes "CodeWiki stamps identity, provenance, and drift evidence itself" structural rather than a convention each writer re-implements.
_Avoid_: save, write, persist (as the canonical noun — those name transactions, not the flow)

**Unattended run**:
A CLI, CI or **Live endpoint** invocation with neither human nor direct authority. Authority fails closed: a CLI run is a human's only on an interactive TTY, and the Live endpoint, which keeps the direct authority of the Agent that spawns it, runs Unattended under `CODEWIKI_MCP_AUTHORITY=unattended`, under `CI` with no authority variable, or with a value it cannot read. An Unattended run may create Pages and refresh Pages the **Freshness verdict** recommends refreshing, with every cited path clean against HEAD. It never Revalidates, confirms missing evidence, fold-updates an existing Page, repairs a Reference's anchor, persists auto-detected **Wiki policy** (the **Trunk**, `code.root`), mints or replaces a **Project id**, or writes the **Feature map**. Unattended, the Live endpoint drops `revalidate_page` and answers a `save_page` update `forbidden`; creates remain.
_Avoid_: CI mode (CI is one way to become one, and a host that does not pass `CI` through needs the variable), headless (that names a surface with no TTY, not an authority), autonomous run

**Renderability**:
The shared acceptance seam for a complete Page artifact (`renderability.ts`): the locked **Component** vocabulary is validated, MDX and frontmatter compile (first every **Component** attribute in braces is read as literal data and each **State chart** is judged, so nothing a Page writes is evaluated), component props are materialized through lightweight adapters, and every **Mermaid** chart is parsed with the same Mermaid package the reader uses — because the real component renders in a browser effect, so MDX compilation alone cannot catch a bad diagram grammar. One server-safe interface used by every Page writer and by the existing-page health sweep.
_Avoid_: Validation (too broad — schema validation is a part of this, not a synonym), lint

**Format health** / **Malformed page**:
Whether a page *file* is still valid wiki MDX — the question **Drift** does not ask. Drift asks whether the *code* a Page cites changed; format health asks whether the Page itself still parses (`format-health.ts`). It matters because external agents edit `.codewiki/*.mdx` directly, through the **Live endpoint** or any tool pointed at the directory, and a bad edit can corrupt the YAML frontmatter, introduce a component outside the vocabulary, or leave MDX that no longer compiles. **Malformed** is defined by reusing the exact **Renderability** gate a generated page must pass: it means "would not have passed generation". Repair is the *reformat* flow — a format-only regeneration that preserves the Page's content.
_Avoid_: Broken (that is a **Drift** sub-state about code), invalid page, corrupt

**Provenance**:
The origin stamped into a page's frontmatter — `outline`, `selection`, `agent-expand`, or `direct`. Origin only: it never changes when a page is later updated, whoever updates it.
_Avoid_: Source, author

### Freshness

**`generated_at_sha`**:
The git commit at which a page was generated. Stored in page frontmatter. Anchors drift detection. CodeWiki assumes the target codebase is a git repo; this is a v1 hard requirement.

**Drift**:
General term for any state where a page's references no longer match current code. Has two distinct sub-states — **Stale** and **Broken** — with different UX consequences. Detected per-reference, not per-file, then rolled up to one state per page — worst-wins, except that an **Area** softens a merely-**Stale** citation to **Fresh** (a subsystem root cites loosely). That coarse rule keys off **Role**, is decided once inside the roll-up, and never softens **Broken**. A Reference that is **Checkout behind** is not compared at all: the same classifier reads it Unknown, never Stale or Broken, and Broken is still computed over every Reference the checkout can compare.

**Fresh**:
Every cited symbol resolves at its captured location, and its source content hash matches what was captured at generation or explicit Revalidation time. No **banner** — but a **Lag** *note* when the **Trunk** has moved on around it, because "still true" and "still complete" are different claims and Freshness only makes the first.

**Stale**:
Every cited symbol still resolves, but at least one's content has changed since generation or explicit Revalidation. Banner + `[refresh]` action.

**Broken**:
At least one cited symbol no longer resolves at its captured location — renamed, deleted, or moved out of file. Stronger banner; "regenerate" would feed Claude nothing to anchor on, so the action is `[investigate]` instead.

**Page refresh**:
Content maintenance for one **Stale** Page: by default an **Agent** proposes exact, localized edits against the current Page and source revisions, CodeWiki materializes and validates the complete result, and unaffected content, identity, structure, and References remain unchanged. A failed or structurally unsafe patch writes nothing and asks for an explicit full-Page repair instead of silently rebuilding the Page.
_Avoid_: Regeneration (rewrites the complete Page), patch (an internal transport detail)

**Revalidation**:
An explicit assertion that an unchanged Page still accurately describes the changed source, which recaptures Reference hashes and records verification separately from generation without invoking a new **Agent**. A human or the direct change-author Agent may authorize it, never an **Unattended run**; a spawned Page-refresh Agent may only propose `unchanged`, never make the Page **Fresh** by itself. In a **Wiki repository** a Page holding evidence the clone lacks is Revalidated only under a human's **Missing-evidence confirmation**.
_Avoid_: Auto-refresh, touch, silent freshness reset

**`verified_at_sha` / `verified_at` / `verified_by` / `verified_source_clean`**:
The **Revalidation** stamp in page frontmatter (`schema.ts`), deliberately separate from the generation stamp because Revalidation changes *evidence*, not prose authorship: `verified_at_sha` becomes the page's **Freshness anchor**, `verified_by` records who was entitled to assert it (`human` or `direct` — never a spawned refresh Agent), and `verified_source_clean` records whether the code's working tree was clean against HEAD when the assertion was made, leaving out the wiki's own files (an in-repo wiki dir, or the gitlink of a **Wiki repository** held as a submodule), while a source file moved into the wiki dir still counts. Like `generated_at_sha`, the sha's *shape* is the GitPort's business, not the schema's — a page must stay readable even when its stamp is junk.
_Avoid_: Last-verified (as a single field — the four are one stamp), reviewed_at

**Location commit**:
A Reference's `located_at`: the code commit at which a repair re-pointed that Reference's location, in a **Wiki repository**, where the Page and the rename do not share commits. With the **Freshness anchor** it makes up the Page's *evidence values*, which **Evidence placement** places on every read: a Location commit newer than HEAD makes its Reference **Checkout behind**. It never feeds **Lag** or a Drift git baseline, and never moves the Reference's hash. Only CodeWiki stamps it, never a caller: a repair in a Wiki repository stamps HEAD, checked on the **Trunk** as an anchor is and judged by **Monotone capture**, and every write that recaptures the Reference drops it. The **In-repo shape** never stamps one. Stored as a string, even where YAML would read the digits as a number.
_Avoid_: Relocated-at, repair sha

**`generated_by`**:
Optional frontmatter recording which **Agent** produced the page — `agent_id` plus an optional version. Provenance of *authorship*, where **Provenance** records the *flow* and `generated_at_sha` the commit. Absent on pages written before it existed, and never load-bearing for drift or coverage.
_Avoid_: Author, model (the field names the Agent, not the model behind it)

**Lag**:
How far a **Page** has fallen behind the **Trunk**: the count of first-parent commits after its **Freshness anchor** that touched any file the Page cites. Counted on the clone's **Trunk basis** and always named with its label (`origin/main@<sha>`), because two clones can count on different tips. **Unknown**, never 0, when no number can be claimed, and always with its cause: no anchor; an anchor off the basis line (the off-trunk case); one newer than the checkout, past a shallow boundary, or missing from a **Wiki repository**'s code clone, which a **Checkout remedy** answers; a clone that is not the code repository the wiki records; no trunk; git too old; history a treeless partial clone could read only by fetching; or a git failure. The third question beside **Coverage** ("is there a Page for this file at all?") and **Drift** ("is what's written still true?") — *"and how much has happened since anyone checked?"* A **magnitude, not a verdict**: counted at file granularity and therefore an *upper bound* on relevance, since a commit touching an uncited symbol of a cited file still counts. Only Lag paired with Drift is a trust signal — Drift says *whether* the cited code changed, symbol-precisely; Lag says *how much churn surrounds it*. The pair also *recommends* the repair tool — advisory only: thresholds never gate, and both actions stay offered except under a **Checkout remedy**, which offers none. The recommendation keys on the **stale-reference ratio** (how many of a Page's citations actually drifted — symbol-precise, and causally tied to whether anchored edits can apply at all), with Lag as the **escalator**: few stale citations but heavy surrounding churn means the Page is likely *incomplete* rather than wrong, which regeneration fixes and a localized refresh cannot. Lag never decides alone. Always presented with its elapsed time span — "47 commits over 3 weeks" — since the bare count is uninterpretable across repos of different velocity. Lag needs no **File universe** filter — a commit that touched no cited file cannot count. Higher Lag on a broad Page is signal, not distortion: citation surface area is a proxy for consequence.
_Avoid_: Staleness (that is **Drift**'s axis, and a **Fresh** Page can carry huge Lag), commits behind (a raw git count, blind to what the Page cites), covered/absorbed (**Coverage** owns the first; the second was a commit-centric framing this Page-centric one replaces), debt

**Freshness anchor**:
The commit a Page's truthfulness is currently pinned to: its **Revalidation** stamp when it has one, else its `generated_at_sha`. It is the single value **Lag** compares commits against, so an explicit Revalidation catches a Page up exactly the way a regeneration does. New anchors are always commits on the **Trunk**'s first-parent line, the **Tracking ref**'s wherever the clone has one, never branch or unpushed commits — either can be squashed out of existence, and an anchor nothing can locate cannot support a numeric Lag. Historical unresolvable anchors surface as **Unknown**, with an explicit trunk Revalidation or regeneration action; they are never guessed into the trunk order. An anchor the clone lacks altogether is proven off-trunk only in the **In-repo shape**, where the Page arrived with the code, and reads as that same off-trunk Unknown. In a shallow clone it reads "fetch full history" instead, a **Checkout remedy**, since the history may simply stop short of it. In a **Wiki repository**, where it may simply be newer than the last fetch, Lag reads "fetch first", and only a human's **Missing-evidence confirmation** lets a write replace it.
_Avoid_: Last-touched sha (a prose edit is not an attestation), current sha

**Run anchor**:
The one **Freshness anchor** a refresh run resolves before its first **Agent** call and stamps on every Page it writes, across all of its groups. Refresh resolves it only after every Page's source revision is bound, and returns it on its results (`{sha, trunk}`) so a PR body or commit trailer can name the code commit a wiki change describes. It stays valid while each Page's evidence revision still matches at publication: a cited file that changed during the run is a conflict, and a stale citation into a file that is dirty against HEAD or untracked is refused before its Agent is paid (`needs-clean-source`), because those bytes are in no commit. Each Page is judged by **Monotone capture** against the Run anchor before its Agent is called, so one whose evidence is newer than the anchor, or missing from a Wiki repository's clone, answers `needs-checkout-remedy` without an Agent paid. Generation does not have one yet: it resolves an anchor per Page, or per group in a grouped batch, so a batch that outlives a HEAD move can stamp several.
_Avoid_: Batch sha, HEAD sha (HEAD can move during a run; the anchor does not), merge-base

**Freshness verdict**:
The single answer to "what should I do about this Page", composed from **Drift**, **Lag** and the Page's **Evidence placement** by one pure, total function (`freshness-verdict.ts`): a tone, a headline, a reason, one *recommended* **repair action** (`refresh` / `regenerate` / `revalidate` / `investigate`), the alternates that stay live beside it, and the **Checkout remedy** the Page is owed, if any. Seven branches, in order: Broken; pull or fetch full history; fetch then confirm; Lag unknown because the anchor is missing, off the trunk or timed out (recovered by Revalidation or regeneration); drift unknown; fresh; stale. Ahead of all seven, a clone that fails a **Wiki repository**'s `code.root` check recommends and offers nothing and names the configuration error. Neither Drift nor Lag answers that question alone, and before this every surface answered it for itself — so the page banner, the drift dashboard and its **Wiki freshness summary**, and every Agent-facing `get_page` (Live endpoint and Ask) now read the same verdict and cannot suggest different repairs for the same Page. Advisory: thresholds in **Wiki policy** never gate, so a badly-set one costs a poor suggestion. Under a Checkout remedy the verdict recommends nothing (a Broken Page still recommends investigation) and withholds exactly the stamping actions **Monotone capture** would refuse, since they would capture evidence from a checkout older than the Page's; under fetch then confirm it lists them as `humanOnly`, a human's to take after the fetch and a **Missing-evidence confirmation**, and no Agent maps one to a tool.
_Avoid_: Drift state (that is one input), recommendation engine, score

**Wiki freshness summary**:
The drift dashboard's Page-centric fold of every citing Page's **Freshness verdict** (`freshness-summary.ts`): content Pages needing attention, by recommended action and by **Drift** state; Pages owed a **Checkout remedy**, counted apart per remedy, which join the attention count only when Broken; their **Lag** as p50, p90 and max, each with its span; Unknown Lag, split by cause, and unreadable Pages counted apart, never as 0; the oldest **Freshness anchor** with its age; **Area** Pages measured apart, because an Area cites its whole subsystem and would own the distribution; and the **Trunk basis** the numbers were counted on, named by its label (`origin/main@<sha>`), with the local trunk compared with the clone's **Tracking ref** as of its last fetch. Pages citing nothing are left out of every figure, and how many is shown. Every figure counts Pages or summarizes per-Page Lag; none is a commit count.
_Avoid_: Commits behind, wiki Lag, health score

**Impact plan**:
For one revision range, which Pages the change affects and why, decided by a pure, versioned policy (`impact.ts`).
- Pages that cite a changed file are selected by their **Drift** verdict.
- Under the default policy, Pages that only an import edge reaches go on a *review list* for a person, not to **Page refresh**, which is shown only a Page's own stale citations, never the change that reached it.
- Every Page selected, listed or excluded carries a reason, a confidence and the evidence chain that put it there.
- When the analysis cannot see, the plan falls back to every Page citing a changed file and says why.

`codewiki sweep --since` scopes a sweep to the plan. It changes no **Freshness verdict**, and a Page it selects still needs one that recommends refresh.
_Avoid_: Blast radius, affected set (it is a decision with reasons), call graph (the reach is a textual mention over import edges)

**Wiki policy**:
The settings a team sharing a wiki should agree on, kept in `policy.json` in the **WikiTarget**'s wiki dir — the **Trunk**, the repair-recommendation thresholds, the **Project id** (`project.id`) and, in a **Wiki repository** only, `code.root`: the full sha of the first-parent root of the code trunk, which every read and write checks the clone against, so a mis-pointed `CODEWIKI_TARGET` is one configuration error rather than every Page reading as missing evidence. A detected Trunk and `code.root` are written only after an accepted interactive stamping write, never by an **Unattended run**, and a refused write persists neither. `project.id` is written only by an explicit request from a human or direct caller, under the wiki lock: an initialisation (`codewiki project-id --init`) mints it when it is absent and keeps a valid one, and a fork (`--fork <id>`) replaces the id it names. No read, no Page write and no Unattended run writes it, and a value that is not a ULID is reported for a person to correct, never replaced. The counterpart to the home-dir registry, which holds only what is *personal* (**Planning** decisions) or *machine-local* (`outputPath`). The dividing rule: if two developers sharing one wiki could legitimately disagree about it, it is registry state; otherwise it is policy. A key lives in exactly one of the two, so there is never precedence to resolve. Readable by the **Live endpoint**, which deliberately bypasses the registry.
_Avoid_: Config (`~/.codewiki/config.json` is the registry — two files of that name is a support trap), settings, preferences (a preference is personal, which is the other file)

**Trunk**:
The one branch of the documented codebase that CodeWiki measures against — `main` for most repos, whatever the project declares otherwise. Its **first-parent history** is the total order every **Lag** comparison reduces to a position in, which is why new anchors may only be captured there: side-branch commits can be dropped or squashed away, and CodeWiki refuses to pin new knowledge to a commit that may cease to exist. A trunk that exists only as its **Tracking ref** is valid (a CI checkout has no local `main`): Lag counts on its **Trunk basis**, and a stamp must lie exactly on the Tracking ref's first-parent line whenever the clone has one, the local trunk's only when it has none, so an unpushed trunk commit is stamped only after a push and a fetch.
_Avoid_: Main (the specific name, not the role), default branch, HEAD (that is wherever the working tree happens to sit)

**Tracking ref**:
A clone's remote-tracking ref for the **Trunk**, resolved per clone (`GitPort.trackingRef`), env-first: `$CODEWIKI_TRUNK_REMOTE/<trunk>` when that variable is set, and then it must exist, since a missing or malformed remote is a configuration error naming the variable, never a fall-through to another remote; else the configured upstream of `refs/heads/<trunk>` or `origin/<trunk>`, whichever exists first; else none. The variable is an explicit override, not one rank in a precedence chain. Never in **Wiki policy**, because which remote holds the canonical trunk is a fact about one checkout (a fork tracks `upstream`). CodeWiki reads it and never fetches it, and every stamp must lie on its first-parent line. It is the **Trunk basis** whenever the local trunk is absent or behind it, and the **Wiki freshness summary** compares the local trunk with it, labelled with the ref it read and when the clone last fetched that ref (a fetch of anything else does not count), so two clones that report different **Lag** show why.
_Avoid_: Origin (as the role name), remote main, canonical main

**Trunk basis**:
The first-parent line a clone counts **Lag** and the **Wiki freshness summary** on: its **Tracking ref** when the local trunk is absent, equal to it or behind it; otherwise the local trunk, labelled with how many commits it holds that the Tracking ref lacks. Every figure counted on it carries its label, `<ref>@<sha>` with 12 hex digits (`origin/main@3f2a9c01be47`), because two clones can count on different tips and nothing reconciles them. Read per request from the clone's **Evidence placement** and never persisted. It governs reads only: a stamp lies on the Tracking ref's line whatever the basis, so a local trunk ahead of it counts Lag on commits no write may stamp until they are pushed.
_Avoid_: Trunk tip (the basis is a named line, not a bare sha); origin, main (the specific refs, not the role)

**Evidence placement**:
Where each commit value a Page stores sits in *this* clone, read without fetching anything: on a trunk first-parent line and contained in HEAD; on a line but newer than HEAD; reachable, but on neither line (off-line); absent from the clone, which proves it off-trunk only in the **In-repo shape**; past a shallow boundary; or undecidable (malformed, ambiguous, or git did not answer). A Page's *evidence values* are its **Freshness anchor** and each **Location commit**; they decide **Checkout behind** and the **Checkout remedy**. One placement is opened per request, and the Drift sweep, **Lag**, the **Trunk basis** label and HEAD all read it, so a commit landing mid-request cannot make them disagree. Only a value positively placed newer suppresses a comparison: every other class, a placement failure included, leaves **Drift** comparing as before. A sha no placement found never reaches a git command line, and no read fetches, lazily or otherwise.
_Avoid_: Resolution (the anchor lookup is one use of it), reachability check, sync status

**Checkout behind**:
A **Reference** whose evidence, the Page's **Freshness anchor** or the Reference's **Location commit**, is placed newer than HEAD. The working tree predates the code the Page describes, so the Reference is not compared at all: the one drift classifier reads it Unknown with a "not compared" reason, never **Stale** or **Broken**, on every surface. It is not evidence of change either way, and **Broken** is still computed over the References the checkout can compare. A Page holding one is owed the *pull* **Checkout remedy**, and every stamping write on it answers `needs-checkout-remedy` (**Monotone capture**), a **Page refresh** before its **Agent** is called.
_Avoid_: Behind (alone; see Flagged ambiguities), stale checkout, out of date

**Checkout remedy**:
What the reader must do in the code repository before this checkout can judge a Page, derived from its **Evidence placement** alone: *pull* the trunk when an evidence value is newer than HEAD (**Checkout behind**), else *fetch full history* when a shallow clone could not place one or cannot verify a **Wiki repository**'s `code.root`, else *fetch, then a human confirms* when one is absent from a Wiki repository's code clone: fetch in the main checkout (`git --git-dir=<git common dir> fetch <remote>` where there is none), and if the value is still missing a human gives a **Missing-evidence confirmation**. Under a remedy the **Freshness verdict** recommends nothing and offers no alternates (a **Broken** Page still recommends investigation); under the third it lists the stamping actions as a human's. Every surface prints the remedy in one wording (`remedyInstruction`). The reader's own pull or fetch resolves the first two, and a human's confirmation the third, with one limit: a code clone with no remote that holds the trunk (no **Tracking ref**) cannot confirm until that remote is added and fetched in the main checkout.
_Avoid_: Blocker, prerequisite, fix

**Monotone capture**:
I6: no stamping write moves a Page's evidence behind a value the Page already holds. The stamp S (HEAD, as a **Freshness anchor** or a **Location commit**) is judged against the Page's evidence values as they stand on disk, read under the wiki lock the writer holds, never from the candidate it is about to write, which may already have lost them; each is placed against S. A value newer than S refuses the write (pull), one a shallow clone cannot place refuses it (fetch full history), and one absent from a **Wiki repository**'s code clone refuses it unless a human's **Missing-evidence confirmation** names it. Replacing an off-line value, or an absent one an **In-repo shape** clone proves off-trunk, is the off-trunk recovery and allowed. It is what makes every stamp clone-independent, and the **Freshness verdict** withholds exactly what it refuses. Checked by **Publication**, by a refresh run against its **Run anchor** and by generation before an Agent is paid; a refusal persists nothing and carries its remedy with the values behind it (`needs-checkout-remedy` on the Live endpoint and in refresh). It judges write integrity, never freshness thresholds.
_Avoid_: No-regress check, freshness gate, stamp guard

**Missing-evidence confirmation**:
A human's per-call attestation, `{shas, readAt}`, that evidence values a Page holds and a **Wiki repository**'s code clone lacks were never on the **Trunk**, which lets one stamping write go ahead over them. It answers the refusal that issued `readAt`, after a fetch in the code repository's main checkout (or `git --git-dir=<git common dir> fetch <remote>` where there is none) still does not bring them. CodeWiki accepts it only from human authority, only when it names every missing value, and only when `<git-common-dir>/FETCH_HEAD` records a fetch of the **Tracking ref**'s own remote and branch, at the tip judged, at or after `readAt`; a fetch run from a linked worktree writes its own FETCH_HEAD and never counts, and `fetch.writeFetchHEAD=false` leaves nothing to count. Never a policy flag, never persisted, and never an Agent's: no Live endpoint schema accepts one. Unneeded in the **In-repo shape**, where the clone proves an absent value off-trunk. A repair's Location stamp goes ahead under one but replaces only its own Reference's value, so other missing values stay.
_Avoid_: Override, force, missing-evidence flag (a call-site flag that lifts **Monotone capture** is the policy override the Publication module rejects)

## Coverage

**Coverage**:
The live tri-state accounting of what the wiki does and doesn't cover: every file in the **File universe** classified **Unmapped**, **Mapped**, or **Documented** at read time, by joining current source against pages' `references:`. Never committed and never cached in the **Routing map** — the denominator moves with every code commit, and a stored coverage number that lies about the code is the disease this product exists to cure. The metric is flat, auditable counts (per **Area** and total); the weighted worklist is the **Gap list**. One computation, two consumers: the human **Coverage view** (`/wiki/coverage`) and the **Live endpoint**. Answers "what was never written?" — where **Drift** answers "is what's written still true?" and the **Dedup check** answers "would this page be a duplicate?".
_Avoid_: Coverage check (the dedup precheck's former name), completeness, coverage map *as a name for this computation* (the computation is Coverage; the **Coverage map** is one view that draws it, and calling the number a "map" implies a stored artifact — the thing this entry exists to forbid)

**File universe**:
The denominator of **Coverage**: the mechanically-enumerated set of source files that exist to be covered — the same walk and fixed exclude set (tests, configs, generated output, vendored code) the bootstrap code-graph uses. Mechanical by design: a coverage claim is only trustworthy if nothing judged its way into or out of the denominator.
_Avoid_: File list, corpus, codebase (the universe is the *filtered* enumeration)

**Unmapped**:
The **Coverage** tier for a file no page cites at all — not even an **Area** overview's stamped community set. Absence with a meaning: files land here when they appear after bootstrap, so a growing Unmapped count is the signal that the partition has drifted and re-clustering is due — the **Refresh Areas** trigger.

**Mapped**:
The **Coverage** tier for a file cited *only* by mechanically-stamped references — an **Area** overview's community set. The deliberate Round-1 state: the map exists, the territory is unwritten. An overview's stamped citation is a claim of jurisdiction, not documentation — which is why it can never make a file count as covered.

**Documented**:
The **Coverage** tier for a file with at least one *authored* reference — cited by a page of any non-overview type, where an **Agent** or human chose to cite it. The tier line is stamped-vs-authored, not narrative merit: a thin **Module** export row counts, consistent with file-level granularity already accepting that one cited symbol covers its file. Symbol-level accounting is the natural future refinement — **Citation units** already define that math.
_Avoid_: Covered (as a binary — coverage has three states), complete

**Import graph**:
The file-level graph of a target repository — nodes are tracked source files, edges are intra-repo imports weighted by import count; tests, configs, generated and vendored code are excluded by policy. Built once per repository state and shared by every consumer: the bootstrap partition into **Areas**, **Coverage**'s **Gap list** ranking, Planning slices, and the **Live endpoint**'s import-graph reads. File-level only — symbol-level extraction is a roadmap question, not something the graph approximates.
_Avoid_: dependency graph, call graph (it records imports, not calls), code graph as a noun for a *view* (no surface draws this graph; the **Coverage map** draws files, sized by import degree)

**Gap list**:
**Coverage**'s ranked worklist: the Unmapped and Mapped files ordered by import-graph degree, load-bearing files first — "document next" starts where the repo leans hardest. Served on the **Coverage view** (wired to Area deepening) and as a **Live endpoint** read operation, so an external agent fills real gaps instead of guessing at them. Only the worklist is weighted; the metric stays flat.
_Avoid_: Coverage gaps (the gaps are just the non-Documented tiers, not a separate concept), backlog, todo list

**Coverage map**:
The *visual rendering* of **Coverage** — a reader route (`/wiki/coverage/map`) drawing the **File universe** as a node-link diagram where each node is a group or a file, sized by import-graph degree and colored by tier, so "what isn't documented" reads as a shape rather than a list. It is **file-centric**: files are first-class nodes, so it draws what the codebase *is* and how far the wiki has reached into it. Bounded by semantic zoom: it opens on the **Navigation forest**'s Categories and **Area**s (plus an "Outside Areas" collection), inserts one view-only path-community layer when an Area holds too many files to draw, and only then shows files, so the whole file graph never crosses the wire. A *projection*, never a stored artifact — every level is recomputed from the live Coverage graph on request, so the map inherits Coverage's guarantee that a stale number can never be served. Its list-shaped sibling on the same data is the **Gap list**; both hang off the **Coverage view**.
_Avoid_: Coverage map *as a synonym for the Coverage computation* (the computation is Coverage; this is one drawing of it), treemap, code map, dependency graph (import edges are drawn, but coverage tier is the subject — not the dependency structure)

## Coverage planning

**Planning slice**:
The unit of Coverage-driven planning: a mechanically-built candidate scope handed to a scouting **Agent**, which turns it into page proposals. Built deterministically from the live **Gap list**, import edges, **Area**s, and the **Routing map** — never agent-drawn — so what enters planning is auditable the same way the partition is. Carries the evidence a scout needs to select coherent pages: seed gap files, one-hop inbound/outbound context files (including already-**Documented** connectors), the import edges among them, the Areas crossed, and nearby existing **Page**s from the **Reverse index**. Distinct from the **Flow** it tends to yield — a slice is the planning *input*, a Flow is one *page* a scout may propose from it. Two kinds by construction: **Area slice** and **Boundary slice**.
_Avoid_: Workflow (informal prose only, never the defined unit — the glossary owns **Flow** for the behavior a slice documents), batch (a batch is a set of slices planned together), cluster

**Area slice**:
A **Planning slice** whose seed is one under-documented **Area** (or a gap community within it): the Area's non-**Documented** files plus their one-hop context. Scouted to propose the Flows/Modules that deepen that Area. The lane that guarantees every gap-bearing Area is *eligible* for planning, so high-degree hubs cannot crowd out low-degree boundary files (the top-N bias this lane exists to cure).
_Avoid_: Area plan (the older whole-Area deepen, COD-71), community

**Boundary slice**:
A **Planning slice** spanning more than one **Area**, so its scout can propose a cross-Area **Flow**. Two provenances: *mechanical* — minted by the slice builder from a cross-Area **import edge** (deterministic, Agent-free); or *synthesized* — minted in the merge pass by joining two matching **Handoff**s (emitter ↔ consumer) that Area scouts reported. Import edges find the code-linked spans; handoff joins find the network/event-linked spans no import captures.
_Avoid_: Cross-Area edge (names only the mechanical half), bridge

**Handoff**:
A semantic connection point crossing an **Area** boundary that **no import edge captures** — an emitted or consumed contract (HTTP endpoint, queue topic, event or command name, shared schema). Reported by an **Area scout** as it inspects its files, and joined emitter-to-consumer by the merge pass to synthesize a **Boundary slice**. The agent-judged counterpart to the mechanical cross-Area import edge: a `fetch("/api/…")` and the route that serves it are one handoff and zero import edges. Distinct from a **Reference** (a page→code citation) and from an import edge (a static source dependency).
_Avoid_: Edge (that is the import graph), API call, contract (too broad — a handoff is the *crossing*, not the schema itself)

**Handoff frontier**:
The restart-safe, machine-local store of observed workflow edges awaiting their counterpart (COD-109) — semantic **Handoff**s from scoped scouts plus mechanical import-boundary edges retained by micro-slices, each with typed normalized evidence, a fingerprint for selective staleness, and a state (unmatched / matched / proposed / stale / exhausted). Lets Planning close a **Flow** whose endpoints were discovered in different batches: exact keys match mechanically across restarts, bounded alias pairs get one no-tools semantic comparison, and a matched endpoint becomes one stable **Boundary slice** that still passes the Plan review gate. Operational planning state under `.cache` — never Coverage or Routing-map truth. A **Planning batch** touches it exactly twice, through one operation each: *preparation* (before scouts) and *completion* (after scouts and merge), both stamping the same run identity so one batch is one observation.
_Avoid_: Handoff queue, frontier cache (it is evidence with a lifecycle, not a cache — deleting it loses cross-batch memory, not just recompute time); *frontier step* as a caller-level concept (the steps and their order are internal to preparation)

**Area scout** / **Boundary scout**:
The bounded, parallel **Agent** runs that turn **Planning slice**s into page proposals — the exploration lane of a **planning batch**. An *Area scout* inspects one **Area slice** and returns coherent Flow/Module candidates, candidate **Reference**s, the seed gaps each candidate addresses, and the **Handoff**s leaving the Area. A *Boundary scout* works a **Boundary slice** and proposes a Flow spanning its Areas. Concurrency is bounded independently of repository size: a batch keeps at most three scouts in flight, and every scout call also waits its turn in the shared **Agent capacity** (five calls by default) that generation, **Page refresh** and **Scout-ahead** draw on too — scouts are the expensive step, so a batch bounds *how many run*, never "the first N files." Distinct from the **Survey pass** (whole-codebase, one call) and per-page **Generate**.
_Avoid_: Explorer, worker, probe

**Scout-ahead**:
Speculative scouting of the *next* bounded slice selection while the approved batch is still generating (`scout-ahead.ts`) — the lane that fills the Agent idle time review and generation used to waste. Its results are provisional: written aside and rechecked after generation, because foreground generation moves **Coverage** and the **Routing map** underneath them. Safe only because both lanes draw from one **Agent capacity** semaphore, and because the speculative lane carries its own cancellation signal — cancelling it never touches active foreground generation.
_Avoid_: Prefetch, background planning (it scouts; it never lands a batch), pipelining

**Planning batch**:
One run of Coverage-driven planning: the complete live **Gap list** considered mechanically, a bounded set of **Planning slice**s scouted in parallel, merged/deduped, then landed in the **Planning Module** review gate and generated. Bounded by scout-call and proposed-**Page** budgets (a reviewable 6–10 pages by default), never by a file-count cap — so widening the repository never widens one Agent prompt to all files. The user-facing action is **Plan next batch**: "next" because one batch is not meant to cover every gap; remaining Areas rotate into later batches rather than being permanently starved.
_Avoid_: Coverage plan (the older top-N-file run this replaces)

**Planning throughput**:
What one **Planning batch** cost and produced, attributed per **Agent** invocation and rolled up by pipeline stage (`survey`, `outline`, `scout`, `merge`, `frontier`, `generation`, `categorize`, `other`) — calls, token counts with explicit provenance (`provider` / `estimated` / `unavailable`, so an approximation never poses as a measurement), durations, and the run's terminal status. Work *avoided* is recorded too: a scout-cache hit lands as an avoided invocation, so reuse is visible rather than merely absent. Bounded on purpose — the in-memory record cap counts what it dropped instead of silently truncating, and terminal summaries persist to a bounded machine-local history under `.cache` (`planning-throughput*.ts`).
Generation also records bounded local phase timings, including capacity queue, writing attempts, reference/format validation, publication and Category finalization. Approved Planning source locations feed bounded current excerpts to the writing Agent, with missing-context tool reads retained and supplied-window changes checked before publication.
_Avoid_: Metrics, telemetry (nothing leaves the machine), budget (**Planning authorization** owns the bounds; throughput only observes)

**Planning Brief**:
A deterministic, serialized, 32,000-character view of the existing wiki used by Planning: every structural Category and Area with hierarchy and purpose, then locally relevant Pages, then remaining Page summaries while budget remains. Local briefs feed scouts and Page generation; a bounded global brief feeds merge and Discovery. The complete Routing map remains the authority for duplicate checks. When the wiki has a **Feature map**, the brief also carries its **Feature**s inside a third of the same budget (`feature-map/brief.ts`): the Pages and State charts each already links, the ones it is still waiting for, each pending chart under the chart id it will be written with, and the map's unknowns. A proposed Page may then name the Features it documents by id, and no Page or State chart that exists is proposed again.

**Planning decision**:
A personal, machine-local instruction to hide a proposed concept as already covered, deferred until relevant evidence changes, or not useful for this wiki. Only explicit decisions persist; draft plans never do. Duplicate decisions expire with their matched Page, defer decisions expire with their evidence hash, and not-useful decisions last until restored.

**Proposal queue**:
The durable, evidence-validated set of Planning proposals waiting for review or execution. Entries are `ready`, `approved`, `generating`, `covered`, `stale`, `deferred`, or `not-useful`; live Coverage, the Routing map, source hashes, Area structure, and Planning decisions decide which state is truthful. Review presets copy 8, 16, or 24 ready proposals into the Planning Module without widening an Agent prompt.
_Avoid_: Review queue (a former surface for ungated additive growth; retired), backlog (the storage artifact is a backlog; the product concept is the Proposal queue)

**Planning authorization**:
A durable, explicit permission to generate a finite set of reviewed **Proposal queue** ids at their reviewed evidence hashes. It carries hard Page, Agent-call, estimated-token, elapsed-time, scope, concurrency, and failure bounds. Future scout output is never included; it pauses for review. Cancellation revokes unused approvals, restart never auto-resumes, and generated validated Pages survive both.
_Avoid_: Continuous mode (describes scheduling, not authority), goal (a Coverage goal may stop work but never authorize unknown Pages), auto-approve

## Feature map

Vocabulary of the Feature map project (Linear P-COD-19), whose architecture decisions are recorded there. Built so far: the Feature map's file format and its loader (`src/lib/wiki/feature-map/`), the **Project id**, the canonical reader URL contract (`src/lib/wiki/placement/reader-url.ts`), the **State chart** (its model, the gate that judges it before a Page compiles and on every Page write, its authoring by **Agent**s, and a text rendering inside its owner Page), the reader views (the Feature map with a **Feature** read in place on it, a State chart at its own URL, a Page's Related Features, and a search of Features and State charts beside Pages), the capture of **Map evidence**, the **Map integrator**, the one path that writes a Feature map, and the **Map proposal** that generates one for review. The entries fix what each name means, so that issues, code and Pages use one word for one thing from the first commit.

**Feature**:
Something a user can do with the documented app, stated as a user goal with an actor, an expected outcome and a boundary. Not a **Page** and not derived from one: a Feature can exist with no Page that explains it, one Feature can link to many Pages, and one Page can explain many Features. Not an **Area** or a **Category** either, since import topology and reader shelves say nothing about what a user can do. Identified by a **Feature id**. A Feature is asserted only on **Map evidence**; an unverified candidate is not a Feature.
_Avoid_: Capability (reusable code, owned by **Capability**), Flow (a Page type), use case, user story, function; "feature" for a part of CodeWiki itself

**Feature id**:
The immutable identifier of a **Feature**, independent of every **Page id**. CodeWiki mints it and never takes it from an **Agent** or a caller, as with a Page id. Renaming a Feature, moving it to another **Feature domain**, or moving, retitling or deleting a linked Page leaves it unchanged. Splitting, merging or removing a Feature is an explicit change: the map keeps the retired id with the name it had and the Features that took its place, so an old link says that the Feature moved or was removed, and the id never names anything else. A link is never reattached to another Feature by name.
_Avoid_: Feature slug, name-as-identity

**Feature map**:
The one authored artifact per **WikiTarget** that owns the app's **Feature**s, their **Feature domain**s, their **Map evidence** and their links to Pages and **State chart**s (`feature-map.json` in the wiki dir). Committed with the Pages and the source of truth for what it owns: not a Page, not a cache, and never rebuilt from Page titles or the **Navigation forest**. Also the reader view that draws it (`/wiki/features`), which is the default entry when a request names no Page, Feature or State chart. A Feature is read in place on that view, at `/wiki/features/<name-slug>--<featureId>`, so the map and a Feature's detail are one view and a reader who returns to a Feature is back at its place on the map. What is open and what is selected live in the URL, and the view asks no **Agent** anything. A Feature's links are resolved against the Pages on every request: a linked Page id that no Page holds is shown as missing and is never a link. A **Workspace** has no Feature map of the whole; each member keeps its own. Every index built from it, the Page-to-Feature reverse links included, is derived and rebuildable: a Page shows those links as its Related Features and stores none of them. A file that is corrupt or of an unsupported version is reported as such and never read as "no Feature map".
_Avoid_: map (alone; see Flagged ambiguities), Knowledge graph (the removed view, which drew Pages), **Page graph**, Overview (a Page type), sitemap

**Feature domain**:
An editorial grouping of **Feature**s inside the **Feature map**, named for one part of what users do with the app and carrying its own stable id, which CodeWiki mints. Feature domains nest and never form a cycle. A grouping is a reading aid and carries no **Map evidence**. It never borrows a Page's **Parent**, an **Area** or a **Category**, so moving Pages never regroups Features.
_Avoid_: Feature group, Category, Area (both are Page **Role**s), section, cluster; domain (alone, since this file also says "domain term" for vocabulary)

**State chart**:
A user-perspective model of one task: the states a user can observe, the transitions between them, and for each transition its event, guard, visible effect and evidence. Owned by a content **Page** and stored in that Page's body as static data in a `<StateChart>` **Component**, read as data and judged before the Page compiles (the State chart gate), so that nothing in it can run and only the model that was read can render. Every **Publication** intent runs that gate over the bytes it writes: inside **Renderability** where the intent is gated, on its own where it is not (a **Reference** repair, a move in the forest), so no write path puts a chart on disk that the gate refuses. A write that authors the body (generation, regeneration, a format repair, **Direct authoring**, **Page refresh**) may add a chart or change one, and keeps every chart the Page holds, by chart id: a body that leaves one out is refused, and a chart is removed only by a write that names it. A write that carries the body (**Revalidation**, a link rebind, a structural write) holds exactly the charts the Page on disk holds. Identified by the owner's **Page id** plus a chart id, with a stable id for each state and transition. A **Feature id** is optional context for returning to the **Feature map** and never part of the identity, so one State chart can serve several Features. Ownership does not depend on **Type**: a **Direct authoring** update can change a Page's `type: flow`. Its evidence is the owner Page's, since each transition names **Reference**s derived from that Page's visible Citations. The diagram, the transition table and the search text all derive from the one model. Beside its text rendering inside the owner Page, a State chart has its own reader URL (`/wiki/<title-slug>--<pageId>/chart/<chartId>`), where `?state=` or `?transition=` marks one element; that view reads the chart out of the owner Page through the Page's own format check and compile, so there is no second copy of a chart. An internal phase enum is not a set of user states: several phases can read as one state, and one phase can read as two.
_Avoid_: State machine (nothing executes it), Flow (a Page type, though a Flow often owns one), Mermaid diagram (a possible rendering, never the model), model id (see Flagged ambiguities)

**Project id**:
The stable identifier of one documented project, carried by every canonical reader URL as its leading path segments (`/p/<projectId>/wiki/...`), so that a link names its project and never falls back to the app's current one. A `/wiki/...` URL without those segments is a legacy URL and names no project. A bare ULID that CodeWiki mints once, on an explicit initialisation a human or direct caller asks for (`codewiki project-id --init`), and stores in **Wiki policy** as `project.id`, in the **In-repo shape** and a **Wiki repository** alike. It therefore exists with no **Feature map** and no Pages, and survives a clone, a moved directory and registration on another machine. No read, Page write or **Unattended run** mints one, and initialisation never replaces an id a wiki already holds. The machine-local registry stores no id: a Project id is resolved to a checkout by reading each registered project's Wiki policy, and the answer is one checkout, several, or none. When one Project id has several checkouts the user binds one, a choice kept on that machine only, and nothing guesses. The reader serves every route under the canonical URL and resolves it, and each API request its page sends, to the checkout the id names, so two tabs on two projects never read or write each other's wiki. A legacy URL opens the app's default project (the registry's current selection): redirected to its canonical URL when that project's wiki has a Project id, and served under `/wiki/...` as before when it has none. Every link inside the reader is written project-relative and gains its project in one link layer (`project-link.tsx`). An independent fork takes a new id through an explicit action (`codewiki project-id --fork <id>`), and a copy that keeps its id is another checkout of the same project. A wiki with no id, an id that is not a ULID and a policy file that cannot be read are reported apart, and a read rebuilds or overwrites none of them.
_Avoid_: Project identity (alone; see Flagged ambiguities), project path, project name, repo id

**Map integrator**:
The write path that validates and commits a change to the **Feature map** (`src/lib/wiki/map-integrator/`). A flow of its own, separate from **Publication**, whose closed intent set writes Pages only. It reuses the wiki write lock, the caller's authority, atomic replacement and Reference resolution, and it alone mints **Feature id**s and captures the hashes and anchors of **Map evidence**. A write is a *draft*, the whole map as it should read without anything CodeWiki owns, and the *revision* of the map it was built from, which is derived from the file's bytes and stored nowhere. Under the lock the integrator refuses a file that changed since (nothing is merged), a file it cannot read (corrupt, of a newer version, unreadable: never overwritten), an id on a new entry, a hash or a snapshot from the caller, an entry left out without being listed as removed, and a link it adds to a Page or a **State chart** that is not on disk, which must be `pending`. A Reference a Feature already holds keeps its capture unless the draft says the Feature was verified; a Reference it gains is captured, and one that does not resolve refuses the write. An **Unattended run** never writes the map. A map of an older schema version is rewritten by the first such write and by no read. It binds a link to a Page or a State chart only after that Page's own Publication has succeeded.
_Avoid_: Map adapter, map publication (**Publication** is the Page flow), save

**Map proposal**:
What a Feature map generation run produces and a person reviews before anything is written (`src/lib/wiki/map-generation/`). The run collects a budgeted sample of the repository without an **Agent** (the README, commands, screens and endpoints, entry points, the source tree), has an Agent propose **Feature**s with their **Reference**s, checked scope and unknowns, resolves every Reference against the source, and stops. The Agent submits meaning and References only: it names a new Feature by a key and an existing one, or a Page, by the id it was shown, and an answer carrying an id, a hash or a commit of its own is refused. A Reference that does not resolve is dropped and reported, and a Feature left with none is not proposed. Approving the proposal is a separate step, the write through the **Map integrator** against the revision the proposal was built from. Two paths start a run and share everything else: *bootstrap* on a wiki with no Pages, whether or not it has a map, and **Discovery**'s Feature map target on a wiki that has Pages, where the Pages are evidence. Each refuses the other's wiki, so no placeholder Page is ever created to pass a check. A proposal adds Features, judges the State chart questions still `undetermined`, and may correct what a Feature the map holds says of itself (its user goal, actor, expected outcome, boundary or non-goals) with the reason, where the source shows that text to be wrong; it does not rename, split, merge or remove a Feature. A Feature the run judges or corrects has its **Map evidence** captured by the write, and so has one whose evidence was never captured, as in a map recorded before CodeWiki captured evidence; the review lists each. One run asks for at most three State charts to be written, a budget on the run and no claim about the other Features, which stay `undetermined` and say so. The run records what started it and the Agent calls and tokens it spent. Cancelling it changes no map, and a failed run names the step it stopped in. The review is a diff of the draft against the map it was built on (`map-integrator/diff.ts`): each Feature added, changed or removed, the Feature domains, and the scope lines. A Feature that is split, merged or replaced shows as removed with what takes its place, never as a rename; a rename is a change of the name on one Feature id. The reviewer declines single items and approves the rest, and the write is exactly what is left. The approval names the map revision the review was shown against and is refused when the map is another.
_Avoid_: Map draft (the draft is what the **Map integrator** is handed), outline (that is Page **Planning**'s), map Discovery (as a second mechanism: it is Discovery's Feature map target)

**State chart enhancement**:
The explicit operation that adds the **State chart** a **Feature** is waiting for to a Page the wiki already holds (`map-generation/chart-enhancement.ts`). A person starts it for one Page and one `pending` chart link. It is never a new-Page proposal: **Planning** only adds Pages and must not rewrite one, and a rewrite made to carry a chart would replace prose nobody asked to change. CodeWiki chooses the chart id from the pending link's description, so the id is known before the chart exists and a binding can look for it. The run stops at a review holding the Page body as it is and as the **Agent** proposes it; approving it is a **Direct authoring** update of that one Page, refused if the Page changed since, so every rule of a Page write applies. Of the three results of **Discovery**'s Feature map target this is the third: a map change goes to the **Map integrator**, a new Page stays in Planning, and a chart for an existing Page comes here. The review shows the Page change as a line diff, and the approval names the Page revision the diff is against; discarding leaves the Page byte-identical.
_Avoid_: Chart regeneration, page repair (a repair fixes a Malformed Page), enrichment

**Binding**:
Turning a `pending` link of a **Feature** into a real one, after the publication that made its target succeeded (`map-integrator/binding.ts`). The **Feature map** and the Pages are separate files and are never written together, so a Feature is published first with `pending` links, and a link becomes real only once its Page or its **State chart** is on disk. Three publications end in a binding: a batch of generated Pages, once it is published and its **CrossLinks** are reconciled; the retry of one Page of a batch, which no batch event covers; and a **State chart enhancement**. All three share one check, which trusts nothing the publication reported except where to look: it reads the **Project id**, the Page at the slug and its id, the content on disk, the charts the Page really holds, the map revision and the Feature's links, and only then hands the **Map integrator** one draft. Binding is idempotent: a target that is already bound is left alone before any revision is compared, so a repeated callback writes nothing. A binding that is refused leaves the link `pending`, never removes a Page, and is recorded machine-locally (`.cache/feature-bindings.json`) so a person can retry it by itself, with no **Agent** call. A published Page takes the place of the Feature's oldest `pending` Page link, or is added when the Feature was waiting for none; a pending chart link is bound to the chart whose id CodeWiki derived from the link's description.
_Avoid_: Linking (a **CrossLink** is a link between Pages), attach, sync

**Map evidence**:
The **Reference**s a **Feature** cites directly, stored in the **Feature map** with their own captured hash and the source snapshot they were verified against. A capture is taken by one step (`drift/map-evidence.ts`), for one Reference of one Feature: the hash a Page's Reference gets over the same bytes, the commit it was read at, whether the cited file was committed and unchanged at that commit, and when. A Reference that does not resolve is refused by name and never stored as captured, and no caller or **Agent** supplies any of it. Until the **Map integrator** captures those, an entry is explicitly `uncaptured`: it names the Reference and claims nothing about it, so it is never read as **Fresh**, and it may say why it holds no capture. The Feature map is therefore a second owner of **Drift** evidence beside the Pages: a Feature's evidence never borrows a linked Page's **Freshness anchor**, and verifying one Feature never makes another **Fresh**. It never reaches the **Routing map**, so it never moves a file's **Coverage** tier. A **State chart**'s evidence is not Map evidence; it belongs to the owner Page.
_Avoid_: Feature references (a Page's `references:` are not these), map coverage, behavior coverage (a count of Features says nothing about completeness)

## Example dialogue

> **Dev**: A one-line implementation change made ten Pages Stale, but their explanations are still true. Should the refresh Agent rewrite them?
>
> **Maintainer**: No. It may propose `unchanged`, but it cannot silently mark them Fresh. Revalidate them explicitly if you made the change and can attest the prose still holds; otherwise apply localized Page refreshes and preserve everything unaffected.
>
> **Dev**: Should "Login flow" cover password reset too?
>
> **Maintainer**: No — those are two Flows. They share the User entity but their narratives are different. Make them separate Pages and cross-link.
>
> **Dev**: What if I just bump the line range on "Login flow" to also cover `resetPassword`?
>
> **Maintainer**: Don't — References should be symbol-anchored. A Flow page that cites `loginHandler` and `resetPasswordHandler` mixes two narratives. Two Pages, each citing the symbols that belong to its story.
>
> **Dev**: And the `src/auth/` Module page — does that go away?
>
> **Maintainer**: No, it stays. The Module page is for the reader who's navigating *by code location*; the Flows are for the reader navigating *by behavior*. Same code, two lenses. The Module page just lists exports and links back to the Flows.

## Flagged ambiguities

- "orphan" was used for two independent conditions — parentless in the **Navigation forest** (the Consolidation sense) and no inbound cross-link in the **Page graph** (the `isOrphan`/`OrphanPage` sense in code) — resolved in the vocabulary: **Orphan** keeps the forest meaning, the link-graph condition is **Unlinked**. `checkPageGraph` still uses `orphans`/`OrphanPage` for the link-graph condition; the rename to match is decided but unimplemented.
- "behind" is used for two independent relations — a *Page* behind the **Trunk** (its **Lag**, which is why Lag's _Avoid_ list excludes "commits behind") and a *checkout* behind a Page's evidence (**Checkout behind**) — resolved in the vocabulary: "behind" alone names neither. **Checkout behind** is always a checkout relative to a Page's evidence values, never a Page relative to the Trunk, and a Page's distance from the Trunk is its **Lag**. A Page can hold Checkout-behind References at Lag 0, and lag far behind the Trunk in a checkout that holds all of its evidence.
- "map" names three things: the **Routing map** (the derived index), the **Coverage map** (a drawing of Coverage) and the **Feature map** (the authored artifact and its view). "map" alone names none of them. In the compounds **Map integrator** and **Map evidence** it always means the Feature map.
- "capability" is used for two things: reusable code an Agent could call, and what a user can do with the app. Resolved in the vocabulary: the first is a **Capability**, the second is a **Feature**.
- "model" is what an **Agent** talks to (**Agent**, **Model Setup**). The Feature map design document calls a **State chart**'s identifier its "model id". The vocabulary says chart id, so that "model" keeps one meaning. A State chart's content is still its model, in the plain sense of the word.
- "project identity" is used for two things: the registry's canonical path, which identifies one checkout on one machine and is what a **Workspace** member is today, and the **Project id**, which identifies the project across checkouts and machines. "project identity" alone names neither.
