---
name: codewiki-wiki
description: >
  Read and expand a CodeWiki wiki for the current repository. Use when you need
  to understand how this codebase works (architecture, flows, where a behavior
  lives) before answering or editing — and, when the wiki has no page for a
  concept you need, author one through CodeWiki's live endpoint instead of
  guessing. Triggers: "how does X work here", "where does X live", onboarding to
  an unfamiliar repo, or any task that needs the system's mental model.
---

# CodeWiki: read and expand the repo's wiki

This repository is documented by **CodeWiki** — a wiki of MDX pages in its
configured **wiki dir**, each citing the specific code it describes. The wiki
dir may be `<repo>/.codewiki` or a separate repository outside the source tree.
Prefer the wiki over re-deriving the architecture from scratch: it is faster
and it is anchored to real code.

## 1. Read — start from the routing map

Use the Live endpoint's `get_routing_map` first. It resolves the configured
source-root/wiki-dir pair without relying on the GUI's current project. If the
Live endpoint is unavailable and this repo has an in-repo `.codewiki/`, read
`.codewiki/index.json` directly as a fallback. The routing map is a committed,
derived index of every page. Each `pages[]` entry has:

- `id` — the page's immutable identity (cross-links and the expand endpoint use this)
- `slug`, `path` — the file is `<wikiDir>/<path>` (for an in-repo wiki,
  `.codewiki/<slug>.mdx`)
- `title`, `type` — one of `flow` | `overview` | `module` | `glossary`
- `parent` — the parent page's id in the navigation forest (`null` = a root)
- `references` — the code file paths this page covers

The top-level `byFile` map inverts that: code file path → ids of the pages
covering it.

Navigate with it:

- *"How does &lt;behavior&gt; work?"* → scan `pages[].title` and `references` for the
  area, then open those `.mdx` files.
- *"What documents `src/foo/bar.ts`?"* → look up `byFile["src/foo/bar.ts"]`.
- Follow `parent` to read a page in the context of its parent; follow
  `<CrossLink>` tags in the prose to related pages.

Read Page bodies through `get_page`. When a title scan misses, `search_wiki`
searches page *prose* and returns each match's best passage — send the
question as-is; passages containing every word rank first, and when none does
the best partial matches come back with the words each is `missing`. Then
`get_page` on a promising hit.

Before changing a file's exports, moving it, or adding a dependency, call
`get_file_imports` on it: importers and imports with weights, the import
cycles it sits in, and the pages citing the file *and each neighbor* — read
those pages, they carry the constraints an import edge cannot. `get_code_graph`
is the repository at a glance (load-bearing files, cycles) for orienting
before a cross-cutting change.
For an in-repo fallback only, they may be
read directly from disk — committed MDX with prose, a small set of components
(`<Citation>`, `<CrossLink>`, `<CodeEmbed>`, …), and frontmatter `references`
pointing at exact code.

## 2. Author — when the wiki has a gap (Direct authoring, ADR-0027)

If you need a concept the wiki does not cover (no matching page, no relevant
`references`), write the page yourself through the **CodeWiki MCP live
endpoint** (`codewiki-mcp` — the `mcp__codewiki__*` tools). You are already in
the repo with context; you author the content, CodeWiki validates and stamps it.

1. **`check_dedup`** with the concept. `duplicate=true` ⇒ read the returned
   page (dedup-at-source is common and good); update it (`save_page` with its
   `id`) only if it's missing what you need.
2. **Read the authoring guide** (`get_authoring_guide`) before your first
   save — citation model, component vocabulary, page types, title rule.
3. **`save_page`** with `{title, type, parentId?, body}` — MDX body *without*
   frontmatter; references derive from your `<Citation path="…" symbol="…" />`
   tags and every citation must resolve against real code you inspected.
   `status: "invalid"` carries precise errors: fix and resubmit.
4. After you *edit code*, run **`check_drift`** and repair the affected pages
   — see the companion `codewiki-drift-repair` skill.

If `codewiki-mcp` is not configured in this session, fall back to the running
web server's expand endpoint: read `~/.codewiki/server.json` → `url` and
`localToken`, then `POST <url>/api/expand` with header
`x-codewiki-local-token: <localToken>` and body
`{ "concept", "parentId?", "cwd" }` — it generates the page for you (blocks
~1 minute; dedups the same way). If neither is available, work from what the
files already give you and tell the user.

## Rules

- **Read before you write.** Most "gaps" are already covered under a different
  title — check the routing map, `byFile`, and `check_dedup` first.
- **Pick real gaps.** `get_coverage` classifies every source file against the
  wiki (documented / mapped / unmapped) and returns a `gaps` worklist ranked
  most-load-bearing first — choose from its top rather than guessing.
- **Author only genuine gaps relevant to your current task.** Don't
  pre-emptively document the whole repo.
- **Never hand-edit Page MDX or `index.json`, wherever the wiki dir lives.**
  Pages carry stamped
  identity and drift hashes and the map is derived; hand-edits desync them.
  All growth goes through `save_page` (or the web server's expand).
- **Don't re-parent, merge, or delete pages** — structural change is
  Consolidation's, the human-gated flow.
- **Re-read** a new Page through `get_page` after a save before relying on it.

## Installing this skill

Ship this file to your coding agent's skills directory (e.g. an agent that reads
`SKILL.md` files from a skills folder). It is repo-agnostic — it works for any
repository CodeWiki has documented.
