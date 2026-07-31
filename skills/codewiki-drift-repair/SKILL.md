---
name: codewiki-drift-repair
description: >
  Repair the CodeWiki wiki pages your code changes made stale or broken, in
  the same session as the change (ADR-0028). Use at the seam where a unit of
  work completes — before committing, or when wrapping up a coding task in a
  repo that CodeWiki documents. The wiki may be in-repo or in a separately
  configured wiki directory. Triggers: about to commit code changes,
  "update the wiki", "fix stale docs", a nudge saying pages went stale, or
  finishing any task that edited source files a wiki page cites.
---

# CodeWiki: repair drift at the point of change

You just changed code. You are the best-positioned agent in the world to fix
the wiki pages that cite it: you know what changed, what it's called now, and
why. This skill closes that loop through CodeWiki's MCP live endpoint
(`codewiki-mcp` — the `mcp__codewiki__*` tools).

**Run the sweep at the seam where work completes** — before a commit, or when
a task wraps up. Never after every file edit: mid-task code is an
intermediate state, and a page describing it would be wrong by the time you
finish.

## The sweep

1. **`check_drift`** (no arguments — it defaults to the files dirty against
   HEAD; pass `paths` to scope it). It returns every page whose References
   cite your changed files, with a per-reference verdict:
   - `fresh` — cited content unchanged; nothing to do.
   - `stale` — the cited code's content changed. The page's prose may now be
     wrong; rewrite what your change invalidated.
   - `broken` — a cited symbol or line range no longer resolves. You likely
     renamed, moved, or deleted it — **you know where it went**, so repair the
     citation to point at the new name/location (or drop it if the concept is
     gone).
2. For each affected page, **`get_page`** (by id) and read it against your
   change. If nothing the page *says* became wrong (e.g. an internal tweak
   that doesn't change the described behavior), a rewrite may still be
   warranted just to refresh the stamps — resubmitting the same body via
   `save_page` restamps the page Fresh.
3. **Rewrite** the body: keep the page's voice and structure, update only what
   your change invalidated, fix citations (`<Citation path="…" symbol="…" />`)
   to symbols that exist *now*. First time authoring? Read
   `get_authoring_guide` — it carries the citation model, component
   vocabulary, and page-type intent.
4. **`save_page`** with the page's `id`, its `title`/`type` (unchanged unless
   your change genuinely renames the topic), the rewritten `body`, and the
   page's `capabilities` carried over (updated if your change altered the
   reuse surface — the submitted list fully replaces the old one). Validation
   is strict: every citation must resolve, so a successful save means the
   page is **Fresh by construction**.
5. Re-run **`check_drift`** on the same paths and confirm the affected pages
   now report `fresh`.

## Rules

- **Same session, work-completion seam.** Repair when the change is done —
  not per-edit, not "later" (later is when the knowledge decays).
- **Broken pages are yours to repair.** The reader's UI refuses to regenerate
  a Broken page because a fresh agent has nothing to anchor on. You don't
  have that problem — you moved the symbol. Repair the citations directly.
- **Don't re-parent, merge, or delete pages.** Those are structural changes
  and belong to Consolidation (the gated flow). `save_page` will reject a
  parent change; leave duplicates to the human's Consolidate surface.
- **Don't gold-plate.** Update what your change invalidated; don't rewrite
  healthy sections, and don't create new pages unless your change introduced
  a genuinely undocumented subsystem (then `check_dedup` first).
- **Never hand-edit Page MDX or `index.json`, wherever the wiki dir lives.**
  All writes go
  through `save_page`, which stamps identity, provenance, and drift hashes.

## Optional nudge hook

The npm package ships `codewiki-drift-nudge` (`bin/codewiki-drift-nudge.mjs`)
— a dependency-free script that prints which wiki pages cite your dirty files
and **always exits 0**. Wire it wherever you want a reminder (a git
`pre-commit` hook, a Claude Code Stop hook, a CI step). It never blocks a
commit: wiki freshness is never worth failing a human's commit for. The nudge
is the reminder; this skill is the repair. For an external wiki, configure the
same absolute `CODEWIKI_TARGET` + `CODEWIKI_WIKI_DIR` pair used by
`codewiki-mcp`.
