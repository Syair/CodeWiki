# Demand-driven expansion: selection actions and the agent skill

> **Amended (2026-09-03).** Feature 2's expand endpoint (`POST /api/expand`, `expandConcept`) is retired — no in-repo caller ever called it (the skill's documentation-gap path never shipped against it, and Feature 1's Selection→expand runs through `/api/generate/page` instead, provenance `selection`). Agent-driven growth against the Live endpoint runs through `save_page` (Direct authoring, ADR-0027) rather than a dedicated expand tool. Feature 1's selection actions (Find related, Expand) and the governance seam below are unaffected.

> **Amended (2026-11-06): one generation transport.** The request-bound streaming route `/api/generate/page` is retired. Every web generation surface — the New page and freshness dialogs, reformat, the Page graph's missing Page, and Selection→expand (provenance `selection`) — starts the project's process-owned generation run at `/api/generate/run` (COD-195), so leaving the page no longer kills the Agent mid-write. The run validates the same body and chooses between creating and regenerating the same way.

Generation today is top-down only: the **Outline pass** authors a page graph (ADR-0007, ADR-0011). This ADR adds **Expansion** — bottom-up growth that *deepens* the wiki at a specific anchor, triggered either by a human **Selection** in the reader (Feature 1) or by an external coding **Agent** that hits a documentation gap (Feature 2). Both build on the identity/hierarchy model in ADR-0013.

**Governance seam: additive is autonomous, structural is gated.** Adding a new page (selection expand, agent expand) runs without a review gate and is reversible via git; merge/split/move stays proposal-gated (ADR-0015). This *amends* ADR-0003. ADR-0003 already permitted AI to *add* new pages and reserved merge/split/rename/delete for the user; we broaden only the **trigger** for an add — from "the outline pass" to "a selection or an agent" — and keep the user as the only actor who *commits* a destructive structural change. Additive growth was never the thing ADR-0003 was protecting; unconstrained *re-organization* was.

**Feature 1 — selection actions.** A reader text **Selection** floats two actions:

- **Find related** runs the selection against the **Routing map** and shows matching pages as cross-links. It is **read-only** — no agent spawn, no page mutation. Its second job is redundancy prevention: see what already covers a concept before generating a new page for it.
- **Expand** generates a **Sub-page under the current page**, seeded to *deepen the parent*: the agent receives the selected text **plus** the parent's title, the prose around the selection, and the parent's reference list as the starting code anchor, and is instructed to drill *down* into that area (pulling adjacent code only if the selection demands it). This keeps the child code-anchored (VISION's "every claim cites code" bar) and makes the forest *mean* something — a child semantically elaborates its parent, which ADR-0015's consolidation can later rely on. It reuses `generate-page.ts` and the global default Agent (no per-run modal — the selection *is* the precise control).

**Feature 2 — agent skill + expand endpoint.** CodeWiki ships a skill (a `SKILL.md` a user installs into their coding agent) that instructs the agent to read `.codewiki/` plus the routing map to ground itself, and to call the **expand endpoint** when it needs a concept no page covers. This **inverts the integration direction of ADR-0006**: there, CodeWiki spawns agents; here, an external agent calls *into* CodeWiki, which then spawns a generator agent. Two agents, opposite directions.

- **Read = filesystem + routing map.** Always available, server-independent, structured (frontmatter `id`/`parent`/`references` + prose). No read API is built.
- **Expand = `POST {concept, parentId?, anchor?}`, retrieve-or-generate, blocking.** The server first checks the routing map for existing coverage; if found, it returns the existing page (`status: "exists"`) — **dedup at the source**, the primary guard against agent-driven sprawl. Otherwise it generates synchronously (non-SSE — a blocking call suits an agent's tool-call model better than an event stream), stamps **provenance `agent-expand`**, writes the page as a Sub-page of `parentId` (deepening, exactly like Feature 1's Expand), and returns it (`status: "created"`).
- **Server discovery.** The npx shim (ADR-0008) binds a dynamic `127.0.0.1` port and advertises it nowhere. So CodeWiki writes its live URL to a known file (e.g. `~/.codewiki/server.json`) on boot, and the skill reads it to find the endpoint. Expand requires a running server; read does not.
- **Target resolution across projects.** Because one process serves multiple registered projects via a mutable global `currentPath` (ADR-0009), the expand request carries the calling repo path and the endpoint resolves its target against the registry — **not** the global `currentPath` — so an agent working in one project never generates into another.

**Provenance and audit.** Every page records **Provenance** (`outline | selection | agent-expand`) in frontmatter. Agent-grown pages surface in `/wiki/catchup` as a distinct "grown by agents since you last looked" band — reusing ADR-0012's delta surface, which already answers "what changed while I was away." [ADR-0021](0021-review-queue-for-autonomous-growth.md) makes that band interactive: a **Review queue** where `selection` and `agent-expand` pages get per-page accept / edit / merge (handed off to consolidation) / discard, with disposition tracked in a per-user reviewed-set. A soft, configurable cap on `agent-expand` creations per window (same spirit as ADR-0007's concurrency bound) prevents a runaway agent from burning subscription quota. The audit is asynchronous and never blocks the agent mid-task.

We accept these costs:

- **The expand path couples to server uptime and the discovery file.** Reading does not, so the common case degrades gracefully.
- **Blocking generation holds the agent's tool call ~1 minute.** Acceptable — agents already tolerate long tool calls, and the alternative (async job + poll) is more protocol for the skill to implement.
- **Provenance + rate-cap plumbing** across frontmatter, the catch-up view, and the expand route.

Considered and rejected:

- **Generate an inline explanation for Find-related.** Produces un-cited prose that can drift — against VISION's "never silently hallucinate" trust bar. Find-related stays retrieval-only.
- **HTTP read API for the skill.** Couples *all* agent reads to server uptime and the discovery file, to serve rendered content the agent doesn't want (it wants source + references, which the files already give).
- **Always-generate, no dedup on expand.** Pushes all sprawl control downstream onto Consolidation; an agent that re-reads after each expansion spawns near-duplicates. Retrieve-or-generate stops it at the source.
