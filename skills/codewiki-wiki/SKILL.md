---
name: codewiki-wiki
description: >
  Read and expand a CodeWiki wiki for the current repository. Use when you need
  to understand how this codebase works (architecture, flows, where a behavior
  lives) before answering or editing — and, when the wiki has no page for a
  concept you need, generate one via CodeWiki's expand endpoint instead of
  guessing. Triggers: "how does X work here", "where does X live", onboarding to
  an unfamiliar repo, or any task that needs the system's mental model.
---

# CodeWiki: read and expand the repo's wiki

This repository is documented by **CodeWiki** — a wiki of MDX pages under
`.codewiki/`, each citing the specific code it describes. Prefer the wiki over
re-deriving the architecture from scratch: it is faster and it is anchored to
real code.

## 1. Read — start from the routing map

Read `.codewiki/index.json` first. It is the **routing map**: a committed,
derived index of every page. Each `pages[]` entry has:

- `id` — the page's immutable identity (cross-links and the expand endpoint use this)
- `slug`, `path` — the file is `.codewiki/<path>` (e.g. `.codewiki/<slug>.mdx`)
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

Read page bodies directly from disk — committed MDX with prose, a small set of
components (`<Citation>`, `<CrossLink>`, `<CodeEmbed>`, …), and frontmatter
`references` pointing at exact code. **Reading does not need the CodeWiki server
running.**

## 2. Expand — when the wiki has a gap

If you need a concept the wiki does not cover (no matching page, no relevant
`references`), ask CodeWiki to generate a page for it instead of guessing.

1. **Find the running server**: read `~/.codewiki/server.json` → `url`.
   (Expanding needs the server; reading does not. If the file is absent the
   server isn't running — tell the user to start `npx codewiki`, and meanwhile
   work from what the files already give you.)
2. **POST `<url>/api/expand`** with JSON:
   ```json
   {
     "concept": "how retries back off in the job queue",
     "parentId": "<id of the page you were reading when you hit the gap (optional)>",
     "cwd": "<absolute path of THIS repository>"
   }
   ```
   - `concept` (required) — be specific; "how retries back off in the job queue",
     not "queue".
   - `parentId` (optional) — makes the new page a sub-page that *deepens* that
     page; pass it when the gap surfaced while reading a specific page.
   - `cwd` — pass this repo's absolute path so the page lands here even if the
     server is also serving other projects.
3. **Read the response** (the call blocks ~1 minute while it generates):
   - `{ "status": "exists", "page": { id, slug, title, url } }` — already covered;
     read `.codewiki/<slug>.mdx`. Expand dedups, so this is common and good.
   - `{ "status": "created", "page": { … } }` — a new page was generated; read it.
   - `429 { "status": "rate-limited", "retryAfterMs" }` — you're expanding too
     fast; back off and rely on what exists.

## Rules

- **Read before you expand.** Most "gaps" are already covered under a different
  title — check the routing map and `byFile` first.
- **Expand only genuine gaps relevant to your current task.** Don't pre-emptively
  document the whole repo; each expand spawns a generation and spends the user's
  agent quota (there is a soft rate cap).
- **Never hand-edit `.codewiki/*.mdx` or `index.json`.** Pages are generated and
  the map is derived; hand-edits desync them. Grow the wiki only through expand.
- **Re-read** the new page from disk after an expand before relying on it.

## Installing this skill

Ship this file to your coding agent's skills directory (e.g. an agent that reads
`SKILL.md` files from a skills folder). It is repo-agnostic — it works for any
repository CodeWiki has documented.
