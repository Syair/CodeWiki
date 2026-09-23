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
   change. Its `freshness` is the verdict the reader's banner shows, and
   `freshness.changed` lists the citations that no longer match
   (`freshness.unchecked` ones could not be compared, which is not a
   mismatch). If nothing
   the page *says* became wrong (e.g. an internal tweak that doesn't change
   the described behavior), the page's prose needs no
   rewrite — call **`revalidate_page`** with its slug or id instead. It
   re-resolves every Reference, recaptures hashes, and stamps verification
   separately from generation, without spawning an agent or touching the
   prose (ADR-0039). Use it only when you're the direct change-author and
   have actually read the page.
3. If a reference is `stale` and the prose is now wrong, **rewrite** the
   body: keep the page's voice and structure, update only what your change
   invalidated, fix citations (`<Citation path="…" symbol="…" />`) to symbols
   that exist *now*. First time authoring? Read `get_authoring_guide` — it
   carries the citation model, component vocabulary, and page-type intent.
   If the page instead has a dangling `<CrossLink>` (its `from` no longer
   names a real page — e.g. you renamed or removed the target), use
   **`repair_crosslink`** to re-point it at the renamed page's title or
   unwrap it to plain text (`to: null`) rather than hand-editing the link.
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
  All writes go through `save_page`, `revalidate_page`, or `repair_crosslink`,
  which stamp identity, provenance, and drift hashes/verification themselves.

## Recommended trigger: end of session, then the post-merge sweep

Run this skill's sweep yourself at the seam where your work completes — end
of session, or wrapping up a task. Freshness anchors (`revalidate_page`,
`save_page`) can only be captured on the trunk (ADR-0040): a branch sha can
be squashed away by the merge, leaving an unresolvable anchor. On a feature
branch you can still run `check_drift` and prepare rewrites, but the anchor
writes land once that work is on trunk. The authoritative catch-up point is
therefore the **post-merge sweep** — a whole-wiki `check_drift` run at the
local trunk tip after merge — not a per-branch pre-commit gate.

## Optional compatibility nudge

The npm package ships `codewiki-drift-nudge` (`bin/codewiki-drift-nudge.mjs`)
— a dependency-free script that prints which wiki pages cite your dirty files
and **always exits 0**. It predates ADR-0040's trunk-only anchor rule and is
kept as an optional reminder only (e.g. a git `pre-commit` hook, a Claude
Code Stop hook), not the recommended trigger — it can't tell you whether an
anchor write will actually succeed, and it has no notion of the post-merge
sweep. It never blocks a commit: wiki freshness is never worth failing a
human's commit for. For an external wiki, configure the same absolute
`CODEWIKI_TARGET` + `CODEWIKI_WIKI_DIR` pair used by `codewiki-mcp`.
