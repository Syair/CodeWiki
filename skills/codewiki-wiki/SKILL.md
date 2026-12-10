---
name: codewiki-wiki
description: >
  Read and directly author a CodeWiki wiki for the current repository. Use
  when you need to understand how this codebase works (architecture, flows,
  where a behavior lives) before answering or editing — and, when the wiki
  has no page for a concept you need, author one yourself through CodeWiki's
  live endpoint instead of guessing. Triggers: "how does X work here", "where
  does X live", onboarding to an unfamiliar repo, or any task that needs the
  system's mental model.
---

# CodeWiki: read and directly author the repo's wiki

This repository is documented by **CodeWiki** — a wiki of MDX pages in its
configured **wiki dir**, each citing the specific code it describes. The wiki
dir may be `<repo>/.codewiki` or a separate repository outside the source tree.
Prefer the wiki over re-deriving the architecture from scratch: it is faster
and it is anchored to real code.

## Before changing code across a Workspace

1. Use `get_workspace_impact` on the registered Workspace at
   `CODEWIKI_WORKSPACE_DIR`. Pass `version: 1`, a Project or Workspace member id
   as `member`, and an `input` with local commits, a provenance-bearing diff,
   or file, symbol and Feature seeds.
2. Inspect `coverage` and omissions in the summary's `structuredContent`.
3. Call `get_workspace_impact_detail` with `version: 1`, the complete
   `context` object, and selected item or evidence `ids`. Keep the same Workspace
   and local CodeWiki user state when expanding in a later process.
4. Read only the indicated code and revisions.
5. Widen the investigation where coverage is missing. Obtain a new summary
   if detail reports that the context changed or was evicted.

For standalone use, run
`codewiki workspace-impact summary --workspace <save-dir> --member <Project-id> commits <base> <head>`
or use `diff <base> <worktree|external> <file|->` or `seeds <file|->`.
Exit `3` returns versioned partial JSON. Expand with
`codewiki workspace-impact detail --workspace <save-dir> --context context.json <item-or-evidence-id>`.

## 1. Read — start from the routing map

Use the Live endpoint's `get_routing_map` first. It resolves the configured
source-root/wiki-dir pair without relying on the GUI's current project. If the
Live endpoint is unavailable and this repo has an in-repo `.codewiki/`, read
`.codewiki/index.json` directly as a fallback. The routing map is a committed,
derived index of every page. Each `pages[]` entry has:

- `id` — the page's immutable identity (cross-links and `save_page` updates use this)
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

Read Page bodies through `get_page`. It also returns the Page's `freshness`
(the same verdict the reader's banner shows), and a Page that is not up to date
arrives with one quoted line before its body. Take it seriously: a `stale` or
`broken` Page may describe code that has since moved, and `freshness.changed`
names the citations that no longer match. Check those with `get_source` before
you rely on what the Page says about them. `freshness.unchecked` lists
citations that could not be compared at all; they are not evidence of change,
so check them the same way rather than rewriting on their account.
`freshness.checkoutBehind` lists citations that were not compared because
their evidence is newer than this checkout. They are not evidence of change
either, and this checkout's source is older than the Page, so `get_source`
cannot settle them: never rewrite or revalidate on their account. An Area's
roll-up is coarse, so it can read `fresh` while `changed` is non-empty; read
`changed` either way. `references: 0` means nothing on the Page is
drift-tracked, so treat its claims as unverified (a Category cites nothing by
design; its children carry the sources). `freshness.basis` names the trunk
line Lag was counted on (`origin/main@<sha>`).

`freshness.recommended` uses the reader's repair names: `refresh` and
`regenerate` both mean rewriting the Page with `save_page` and its id,
`revalidate` means `revalidate_page`, and `investigate` means finding what
the missing code became before repairing the citations. On an Unattended
endpoint none of the first three maps to a tool: report the recommendation
instead. `freshness.alternates` lists the other actions the verdict permits
beside it.

**When `freshness.remedy` is set, stop.** This checkout cannot judge the Page:
its evidence is newer than your checkout, lies past a shallow clone's
history, or is missing from this clone of the code repository.
`recommended` is then null (still `investigate` for a Broken Page)
and `alternates` is empty: `refresh`, `regenerate` and `revalidate` map to
no tool. Make no `save_page` or `revalidate_page` write to that Page. Report
`freshness.remedy.instruction` to the user as it is worded (a pull, a
full-history fetch, or a fetch then a human's confirmation, in the code
repository), and treat the Page's claims as unverified against this checkout.
After that pull or fetch, `get_page` it again.

Under remedy `fetch-then-confirm` the wiki is not part of the code clone's
history (a Wiki repository), and the Page holds commits this code clone lacks (`freshness.missing`),
perhaps only newer than its last fetch. **You cannot confirm; tell the human
to fetch in the main checkout and confirm in CodeWiki** (with
`git --git-dir=<git common dir> fetch <remote>` where the repository has no
main checkout; a fetch from a linked worktree does not count), and hand them
the missing values. `freshness.humanOnly` lists the actions that become
theirs after that: none is a tool call for you. When `freshness.identityError`
is set, this clone is not the code repository the wiki documents: every
comparison was made against the wrong code, so report it and treat the Page's
freshness as unverified.

When a title scan misses, `search_wiki`
searches page *prose* and returns each match's best passage — send the
question as-is; passages containing every word rank first, and when none does
the best partial matches come back with the words each is `missing`. Then
`get_page` on a promising hit.

Before changing a file's exports, moving it, or adding a dependency, call
`get_file_imports` on it: importers and imports with weights, the import
cycles it sits in, and the pages citing the file *and each neighbor* — read
those pages, they carry the constraints an import edge cannot. `get_code_graph`
is the repository at a glance (load-bearing files, bridge files that join
otherwise separate parts of the code, cycles) for orienting before a
cross-cutting change. Both are read tools over the same import-graph
snapshot the Gap list uses, so what they tell you about a file's degree never
disagrees with `get_coverage`.

Before writing a new function or helper, call `capability_search` with what
it should *do* (intent words, not a guessed symbol name) — it checks whether
a documented reusable capability already covers it, so you export and call
the existing one instead of duplicating logic.

For an in-repo fallback only, Pages may be
read directly from disk — committed MDX with prose, a small set of components
(`<Citation>`, `<CrossLink>`, `<CodeEmbed>`, …), and frontmatter `references`
pointing at exact code.

## 2. Author — when the wiki has a gap (Direct authoring)

If you need a concept the wiki does not cover (no matching page, no relevant
`references`), write the page yourself through the **CodeWiki MCP live
endpoint** (`codewiki-mcp` — the `mcp__codewiki__*` tools). You are already in
the repo with context; you author the content, CodeWiki validates and stamps it.

1. **`check_dedup`** with the concept. `duplicate=true` ⇒ read the returned
   page (dedup-at-source is common and good); update it (`save_page` with its
   `id`) only if it's missing what you need. An Unattended endpoint
   (`CODEWIKI_MCP_AUTHORITY=unattended`, or `CI` with no authority variable)
   refuses every update with `status: "forbidden"`: report the page instead.
2. **Read the authoring guide** (`get_authoring_guide`) before your first
   save — citation model, component vocabulary, page types, title rule.
3. **`save_page`** with `{title, type, parentId?, body}` — MDX body *without*
   frontmatter; references derive from your `<Citation path="…" symbol="…" />`
   tags and every citation must resolve against real code you inspected.
   `status: "invalid"` carries precise errors: fix and resubmit. A HEAD off
   the trunk's line comes back as a tool error instead (no status), which no
   edit fixes: push, fetch, and retry from a commit on `origin/<trunk>`, as
   its message says.
   `status: "needs-checkout-remedy"` wrote nothing: report its message, and
   with code `evidence-missing` hand its `values` to a human as above.
4. After you *edit code*, run **`check_drift`** and repair the affected pages
   — see the companion `codewiki-drift-repair` skill.
5. If a page you read has a dangling `<CrossLink>` (its `from` title no
   longer names a real page), fix it with **`repair_crosslink`** — re-point
   it at the renamed page's title, or `to: null` to unwrap it to plain text
   if the target genuinely no longer exists. Don't hand-edit the link.
6. When your change adds, removes or reshapes something a user can do, read
   the **Feature map** with **`get_feature_map`** (one Feature in full with
   `feature`), then change it with **`edit_feature_map`** against the
   revision it returned: try `dryRun: true` first and read the diff. A
   hand-over names only the Feature the user goes on with as the source
   shows it, never a Feature that is merely named. A hand-over to another
   Workspace member's Feature is stored, unverified, in the Workspace's
   `workspace-map.json` at `CODEWIKI_WORKSPACE_DIR`, never in
   `feature-map.json`; without that variable such a hand-over is refused.
   Don't hand-edit `feature-map.json`. An Unattended endpoint has no
   `edit_feature_map`.
7. When you learn how this project works with another member of its
   **Workspace** or a system outside them, in a way the code does not spell
   out (a webhook, a queue, a cron job, a workflow in n8n or GitHub Actions),
   read **`get_workspace_map`** and record it: an External with
   **`edit_workspace_external`**, the link with
   **`edit_workspace_connection`**, both against the revision it returned.
   A user's next step from one Feature to another is a hand-over
   (`edit_feature_map`), not a Connection. What you write is marked
   unverified until a person approves it in the app. You can remove only
   an entry that is still unverified; to change an approved one, edit it
   (which puts it back up for review). These tools need
   `CODEWIKI_WORKSPACE_DIR`; without it they say no Workspace is configured,
   so skip this step. Don't hand-edit `workspace-map.json`.

The Live endpoint (`codewiki-mcp`) is the only agent write surface — there is
deliberately no HTTP fallback. If `codewiki-mcp` is not configured
in this session, work from what the files already give you and tell the user.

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
  All growth goes through `save_page` (`repair_crosslink` for CrossLink fixes).
- **Don't re-parent, merge, or delete pages** — structural change is
  Consolidation's, the human-gated flow.
- **Re-read** a new Page through `get_page` after a save before relying on it.

## Installing this skill

Ship this file to your coding agent's skills directory (e.g. an agent that reads
`SKILL.md` files from a skills folder). It is repo-agnostic — it works for any
repository CodeWiki has documented.
