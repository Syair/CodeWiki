# CodeWiki — Vision & Brief

> Brainstorming document. Captures what's locked, what's still open, and the reasoning behind the framing. Not a spec.

## The Problem

Two years ago you understood your codebase. Then AI agents started shipping. PR #47, #48, #49 — most are mostly fine. You skim. You approve. Six months later, 60% of the code was written by something that wasn't you, and you couldn't draw the architecture if someone paid you.

**The codebase has stopped being a thing you *understand* and become a thing you *administer*.**

This isn't a documentation problem. Doxygen / JSDoc / auto-reference docs already exist. The real problem is that the human mental model has decoupled from the code, and the rate of decoupling now exceeds the rate at which humans can re-couple by reading PRs.

## The Goal

**Give the human back the mental model. The AI writes the code. The human keeps the understanding.**

CodeWiki is the layer that lets ownership of a codebase survive 10× code volume.

## What It Is

A web app that:

1. Reads a local codebase
2. Asks Claude to produce a **page graph** describing the *system* (not the filesystem)
3. Renders those pages Notion-style — readable, hyperlinked, deep-linked back into the code
4. Tracks staleness — each page knows which commit it was generated from, and **how far behind** the trunk it has fallen since (ADR-0041)
5. Regenerates incrementally as the code drifts — only pages whose references shifted

Pages are markdown files in a wiki dir the user owns, ordinarily its own git repository outside the documented codebase (ADR-0023/0040). CodeWiki's own in-repo `.codewiki/` is the exception, kept as a worked example.

## Core Differentiators

- **vs. Doxygen / JSDoc / TSDoc** — narrative pages explaining *flows* and *why*, not symbol manifests
- **vs. DeepWiki / Sourcegraph** — user-owned, version-controlled content stored in its own wiki dir; regenerable; drift-aware
- **vs. Notion / Confluence** — knows the code, links into specific lines, never goes stale silently
- **vs. just asking Claude in a chat** — the mental model is *persistent*, *navigable*, and *visibly tied to a specific commit*

## Page Model

Pages are **not** a 1:1 mirror of the directory tree — that model fails for cross-cutting concerns. Two independent structures sit over the pages (see ADR-0013):

- The **link graph** — pages cross-link each other freely (many-to-many) and cite code. *Not* a tree.
- The **navigation forest** — what the sidebar renders: multiple **roots**, each page nested under at most one **parent**. A **sub-page** *deepens* its parent.

Every page carries an immutable **id** (identity that survives moves and merges; the slug is just location) and one of four content **types** — now metadata rather than a navigation grouping, but still ordered by how much mental model they carry:

1. **Flow / Concept** — cross-cutting narrative (e.g. "Login flow", "Request lifecycle"). Spans multiple files. *This is where mental model actually lives.* **Highest priority.**
2. **Overview** — what this codebase is, at a glance
3. **Module** — anchored to a directory/package; a natural hub for the Flows that touch it. Necessary reference, less interesting.
4. **Glossary** — key domain terms and types

Each page carries frontmatter:

```yaml
---
id: 01J8Z...            # immutable; cross-links & routes resolve by this
title: Login flow
type: flow              # metadata only (drift sort, outline bias)
parent: 01J8A...        # forest parent; absent ⇒ this page is a root
role: content           # content | area | category (structural axis, ADR-0032)
provenance: outline     # outline | selection | agent-expand | direct | structural
generated_at_sha: a1b2c3d
references:
  - src/auth/login.ts:12-80
  - src/auth/session.ts
  - src/api/middleware/auth.ts:40-120
---
```

The `references:` list is the linchpin. It enables:

- **Forward index** (page → code): readers click any range to see the source inline
- **Reverse index** (file → pages-that-document-it): materialized into the **routing map** (`<wikiDir>/index.json`) — a committed, derived index regenerated on every structural change, and the offline contract an external agent reads to navigate the forest and find coverage gaps
- **Drift detection**: captured symbol hashes are compared with current source; **Lag** separately counts relevant trunk commits since the Page's Freshness anchor

## Read Experience

Notion-style three-pane:

- **Left sidebar** — the **navigation forest**: Category shelves and Area roots with their sub-pages nested beneath (type-grouping retired — see ADR-0013; "Recently changed" retired with catch-up — ADR-0041)
- **Center** — rendered page with breadcrumbs and an explicit freshness banner carrying **Lag**: `Stale · 2 of 7 citations changed · 47 commits over 3 weeks · [Refresh] [Regenerate]` — one recommended action with the alternates live beside it (ADR-0039/0041)
- **Right slide-over** — clicking a code reference opens the source inline, syntax-highlighted, anchored to the line range
- **Selection toolbar** — selecting text in a page floats two actions: *find related* (jump to existing pages that cover it) and *expand* (generate a sub-page that deepens it). See ADR-0014.

Custom markdown blocks:

- `[[Page Name]]` — wiki cross-link
- `src/foo.ts:42` or `src/foo.ts:40-120` — code reference pill
- Embedded file previews

## Generation Flow

Two-pass:

1. **Survey** — Claude reads the tree, package manifests, READMEs, and a sample of key files to understand the system shape
2. **Outline** — Claude proposes a page graph; user reviews and confirms before per-page generation runs

The whole-codebase Survey turned out to be the *bootstrap* case only. An established wiki plans off deterministic evidence instead: mechanically-built **planning slices** from the live Gap list and import edges, scouted in parallel by bounded Agent runs, merged into a reviewable batch (ADR-0034/0044). The confirm gate is unchanged — only what feeds it got cheaper.

Subsequent maintenance is **Drift-aware**: compare each Page's captured Reference evidence with current source, use Lag to prioritize the whole-wiki post-merge sweep, and refresh or regenerate only affected Pages.

Beyond this top-down pass, the wiki also grows **bottom-up** (ADR-0014): a reader selection or an external agent can **expand** it with a sub-page that deepens a specific anchor — additive and autonomous, with dedup-at-source so the same concept isn't generated twice. Because on-demand growth sprawls, an accumulation-triggered **consolidation** (ADR-0015) periodically *proposes* merges, re-parenting, and new grouping pages for the user to approve on open. The governing seam: **growth is autonomous; structural change stays gated.**

## v1 Scope — Locked

| | |
|---|---|
| Input | Local folder path only (git repo required — see ADR-0002) |
| Generation | Repository-aware Agents: user-installed CLIs (`claude`, `codex`) discovered on `PATH`, plus explicitly configured API adapters with bounded source tools (initially DeepSeek-V4-Flash) — see ADR-0006/0042 |
| Storage | MDX files in a user-owned wiki dir, ordinarily its own git repo outside the documented codebase (ADR-0004/0023). Shared wiki policy — `trunk`, repair thresholds — lives in `policy.json` there; personal and machine-local state stays on the home-dir registry (ADR-0041) |
| UI | Docs-site reader over a **navigation forest** (ADR-0005/0013); read-mostly, with a selection toolbar that triggers expansion (ADR-0014). On-disk format is MDX so the bulk of each page stays hand-editable as prose. |
| Generation flow | Two-pass (survey → outline → confirm → generate) |
| Staleness | Per-page `generated_at_sha`; per-symbol hashes for drift detection (see ADR-0002); Fresh / Stale / Broken sub-states. Paired with **Lag** — trunk commits touching cited files since the page's freshness anchor — because a state without a magnitude can't tell you whether you're one commit behind or a hundred (ADR-0041). Anchors are trunk-only (ADR-0040) |
| Page identity | Immutable per-page **id**; cross-links/routes resolve by id, slug is location (ADR-0013). AI adds pages freely; only the user *commits* merges/splits/deletes, though AI may *propose* them (ADR-0003 as amended, ADR-0015) |
| Page priority | Flows ≫ Overview ≫ Modules ≫ Glossary — now a *content* priority (metadata), not sidebar grouping; navigation is the forest (ADR-0013) |
| Distribution | npm package; `npx @syair/codewiki` starts a local Next.js server and opens the browser (see ADR-0008). Electron/Tauri wrap deferred past v1. |
| Growth | Bottom-up **expansion** from reader selection plus external-agent **Direct authoring** through `save_page`; additive, autonomous, dedup-at-source (ADR-0014/0027) |
| Maintenance | Accumulation-triggered **consolidation** proposes merges / re-parenting / new hubs on open; user approves, git is the undo (ADR-0015) |
| Indexing | Committed, derived **routing map** (`<wikiDir>/index.json`); materializes the reverse index and is the offline contract for agents (ADR-0013) |
| Agent access | Skill (installed into the user's coding agent) uses the `codewiki-mcp` Live endpoint to read source/wiki state and Direct-author genuine gaps through `save_page`; the endpoint resolves an explicit source-root/wiki-dir pair and never consults the GUI registry (ADR-0020/0027, COD-104) |

## Tech Stack

- Next.js 16 (App Router) + TypeScript + Tailwind 4
- shadcn/ui (Base UI) for the shell
- MDX with a capped component vocabulary for page bodies; Mermaid for diagrams; `react-markdown` available for non-MDX rendering paths
- Shiki for code syntax highlighting
- Generation uses one Agent port. CLI adapters spawn user-installed Agents via `node:child_process`; API adapters use Node-runtime HTTP plus bounded repository tools (see ADR-0006/0042).
- `fast-glob` + `ignore` for repo scanning that respects `.gitignore`
- No client state library: shared client state is `useSyncExternalStore` over small module singletons, everything else is local component state

## Open Questions

The framing is locked. The prioritization isn't. Before committing to UX shape:

### 1. What's the primary user trigger? — **Answered (ADR-0041): none of these. It's the page you're already reading.**

The original three candidates:

- **(a) Monday catch-up on AI activity** — user opens the app after a week of agent merges, wants to be re-grounded fast → optimize for delta view, blind-spot surfacing
- **(b) Cold-start on an unfamiliar repo** — user inherited / forked / is auditing → optimize for great Overview + Flow pages
- **(c) Pre-review / pre-deploy audit** — user is about to ship and wants change-set framing tied to specific commits

We led with (a) and shipped it (ADR-0012). At 20–30 commits/day it does not survive: a chronological digest of 600+ commits a month is unreadable, and the trust question turns out not to be chronological at all. Nobody asks "what changed last week?" — they ask *"can I rely on this page, right now?"*, and they ask it **while reading that page**.

So the lead surface is not a screen you remember to visit. It is the freshness banner on every page, carrying **Lag** — how far behind the trunk this page has fallen — paired with its drift state (ADR-0041). Trust becomes ambient rather than a ritual. Catch-up is deleted; `/wiki/drift` is the one maintenance surface.

(c) partly returns, but on the far side of the merge: ADR-0040 moved wiki repair to a post-merge sweep on the trunk. A pre-merge freshness *gate* stays rejected — ADR-0028's reasoning holds at any seam.

### 2. How rich should staleness tracking be in v1?

- Per-page commit pin + diff-aware regen (matches the thesis, more to build)
- Whole-wiki snapshot per generation (simpler, less satisfying)
- Skip in v1 (risky — drift detection *is* the product)

### 3. Where does the "what changed" signal come from?

- Local git (works offline, captures every merge regardless of author)
- PR-aware via GitHub API (richer narrative, AI-vs-human signal, but contradicts v1 "local only")
- File mtime fallback (works in non-git dirs, less precise)

### 4. How does the user shape the outline?

Auto-detect-then-confirm is locked, but:

- Does the user see the outline as an editable list, or as a graph?
- Can they remove proposed pages, or only approve as-is?
- Can they *add* pages by typing a concept ("document the rate limiter")?

### 5. Trust & verification

If "regain control" is the goal, the wiki must never silently hallucinate. Open questions:

- Should every claim in a page cite a specific line range? (Strict citation mode)
- Should the user be able to "verify" a page — re-run Claude against just the references and check for drift between what's written and what the code says?
- What happens when Claude is uncertain? Does it say so, or fabricate confidently?

## Out of Scope for v1

- Free-form editing of wiki *prose* in-app (generating **new** sub-pages via selection/agent expansion is now in scope — ADR-0014 — but hand-editing existing prose is not)
- GitHub / GitLab remote ingest
- Multi-user / hosted version
- Additional native API providers beyond the explicitly configured DeepSeek adapter
- Real-time updates (e.g. watching the filesystem)

## Current State

*As of 2026-09-03.*

- **Shipped and published** — `@syair/codewiki` is on npm (`0.1.2` latest; `main` sits at `0.2.0`). `npx @syair/codewiki [path]` (ADR-0008): `bin/codewiki.mjs` finds a free port, runs the standalone bundle `pnpm build:dist` assembles into `dist/`, registers/selects the target project, writes `~/.codewiki/server.json` for skill discovery, and opens the browser (suppressed by `--no-open` / `CODEWIKI_NO_OPEN` / headless Linux)
- **Reader** — three-pane docs site at `/wiki/<title>--<id>` (ADR-0005): the sidebar is the **navigation forest** (Category shelves, Area roots, nested sub-pages; type-grouping and "Recently changed" both retired), MDX with the locked component vocabulary, Shiki citation peek via `/api/source` with reverse-index "Also cited by", selection toolbar, knowledge graph at `/wiki/graph` — now chartered as a structure diagnostic rather than a navigation surface (ADR-0051)
- **Hierarchy, growth, consolidation — all merged** — immutable ids + flat storage with a derived navigation forest + routing map (ADR-0013), **Categories** as the bounded semantic top tier with `role` as the structural axis (ADR-0032), accumulation-triggered **consolidation** at `/wiki/consolidate` (ADR-0015) including Refresh Areas (ADR-0030). All page writes now flow through one **Publication** module that alone stamps identity, provenance, and drift evidence (ADR-0047)
- **Expansion** — reader-selection growth starts a process-owned generation run (`/api/generate/run`) with provenance `selection`; the dedicated `/api/expand` endpoint was deleted (d83347c, 2026-09-03) as a redundant second path. Agent-side growth is **Direct authoring** through the Live endpoint's `save_page` (ADR-0027)
- **Drift + Lag** — per-symbol `body_hash`/`signature_hash` captured at write time, re-resolved via web-tree-sitter WASM grammars for TS/TSX/JS/Python/Go/Rust/Java (ADR-0001/0002); Fresh/Stale/Broken rolled up worst-wins with the Area softening (ADR-0048). **Lag** is built (`src/lib/wiki/freshness/lag.ts`): first-parent trunk commits touching cited files since the page's freshness anchor, anchors trunk-only (ADR-0040). One shared **freshness verdict** (`freshness-verdict.ts`) picks the recommended repair — Refresh / Regenerate / Revalidate / Investigate — and both the page banner and `/wiki/drift` render it, so they can no longer disagree (ADR-0039/0041)
- **Coverage** — live tri-state accounting (Unmapped / Mapped / Documented) over a mechanical file universe, never committed, with the import-degree-ranked **Gap list** at `/wiki/coverage` and the file-centric **Coverage map** at `/wiki/coverage/map` (ADR-0029). Areas are bootstrapped from Louvain communities of the import graph (ADR-0022)
- **Planning** — the lifecycle-aware **Planning Module** at `/wiki/plan` (ADR-0034): deterministic planning **slices**, parallel Area/Boundary **scouts** under one Agent capacity semaphore (ADR-0036), micro-slice subdivision for oversized scopes (ADR-0044), a restart-safe **handoff frontier** that closes cross-batch workflows (ADR-0046), a durable proposal queue with personal planning decisions, and bounded authorization (ADR-0038)
- **Ask** — `/wiki/ask`, a read-only grounded synthesis overlay over the shared read operations; slugs are validated against the routing map and quotes against page bodies server-side, and a miss becomes a Gap-list offer instead of a guess (ADR-0052)
- **Agents** — CLI detection/invocation for `claude` and `codex` (ADR-0006) plus the DeepSeek API Agent with bounded read-only repository tools (ADR-0042), every invocation carrying a `none`/`scoped`/`full` repository-access policy (ADR-0043). Configured at `/wiki/models`
- **Live endpoint + skills** — the stdio MCP server (ADR-0020) serves the routing map, pages, source windows, coverage/gap list, dedup and capability search, drift checks, and the import-graph reads (ADR-0053), with validated `save_page` / `revalidate_page` / `repair_crosslink` writes. Two portable `SKILL.md` files ship in the package (wiki authoring, drift repair), plus the always-exit-0 `codewiki-drift-nudge` hook (ADR-0028)
- **Monday catch-up shipped, then removed** — `/wiki/catchup` (ADR-0012) delivered the delta from a per-user baseline into *affected pages* and *blind spots*. **ADR-0041 decided its deletion**, and the removal landed 2026-08-23 as an outright one: the route, API, delta engine, and the Review queue (ADR-0021) are gone, with no redirect. Affected-pages-with-drift became **Lag** on each page's own banner; the "blind spots" idea was not ported — Coverage's three tiers and its Gap list answer that question in the vocabulary that stuck (ADR-0029)
- **Multi-project switcher shipped** (ADR-0009); machine-local registry under `~/.codewiki/`
- Dogfooded: `.codewiki/` holds CodeWiki's own generated wiki, and doubles as the e2e fixture
