# Drift repair at the point of change

> **Amended by [ADR-0039](0039-incremental-page-refresh-and-explicit-revalidation.md).** The direct change-author Agent may explicitly Revalidate an unchanged Page; a spawned Page-refresh Agent may only suggest that outcome.
>
> **Trigger superseded by [ADR-0040](0040-freshness-anchors-are-trunk-only.md).** The repair chain below is unchanged, but it may no longer run on a feature branch: a **Freshness anchor** captured off the trunk can be squashed out of existence, so anchors are trunk-only and the sweep moved to *after merge*. The pre-commit / session-stop trigger and the branch-local `codewiki-drift-nudge` described here are historical.

Drift is detected at view time and surfaced to a *human* — banners, `[regenerate]`, catch-up. But the agent that just renamed `loginHandler` is the best-positioned entity in the world to fix the pages that cite it: it knows the old name, the new name, and the intent, in the same session, before the knowledge decays. With **Direct authoring** (ADR-0027) giving external agents a write path, we close the loop: the thing that causes drift repairs it in the same breath. This is the strongest version of the product's premise — not a wiki with drift *detection*, but a wiki that doesn't drift.

**One new read tool, `check_drift(paths?)`, is the entire missing primitive.** The MCP surface can't currently answer "what did my edits break?" — `get_source` gives `citedBy` per file but no freshness verdict. `check_drift` takes source paths (defaulting to the git-dirty files in the source root) and returns the affected pages with per-reference status (**Stale**/**Broken**, which symbol, why), computed by the existing `lib/drift` pipeline. Everything else composes from existing tools: `check_drift` → `get_page` → rewrite → `save_page(id)`, and the page comes out **Fresh** by construction (ADR-0027 restamps sha and hashes at write time).

**The trigger sits at the seam where work completes — never per-edit, and never as a gate.** A per-edit hook would interrupt the agent mid-task to repair docs about code it is still changing. Instead the repair sweep runs once, at pre-commit or session-stop, over everything touched — matching drift's own semantics (measured against committed reality, `generated_at_sha`) and producing page rewrites that describe a coherent end-state, not an intermediate one. Packaging: a **skill shipped in the npm package** carries the workflow; an *optional* hook merely nudges ("3 pages went stale this session — run the repair skill"). The hook never blocks a commit: a hard freshness gate on human commits would get uninstalled within a week, and an uninstalled gate keeps nothing fresh.

**Broken pages are repairable by the direct author — a deliberate carve-out from ADR-0010.** The web UI refuses to regenerate a **Broken** page and offers `[investigate]`, because a spawned agent has nothing to anchor on when the cited symbol is gone. The direct author doesn't have that problem: it *moved* the symbol, so it knows where it went. `check_drift` reports Broken like any other state, and the agent may rewrite the page's citations via `save_page` with no extra gate — ADR-0027's strict validation guarantees the repaired citations resolve, and catch-up's delta view keeps the rewrite visible to the human.

We accept these costs:

- **An agent can rewrite a Broken page's citations wholesale, ungated.** The counterweights are strict validation (the new citations must resolve), catch-up visibility, and git history — not a review gate.
- **Freshness depends on agents actually running the sweep.** Nudge-not-gate means a lazy setup drifts exactly as before. That is the status quo, not a regression; the ceiling is raised, the floor is unchanged.

Considered and rejected:

- **Per-edit (PostToolUse) repair.** Too hot: interrupts mid-task and documents intermediate states.
- **A blocking pre-commit freshness gate.** Wiki freshness is never worth failing a human's commit; it would be disabled, then uninstalled.
- **Routing repairs through the Review queue.** Rejected in ADR-0027: mechanical repairs would flood the queue; catch-up's delta view is the honest surface for updates.
