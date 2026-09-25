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

   `checkoutBehind` counts the pages citing those files whose evidence is
   newer than this checkout. They are not listed, and a listed reference with
   `notCompared` was held out for the same reason: this working tree is older
   than the code they describe, so nothing here can judge them. Pull or
   fast-forward the trunk, or check out `origin/<trunk>`
   (`git switch --detach origin/main`), then run `check_drift` again.
2. For each affected page, **`get_page`** (by id) and read it against your
   change. Its `freshness` is the verdict the reader's banner shows, and
   `freshness.changed` lists the citations that no longer match
   (`freshness.unchecked` ones could not be compared, which is not a
   mismatch).
   - **If `freshness.remedy` is set, stop.** This checkout cannot judge or
     stamp the page: `recommended` is null (still `investigate` for a Broken
     page) and `alternates` is empty. Make no `save_page` or `revalidate_page`
     write to it, and report `freshness.remedy.instruction` as worded: a pull,
     a full-history fetch, or a fetch then a human's confirmation.
   - **Under remedy `fetch-then-confirm`, hand the values to a human.** The
     wiki is not part of the code clone's history (a Wiki repository) and the
     page holds commits this code clone lacks (`freshness.missing`); they may simply be newer than its
     last fetch. Only a human can confirm they were never on the trunk, after
     fetching in the code repository's main checkout (or with
     `git --git-dir=<git common dir> fetch <remote>` where it has none; a
     fetch from a linked worktree does not count), so give them the values
     and the instruction. `freshness.humanOnly` lists the actions that are
     theirs alone: none is a tool call for you.
   - **If `freshness.identityError` is set, stop and report it.** This clone
     is not the code repository the wiki documents, so every comparison was
     made against the wrong code.

   If nothing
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
   page is **Fresh by construction**. What the other outcomes of `save_page`
   and `revalidate_page` mean (nothing was written in any of them):
   - HEAD is not on the trunk's line: `revalidate_page` answers
     `status: "invalid"`, and `save_page` a tool error (no status), each
     saying so. Your commit is not on `origin/<trunk>` yet: the error ends
     "push it, fetch, and retry", or, for a commit merged in off the
     first-parent line, names the `git switch --detach` or
     `git merge --ff-only` to run. From a feature branch, wait for the merge.
   - `status: "needs-checkout-remedy"` — this checkout cannot stamp past the
     evidence the page already holds. Report the `message`, which says how to
     move the code repository; do not retry. With code `evidence-missing`,
     hand the `values` to a human as in step 2.
   - `status: "forbidden"` — the endpoint runs Unattended and never updates
     an existing page. Report the page and what your change did to it.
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
- **Never confirm missing evidence, or work around a remedy.** A remedy is
  the code repository's to fix, and missing evidence a human's to confirm in
  CodeWiki. No tool of yours can do either, and a retry is refused the same
  way.
- **Unattended endpoints only create.** An endpoint started with
  `CODEWIKI_MCP_AUTHORITY=unattended` (or under `CI` with no authority
  variable) lists no `revalidate_page` and answers every `save_page` update
  `forbidden`: report the affected pages instead of repairing them. A
  pipeline sets the variable explicitly in the server entry's `env`, since
  an MCP host need not pass `CI` through.

## Recommended trigger: end of session, then the post-merge sweep

Run this skill's sweep yourself at the seam where your work completes — end
of session, or wrapping up a task. Freshness anchors (`revalidate_page`,
`save_page`) are captured only from a commit on the first-parent line of the
trunk's Tracking ref, `origin/<trunk>` (ADR-0040, ADR-0059): a branch sha can
be squashed away by the merge, and so can a commit that exists only on your
local trunk. **Push before stamping**: an unpushed commit is refused until you
push it, fetch, and retry. On a feature branch you can still run
`check_drift` and prepare rewrites, but the anchor writes land once that
work is merged and this checkout sits on `origin/<trunk>` (pull or
fast-forward the trunk, or `git switch --detach origin/main`). The
authoritative catch-up point is therefore the **post-merge sweep** — a
whole-wiki `check_drift` run at the trunk tip after merge — not a per-branch
pre-commit gate.

The wiki may live in the code repository (`.codewiki/` committed with the
code) or in a wiki repository of its own; the sweep is the same in both.
Only a human's Reference repair in the reader (re-pointing a citation from
the drift panel) differs: it works on a code feature branch only in the
first layout. With a separate wiki repository it stamps where the Reference
now lives, so it needs the trunk like every other write.

## Optional compatibility nudge

The npm package ships `codewiki-drift-nudge` (`bin/codewiki-drift-nudge.mjs`)
— a dependency-free script that prints which wiki pages cite your dirty files
and **always exits 0**. It predates ADR-0040's trunk-only anchor rule and is
kept as an optional reminder only (e.g. a git `pre-commit` hook, a Claude
Code Stop hook), not the recommended trigger — it can't tell you whether an
anchor write will actually succeed (the commit must be pushed to the trunk's
Tracking ref, and the checkout must not be older than the page's evidence),
and it has no notion of the post-merge sweep. It never blocks a commit: wiki
freshness is never worth failing a human's commit for. For a wiki repository
of its own, configure the same absolute `CODEWIKI_TARGET` +
`CODEWIKI_WIKI_DIR` pair used by `codewiki-mcp`.
