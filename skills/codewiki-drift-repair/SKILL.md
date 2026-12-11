---
name: codewiki-drift-repair
description: >
  Repair the CodeWiki wiki pages your code changes made stale or broken, in
  the same session as the change. Use at the seam where a unit of
  work completes — before committing, or when wrapping up a coding task in a
  repo that CodeWiki documents. The wiki may be in-repo or in a separately
  configured wiki directory. Triggers: about to commit code changes,
  "update the wiki", "fix stale docs", a nudge saying pages went stale, or
  finishing any task that edited source files a wiki page cites.
---

# CodeWiki: repair drift at the point of change

You changed the code, so you know what moved and why. Repair the wiki Pages
that cite it through the Live endpoint (`codewiki-mcp`, the
`mcp__codewiki__*` tools). The tool descriptions and results define every
verdict, status and refusal: act on them as worded. This skill carries only
the judgment they cannot.

## When

- Once, where a unit of work completes: before a commit, or when wrapping up
  a task. Not after each edit: mid-task code is an intermediate state, and a
  Page describing it would be wrong by the time you finish.
- Freshness stamps come only from a commit on the first-parent line of
  `origin/<trunk>`, so push before stamping. On a feature branch, run
  `check_drift` and prepare the rewrites; they land in the post-merge sweep
  at the trunk tip, which is the authoritative catch-up point. A clean trunk
  checkout has no dirty files, so there pass the paths the merged change
  touched (or run `codewiki sweep --since <rev>`).

## The sweep

1. `check_drift` (no arguments: the files dirty against HEAD; after a merge,
   the changed paths). A `checkoutBehind` above 0 means this checkout is older
   than some citing Pages, which it then cannot list: update it (pull, or
   `git switch --detach origin/<trunk>`) and run `check_drift` again.
2. `get_page` each listed Page and read it against your change. If its
   `freshness` has a `remedy` or an `identityError`, write nothing to it and
   report what the result says.
3. If nothing the Page *says* became wrong, `revalidate_page` it. Otherwise
   `save_page` with its `id` and its `capabilities` carried over: keep its
   voice and structure, change only what your change invalidated, and point
   citations at where the code lives now. A `broken` citation is yours to
   fix, because you moved the symbol. A dangling `<CrossLink>` goes through
   `repair_crosslink`.
4. Run `check_drift` on the same paths again; the Pages should read `fresh`.

## Rules

- Don't gold-plate. Leave healthy sections alone, and add a Page only for a
  subsystem your change introduced (`check_dedup` first).
- Never hand-edit Page MDX, `index.json` or `feature-map.json`, wherever the
  wiki dir lives.
- Re-parenting, merging and deleting Pages belong to Consolidation, which a
  human runs.
- When a tool refuses, or names a step only a human can take (a fetch and a
  confirmation, a pull), report it as worded. Don't retry or work around it.
- If the endpoint lists no `revalidate_page`, it runs Unattended: report the
  affected Pages instead of repairing them.
