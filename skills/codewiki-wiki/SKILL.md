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

This repository is documented by CodeWiki: MDX Pages in its wiki dir, each
citing the code it describes. Work through the Live endpoint (`codewiki-mcp`,
the `mcp__codewiki__*` tools). Its tool descriptions, results and
`get_authoring_guide` define every field, verdict and refusal, so act on them
as worded. This skill carries only the judgment they cannot.

## Read before you work

- Start from `get_routing_map`, or `search_wiki` with the question as asked,
  then read Pages with `get_page`. Without the Live endpoint, read the wiki
  dir's `index.json` and MDX files directly, and tell the user the endpoint
  is not configured.
- A Page that is not fresh is unverified where its `freshness` says so:
  check those citations with `get_source` before relying on them. A
  `freshness` with a `remedy` or an `identityError` means this checkout
  cannot judge the Page: write nothing to it and report what it says.
- Before changing a file's exports, moving it or adding a dependency, call
  `get_file_imports` on it and read the Pages it lists for the file and its
  neighbours: they carry constraints an import edge cannot.
- Before writing a new helper, `capability_search` for what it should do.
- For a known low-risk local change, inspect the diff and source directly.
  For a public contract or unknown consumers, use `get_workspace_impact_hint`
  if enabled, or `codewiki workspace-impact hint`. Verify leads in source.
  Use `get_workspace_impact_expansion` only if anchors are insufficient.
  For full review use `get_workspace_impact` and `get_workspace_impact_detail`.
  Search beyond gaps and trace downstream behavior. Refresh a stale context
  at most once, discard its ids and report any unresolved scope.

## Author only real gaps (Direct authoring)

- Write a Page only for a concept your task needs and the wiki lacks. Most
  gaps are covered under another title: check the routing map and
  `check_dedup` first. When choosing what to document, take the top of
  `get_coverage`'s gap list rather than guessing.
- Read `get_authoring_guide` before your first `save_page`, and cite only
  code you inspected. Re-read a saved Page with `get_page` before relying
  on it.
- After editing code, repair the Pages it made stale (the
  `codewiki-drift-repair` skill).
- When your change adds, removes or reshapes something a user can do,
  update the Feature map (`get_feature_map`, then `edit_feature_map` with a
  dry run first). A user's next step from one Feature to another is a
  Hand-over there. How this project works with another Workspace member or
  an outside system (a webhook, a queue, a cron job, a workflow) is an
  External or a Connection on the Workspace map.

## Never

- Hand-edit Page MDX, `index.json`, `feature-map.json` or
  `workspace-map.json`, wherever the wiki dir lives: the tools stamp
  identity, provenance and drift hashes that a hand edit desyncs.
- Re-parent, merge or delete Pages: that is Consolidation, which a human
  runs.
- Document the whole repository pre-emptively.

Install by copying this file into your coding agent's skills directory; it
works for any repository CodeWiki documents.
