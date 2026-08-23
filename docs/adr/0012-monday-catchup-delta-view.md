# Monday catch-up: a delta view of what changed since you last looked

> **Removed (2026-08-23).** The catch-up surface saw no usage and was deleted outright — `/wiki/catchup`, `/api/catchup`, and `src/lib/catchup/` are gone, with no redirect. This goes further than ADR-0041's plan below: the Review queue was retired with it (never rehomed to `/wiki/review`, see ADR-0021), and the delta engine was deleted rather than kept for **Lag** — when Lag lands it counts against the trunk order directly (ADR-0040), or recovers the join from git history.

> **Superseded by ADR-0041.** `/wiki/catchup` is deleted and redirects to `/wiki/drift`. Its three jobs disperse: affected-pages-with-drift becomes **Lag** on each Page's own freshness banner, blind spots move to the **Coverage** view, and the Review queue moves to `/wiki/review`. The delta *engine* (`catchup/compute.ts`) survives — its git-diff-to-reverse-index join is what Lag counts with. The personal baseline (`lastReviewedSha`) is no longer a catch-up marker, but survives as the Review queue's growth cursor because ADR-0021's membership rule remains windowed; its bulk-accept control moves with that queue. At 20–30 commits/day a moving-window code digest is unreadable, and the trust question turns out to be asked per-Page while reading, not chronologically. This also revises VISION open question #1: the lead surface is the Page you are already on, not a weekly digest.

> **Extended by [ADR-0014](0014-demand-driven-expansion.md), [ADR-0015](0015-accumulation-triggered-consolidation.md), and [ADR-0021](0021-review-queue-for-autonomous-growth.md).** Catch-up gains a "grown by agents since you last looked" band fed by page **provenance** (0014); the consolidation trigger (0015) reuses this view's baseline-marker pattern with its own per-project marker; the grown-by-agents band becomes an interactive **Review queue** with per-page disposition (0021), and the baseline marker couples with a per-user reviewed-set.

VISION open question #1 leans toward the "Monday catch-up" trigger as the moment CodeWiki leads with: a developer opens the app after a week of agent merges and wants to be re-grounded fast. This ADR commits to that surface and fixes its shape.

## Decision

Add a **catch-up** view answering one question: *what changed in the codebase since I last reviewed the wiki, and which of my mental-model pages does it touch?* It is computed at view time from git plus the pages on disk — nothing new is persisted into `.codewiki/`.

The view has three parts, in priority order:

1. **Affected pages** — pages that cite at least one file that changed since the baseline, each carrying its current drift state (Broken > Stale > Fresh) and the list of cited files that moved. Sorted Flows-first (the highest-value page type per CONTEXT.md), then by drift severity. This is "your understanding may be out of date *here*."
2. **Blind spots** — files that changed since the baseline that **no page cites**. This is the dangerous quadrant: code the agents touched that your mental model has no coverage of at all. Grouped by top-level directory, capped, with the dropped count surfaced (never silently truncated).
3. **Headline** — commit count, changed-file count, and the baseline (`<sha> · <relative date>`), so the scale of the week is legible at a glance.

## Baseline marker

The catch-up is inherently personal — "since *I* last looked" — so the baseline is **per-user, per-machine, not committed**. It lives on the existing home-dir registry (`~/.codewiki/config.json`, ADR-0009) as `lastReviewedSha` / `lastReviewedAt` on each `Project`, not in the repo's `.codewiki/`. Two developers sharing a repo each keep their own marker; nothing about catch-up state lands in git.

- A **"Mark as caught up"** action advances `lastReviewedSha` to the current HEAD and stamps `lastReviewedAt`.
- **First run** (no marker yet): the baseline falls back to the *modal* `generated_at_sha` across pages — the commit most pages were generated at — i.e. "what changed since this wiki was built." If pages carry no usable sha (none generated, or not a git repo), the view reports a no-baseline state and invites the user to mark a baseline rather than inventing one.

## Why not just reuse the drift dashboard

The drift dashboard (ADR-0002 "check all") answers *"what is stale right now"* — every page versus its own `generated_at_sha`. Catch-up answers a different question against a **moving baseline the user controls**: *what landed since my last visit*, including **code with no page at all**, which drift can never surface because drift only inspects references that already exist. The two share the git-diff and reference-resolution machinery but are distinct lenses: drift is per-page maintenance, catch-up is a time-windowed activity digest with blind-spot detection.

## Boundaries

- **git required**, consistent with ADR-0002. No git baseline → no-baseline state, not a crash.
- The delta engine (`src/lib/catchup/compute.ts`) takes an explicit `sinceSha` and is pure with respect to that input, so it is unit-testable against fixture repos the same way `drift/check.ts` is. Baseline *selection* (marker vs modal sha) lives in the route, not the engine.
- Robustness rules match the rest of the wiki sweeps: a page whose frontmatter can't be parsed is skipped, not thrown; a hung git is bounded by the same `timeout` the drift exec calls now carry.
- v1 surfaces changed *files*, not changed *symbols*, for blind spots — symbol-level blind-spot detection (a changed function inside a file a page cites only partially) is a possible later refinement, noted but out of scope here.

## Consequences

- New `lastReviewedSha`/`lastReviewedAt` fields on `Project` (optional — older registries load unchanged).
- New `/api/catchup` route: `GET` computes the report, `POST {op:"mark-reviewed"}` advances the marker.
- New `/wiki/catchup` reader route. The home redirect (`/`) is unchanged for now; promoting catch-up to the default landing is a follow-up once the surface proves itself, to avoid disrupting the cold-start reader experience before the delta view has earned the front door.
