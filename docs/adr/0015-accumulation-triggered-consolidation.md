# Accumulation-triggered consolidation

Expansion (ADR-0014) grows leaf pages on demand. Left unchecked, the forest sprawls: near-duplicate pages, orphans piling under roots, sibling clusters with no hub. **Consolidation** is the counterforce. The user framed it as a "cron job," but two constraints reshape what that can mean: there is no always-on server, and structural change is proposal-gated.

**No daemon — accumulation-triggered, surfaced on open.** CodeWiki is an ephemeral npx server (ADR-0008): nothing runs while it is closed, so a real background cron is impossible. And consolidation is proposal-gated (below), so it needs the user at a UI to approve regardless — a cron running while the app is shut would only queue proposals for the next visit. So "cron" becomes: track pages-added-since-last-consolidation cheaply (the **Routing map** plus a per-user marker, like catch-up's `lastReviewedSha`); when the user opens the app and the wiki has grown past a threshold, offer a consolidation review. This reuses ADR-0012's "since you were away" rhythm and adds no new runtime. We rejected a **self-scheduled CLI subcommand** (`codewiki consolidate` wired into OS cron — setup burden, runs headless without the UI it needs, proposals still wait for the next visit) and a **persistent daemon mode** (`serve --watch` — contradicts ADR-0008's ephemeral ethos for a benefit on-open delivery already provides).

**Proposal-gated — the one flow where AI proposes structural change.** Consolidation is the *only* place AI proposes merge / move / new-hub; the user approves before anything is written. This *amends* ADR-0003. ADR-0003 reserved merge/split/rename/delete for the user; we keep the user as the only actor who *commits* those, but now AI may *propose* them — a natural extension of ADR-0003 already letting AI *propose* new pages. The review surface reuses the `/wiki/plan` two-pane review pattern (ADR-0011) rather than a new surface; a proposal is a list of typed operations the user can accept, edit, or drop.

**Operation set: merge, re-parent, form new hubs — no split in v1.** Candidates are detected cheaply from the routing map (reference overlap → merge candidates; no-parent → re-parent candidates) and an agent judges the proposal. Consolidation may:

- **Merge** near-duplicate pages into one (reference union + inbound link rewrite — see below);
- **Re-parent** orphan or mis-filed pages under the best existing parent;
- **Create a new grouping (hub) page** when a sibling cluster has no natural existing parent — the literal "regroup together," forming a group rather than only re-filing into an existing one.

We excluded **split** (breaking an overgrown page into parent + children) from v1: it rewrites content and redistributes references — the largest blast radius and the hardest proposal to review confidently — and it exceeds the stated "consolidate and regroup" need. Adding it later is non-breaking.

**Merge is ordered and transactional.** A merge dissolves a page whose code still exists — outside ADR-0003's rule that a page is removed "only when all references are Broken." The proposal-gate is what permits it. We chose **rewrite-then-delete** over a tombstone/redirect table: consolidation rewrites every inbound `id`-based cross-link and reference to the merge target, **verifies**, and *only then* deletes the dissolved page and its `id`. The ordering is the safety property — a crash mid-merge must leave links pointing at a *still-alive source*, never at nothing. We accept that saved or external URLs to a merged page will 404; this is recoverable (the content lives in git history) and consistent with ADR-0013, where a slug is location, not identity.

**Git is the undo.** Every consolidation apply is a commit, so a regretted regroup is a `git revert`. This is the backstop that makes a gated-but-powerful structural operation safe to ship.

We accept these costs:

- **Review burden scales with the op set.** Merge + re-parent + new-hub is more to vet than re-parent alone; mitigated by the `/wiki/plan` review surface and per-operation accept/drop.
- **Merge transactional ordering** must be implemented carefully (rewrite → verify → delete), since generation is otherwise non-transactional in v1.
- **The first Consolidation run doubles as the ADR-0013 migration** — initial `id`/parent assignment for the existing flat pages. One operation, two jobs.

Considered and rejected:

- **A real cron / daemon.** No always-on process exists (ADR-0008); on-open delivery covers the need.
- **Autonomous structural change with git-only undo.** Considered as the governance model this session and rejected in favor of the proposal-gate; structural churn between reviews is the thing the product most needs to prevent (ADR-0003's spirit).
- **Tombstone + redirect on merge.** Keeps old URLs alive but carries a growing redirect table; the user chose rewrite-then-delete and accepted the URL-breakage trade.
- **Including split in v1.** Largest blast radius, hardest review, beyond the stated need.
