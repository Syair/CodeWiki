# ADR-0068: Diff refresh plans its Pages from a versioned impact policy

Status: Accepted (2026-10-07)

> **Builds on** [ADR-0002](0002-drift-detection-per-symbol-hash.md) (per-symbol hashes decide which cited declarations changed) and [ADR-0039](0039-incremental-page-refresh-and-explicit-revalidation.md) (refresh edits only what changed; Revalidation is an explicit attestation). **Stays inside** [ADR-0061](0061-new-dependents-are-an-import-bound-facts-first-signal.md)'s line: dependency reach is a textual mention over file-level import edges, never a call graph, and it feeds a review list, never a verdict. **Leaves** [ADR-0063](0063-unattended-wiki-sweeps-for-a-wiki-repository.md)'s "selection follows the verdict" **unchanged**: a plan only narrows what a sweep considers.

Until now, diff refresh refreshed the Pages that cite a changed file and that the drift check calls stale or broken. COD-210 asked whether symbol- and dependency-aware impact analysis could avoid Agent work without missing Pages a change made wrong. Optimizing is worth doing only once those misses are visible. So the analysis had to explain itself and fall back when it cannot see, and it had to be measured against gold before it became a default.

## Decision

**An impact plan is a pure function of (revision pair, changed files and symbols, Pages and their drift verdicts, import edges, policy). It records every decision with its reason, and a sweep or benchmark may scope its refresh to it.**

### The planner

- `planImpact` (`src/lib/drift/impact.ts`) does no I/O. `gatherImpactInput` (`impact-io.ts`) collects its inputs:
  - the changed files between the two revisions, relative to the source root and without the wiki;
  - the declarations each changed file's grammar sees as changed, added or removed;
  - every Page's References and the drift verdict of those that cite a changed file;
  - the files that import a changed file, from the import graph of the checkout, which should stand at `after`, and their importers in turn.
- **Direct Pages** cite a changed file. Under `symbol` and `expanded`, the reason comes from the drift verdict:
  - `direct-stale` and `direct-broken` are selected;
  - `direct-unknown` is selected too, since an unknown verdict counts as affected;
  - `direct-fresh` is excluded: the cited declarations hash the same.

  `file` selects every direct Page.
- **Dependency Pages** (`expanded`) cite a file that imports a changed file, and their confidence says how close the change came:
  - **1**: a cited declaration names a changed symbol;
  - **0.75**: the Page cites the importer as a whole file;
  - **0.5**: a cited declaration the analysis could not resolve, in an importer that names a changed symbol;
  - **0.25**: the importer names a changed symbol, but no cited declaration does;
  - **0.1**: the importer uses none of the changed names.

  Each further hop halves the confidence. A Page below `minConfidence` (0.5, so the 0.5 tier is kept) is excluded with its reason.
- **Propagation.**
  - `direct` looks for the changed names alone.
  - `closure` also follows a change through the importer's own declarations: if D names E and E names a changed symbol, D is reached, and the next hop looks for the declarations the change reached.

  This is ADR-0061's textual mention, applied inside one file that imports the changed one. It is not a parsed call graph and it changes no verdict.
- **Review, not refresh, for dependents.** Under `dependencies: "review"`, a Page that only the expansion reached is listed for a person, at no Agent cost. A Refresh is shown only a Page's own stale citations, never the change that reached it (`prepareRefresh`). So it would refuse a dependent with none, and edit one with older drift from unrelated evidence: the study's one affected dependent is the second kind. The planner does not check which, since it gathers drift only for Pages that cite a changed file. The exception is a Page that the expansion reached and that is also stale only through noise: it carries changed evidence and is refreshed.
- **Noise.** A Page stale only through noise is one where every stale Reference names a declaration whose code did not change (a comment edit, or a container whose change belongs to a member the Page neither cites nor names). It is refreshed by default. `revalidateNoise` would revalidate it instead. It stays off, because Revalidation is a person's attestation (ADR-0039) and a bot never attests (ADR-0063).
- **Conservative fallback.** When the analysis cannot see, the plan selects every Page citing a changed file (`fallback-broad`), clears its review list, and records why:
  - no import graph;
  - more than `maxChangedFiles` (200) changed files;
  - more than `maxExpandedPages` (20) dependents, under `dependencies: "refresh"` only. The ceiling bounds Agent work, and a dependent listed for review costs none, so under `review` the list stays and the plan notes that it is long.

  A changed file with no grammar selects the Pages citing it (`fallback-unsupported`). A changed file the import graph holds no edges into keeps its direct selection, and the plan notes that its dependents were not searched.
- **Identity.**
  - The policy is explicit and versioned (`IMPACT_POLICY_VERSION`), and the plan carries it whole.
  - `planId` is a sha256 over the plan. Each selected or reviewed Page has an `evidenceId`, the digest of the evidence chain that put it there.
  - The input order never changes a plan.
  - `uncertainty` says in words what the plan could not see.

### The default

`DEFAULT_IMPACT_POLICY` is `expanded` at depth 1 with `closure` propagation, `dependencies: "review"` and `revalidateNoise: false`. Edge kinds are import only, `minConfidence` is 0.5, and the ceilings are 200 changed files and 20 dependents. An unknown edge kind is refused, so a plan never names a policy it did not apply; a policy whose edge kinds leave out `import` stops at `symbol`'s selection and records an uncertainty note.

### Surfaces

- `codewiki sweep --since <rev>` plans the impact of the commits `git log <rev>..HEAD` lists, from the merge base of `<rev>` and HEAD, and sweeps only the Pages the plan selects. Each of those Pages still passes through its Freshness verdict, as with `--pages`.
  - The dry run, and the JSON record (`impact`), show each Page the plan selected, listed for review and excluded, with its reason, plus the estimate and what the plan could not see. Long lists show 20 and count the rest.
  - A `<rev>` that is not an ancestor of HEAD is recorded (`impact.since.ancestor: false`) and noted.
  - A revision that names no commit, one that shares no history with HEAD (a shallow clone) and one with several merge bases are usage errors.
  - An analysis that fails refuses the sweep, rather than silently sweeping more.
- `codewiki pr-body` and `codewiki pr --from` render the plan of a `--since` sweep, and put each review Page on the reviewer checklist (20 shown, the rest counted).
- `pnpm bench --impact <preset>` plans each diff case's refresh. Each trace gains an `impact-plan` event that names Pages by id, never by slug, since a slug is made from a title. The event keeps reasons, confidences and evidence digests, so it connects each refresh to the change that caused it.
- `pnpm bench:impact` replays `bench/impact-cases.yaml` under each policy with no Agent call, and scores the plans against gold.

## Evidence

`bench/DECISIONS.md` (COD-210; full report in git at `f13988f`) holds the study. In short, across 21 replayed commits of this repository, with 9 gold-affected Pages:

- Every refresh policy without closure propagation missed the same Page, which only a dependency reaches.
- Closure propagation catches that Page. As a refresh it selects 31 more Pages than `symbol` (67 against 36), but Refresh turns most of them away before any Agent call, the missed Page among them. It adds about 5 estimated Agent calls (38 against 33), all on Pages gold found unaffected, and fixes nothing.
- Routed to review, the default refreshes the same 36 Pages as `symbol` (33 estimated Agent calls) and surfaces all 9. It lists 101 Pages for review, 72 of them in one commit whose change reaches widely (`dirty-files-relative`).
- Depth 2 lists 145 Pages for review and finds nothing more.
- Plans were identical across three repeats. One analysis, which plans all 8 policies, took 1.6 s at p50.
- In a real-Agent run over the 16 cases the default selects Pages for (2 trials each), the default surfaced every affected Page in 32 of 32 trials against 30 of 32 for today's drift check, at about the same cost ($1.16 against $1.26). Revalidating noise instead cut the cost by 39% at the drift check's success.

## Considered and rejected

- **Refreshing dependents** (`dependencies: "refresh"`). A Refresh is shown only a dependent's own stale citations, never the change that reached it, so this buys nothing until a located refresh can be handed the change itself. Regenerating every dependent costs far more, and gold found almost all of them unaffected.
- **Depth 2 by default.** 44% more review items (145 against 101) for no recall in the study.
- **Revalidating noise automatically.** It would save Agent calls, but only a person attests.
- **A parsed call graph, or an Agent-judged impact pass.** The first is rejected by ADR-0061 and ADR-0024. The second spends Agent calls deciding where to spend Agent calls, and it is not deterministic.

## Consequences

- A review list exists only in the record of the sweep that produced it. Nothing persists it or clears it; a person acts on it and Revalidates or regenerates the Pages that no longer hold.
- `--since` is a scope, not a verdict. A Page the plan selects that its verdict sends elsewhere is reported as skipped, with what the verdict recommends.
- The cost estimate uses the mean of one measured diff case (`bench-20261007-0450-cda0`: 5 trials of 2 Pages, about 47k input tokens per Page, ranging from 8k to 89k) and counts a call only for a selected Page a Refresh would not turn away (`estimate.turnedAway` counts the rest). It is taken before the Freshness verdicts and `--max-pages`, so a sweep labels it as the plan's and says when it hands fewer Pages to an Agent. It is a planning figure, not a bill.
- Dependency reach reads the checkout, which `--since` takes at HEAD. An uncommitted edit to an importer is read as it stands, unlike the changed files, which come from commits only.
