# Review v1 — stage 0: sample inventory and exploratory replay

Date: 2026-10-28. Repository at `d503b53` (main). Plan: `docs/plans/review-v1-implementation-plan.md`, stage 0.

**Result in one paragraph.** The whole non-merge history (520 commits) holds **11 Agent-confirmed missed-change cases**, 8 uncertain ones and no human-confirmed one. All 11 are the development set: this stage looked at them, so none can serve as held-out data. Discovery used the three deterministic sources (Wiki co-citation, import plus name mention, identifier occurrence) in a naive order. It found 8 of the 12 gold locations that lie outside the diff. One of those 8 came from Wiki co-citation alone. The lists ran from 23 to 683 candidates (median 267), and no gold location ranked in the top 10. Whether co-citation helps is **unknown**. One hit on development cases proves nothing either way.

## Scan scope

| Step | What was read | Count |
| --- | --- | --- |
| History | Every non-merge commit, 2026-06-04 … 2026-10-18 (`git log --no-merges`) | 520 |
| Fix cue | Subject matched the fix-word pattern (fix, regress, revert, miss, broke, restore, wrong, bug, correct, keep, stop, guard, follow, still, instead, no longer, handle, honour, respect, again, drop, refuse); `triage-pool.tsv` | 145 |
| PR record | Merged PRs on GitHub (`gh pr list`), with their commits, reviews and comments | 120 |

The plan asked for the last 200 commits first and more history only if samples were few. A first pass over the last 200 (`mine-candidates.mjs`) produced 1,161 X→Y pairs from blame and a 40-commit window, far too many to read. It also showed that most fixes predate the window. The keyword pool was then taken over all 520 commits instead. `mine-candidates.mjs` reproduces the 200-commit pass; its output is not committed.

The PR record adds little. The 120 merged PRs carry **0 GitHub reviews and 0 inline review comments**. Review happened outside GitHub, so no review comment can serve as a cue. 25 PRs contain follow-up commits with a fix cue, and every one of those commits is already in the pool.

**What the cue misses.** A fix whose subject has none of the cue words never entered the pool. Recall of the scan is therefore unknown. The pool reached fixes that adapt an unchanged symbol inside a file X touched (R09, R11). That kind of location was in the triage definition from the start, so "missed change" never meant only "missed file".

## Labelling

Each pooled commit Y was triaged by a subagent, six batches in parallel, under one written definition:

- **Missed change**: X changed a contract, a related location L needed adapting and was not adapted, and Y adapted it.
- **Self-bug**: Y fixes lines X wrote itself.
- **Not a fix**: features, refactors, reports, test-only work, perf, reverts, and defects older than any identifiable X.

Claude then re-read X and Y for every row the triage called missed-change or uncertain, plus one perf row whose shape fit (R08). The other rows were read once, so a missed change wrongly rejected there is possible.

| Status | Rows | Note |
| --- | --- | --- |
| confirmed | 11 | Agent-confirmed (triage, then re-check). **Not human-confirmed.** |
| uncertain | 8 | Unsettled X, a deliberate deferral, or a wording-only consequence; reasons in `inventory.jsonl` |
| rejected | 127 | 36 self-bugs, 91 not-a-fix (the triage's own categories) |

"Agent-confirmed" means two passes by the same model family. Nothing in this directory is a human gold label. Each case's evidence pack for a human is `git show <x>`, `git show <fix>` and the gold `problem` sentence.

**Independence.** R06 and R07 miss the same function (`treesitter.ts#appNodeModules`) under two different X commits; any split must keep them in one partition. R03 and R08 share X (`dcec0df`, a 54-finding audit commit). That leaves 10 distinct X events and 10 distinct missed-location groups.

## Confirmed cases (development set)

| Case | X → fix | X changed | X did not adapt |
| --- | --- | --- | --- |
| R01 | `d74c084` → `667cc36` | `publish()` re-reads the Page under the lock and throws a new `PageRevisionConflict` | `commit.ts#commitChange` still overwrote disk unchecked; `http.ts#toResponse` mapped the new error to 500 |
| R02 | `aa80117` → `372dec2` | `useGeneration().cancel` now DELETEs the project's generation run | `RegenerateModal`'s close effect cancelled the run on every reader mount |
| R03 | `dcec0df` → `28917ce` | Symbol resolution returns a tied pick flagged `ambiguous` | capture, `resolveCapabilityAnchors`, `resolveReferencesStrictly` and `proposeForSymbol` kept treating it as a clean match |
| R04 | `4fdaa5d` → `2c094d9` | Revalidation stamps added, cleared on Page refresh | `savePage`'s Direct-authoring update kept them |
| R05 | `aae31fa` → `6cdf5f8` | New static route `/wiki/coverage` | `read.ts#RESERVED_SLUGS` not extended, so a Page with that slug was hidden |
| R06 | `6f67aae` → `77e5eba` | MCP server runs with cwd at the target repository | `treesitter.ts#appNodeModules` still searched only `process.cwd()` |
| R07 | `d9c0c23` → `dcec0df` | Vendored packages moved to `dist/node_modules` | the same lookup still searched beside the bundle |
| R08 | `dcec0df` → `898d133` | `/api/search-index` sends an ETag and `no-cache` | `CommandPalette` kept `cache: "no-store"`, so a 304 was never possible |
| R09 | `77b7793` → `fdb9358` | Stamping writes choose their line from `resolveTrackingRef` | its `null` still meant both "none" and "git could not answer" |
| R10 | `7a5947a` → `6ec4c8d` | The shown tip became the Trunk basis tip | `measuredAt` and `CountedAtLine` still printed the local trunk's name |
| R11 | `9f9ff73` → `4e2d120` | The drift sweep caches results unless the sweep degraded | `probeSymbol` swallowed resolver errors, so transient failures were cached as Unknown |

`cases.json` holds only the analyzer input for each case: `before` = X's parent, `head` = X, the commit-pair comparison, and the wiki at `before`. `gold.json` holds the fix, the problem and the locations, and is read only for scoring. The replay opens it after discovery has returned. The wiki snapshot at X's parent exists for every case (16 to 176 content Pages). No case needed today's wiki.

## Exploratory replay

`replay.ts` (run with `node bench/experiments/review-v1/build.mjs && node .bench/review-v1-replay.mjs`) checks out `head` and `before` as detached worktrees and releases both afterwards. It then runs three sources:

- **wiki**: content Pages citing a unit the diff touched, and their other References. A Page's body Citations are used when it has any, its stored frontmatter list otherwise.
- **import**: ADR-0068's one-hop importers that name a changed symbol, at the declarations the mention reaches.
- **occurrence**: `find_references` uses of changed or removed names outside the diff, at their enclosing declaration.

Results per case are in `replay/<id>.json` and `replay/summary.json`. The order is naive: by number of sources, then alphabetical. **It is not a proposed ranking.**

| Case | Candidates (wiki / import / occurrence) | Wiki only | Gold location: found by, rank |
| --- | --- | --- | --- |
| R01 | 434 (193 / 138 / 199) | 166 | `commitChange`: import, 277 · `toResponse`: none exact, same file via wiki |
| R02 | 219 (41 / 15 / 177) | 39 | `RegenerateModal`: inside the diff |
| R03 | 554 (263 / 145 / 322) | 179 | `capture` 169, `resolveCapabilityAnchors` 193, `resolveReferencesStrictly` 194 (all three sources); `proposeForSymbol` 88 (import, occurrence) |
| R04 | 185 (112 / 41 / 68) | 92 | `savePage`: all three, 12 |
| R05 | 57 (35 / 5 / 28) | 29 | `RESERVED_SLUGS`: none |
| R06 | 23 (16 / 0 / 7) | 16 | `appNodeModules`: none |
| R07 | 58 (10 / 11 / 51) | 6 | `appNodeModules`: none |
| R08 | 554 (263 / 145 / 322) | 179 | `CommandPalette`: inside the diff |
| R09 | 683 (226 / 224 / 372) | 185 | `resolveTrackingRef`: occurrence, 52 |
| R10 | 315 (78 / 46 / 234) | 64 | `measuredAt`, `CountedAtLine`: inside the diff |
| R11 | 267 (135 / 56 / 137) | 108 | `probeSymbol`: **wiki only**, 170 |

Totals over the 16 gold locations:

- **4 lie inside a symbol the diff itself changed** (R02, R08, R10 ×2). The fix was an unchanged line inside a changed component or function. Symbol-level discovery cannot list such a location as "other code to look at", and the reviewer already sees the symbol in the diff. Finding the stale line inside it needs reading within the changed symbol. That is explanation work for the Agent stage, **to be implemented**, and not a zero for these sources.
- **8 of the 12 others were found exactly** by at least one source: wiki 4, import 6, occurrence 6. Without the wiki the count is 7 of 12. The one location only co-citation found is R11 `check.ts#probeSymbol`: a Page cites `probeSymbol` beside the cache code X changed, and no import edge or name reaches it.
- **4 were found by no source**: R01 `toResponse`, R05 `RESERVED_SLUGS`, R06 and R07 `appNodeModules`. Their links run through framework conventions (a Next.js route directory against a reserved-slug list), build output paths, and an error class mapped at the HTTP boundary. Import edges, names and the Pages of the time do not carry those links.
- **No gold location ranked in the top 10.** The best was rank 12 (R04). The others ranked 52 to 277.

Other observations:

- **The lists are long.** The median is 267 candidates, and 6 to 185 of each list are wiki-only. Most of that comes from broad Pages and large commits: R03 and R08 are one 54-finding commit. Reading burden, not recall, is the first problem stage 1's ranking must address.
- **Body Citations and frontmatter References disagree** on 15 to 75 Pages per snapshot. Mostly the frontmatter list is longer, the legacy Pages ADR-0060's regeneration targets. Discovery used body Citations, as the plan prefers, and reported the disagreement without fixing it.
- **Two-hop importers were not used.** One hop only, as the plan sets for v1.
- **Time without an Agent** was 3 to 39 s per case. Most of it is the drift check inside `gatherImpactInput`, which the Review module does not need.

## What stage 0 settles and what it does not

- **The real sample is small**: 11 Agent-confirmed cases, 10 independent X events, all in the development set. No held-out real case exists. Stage 2 can keep a held-out set only from cases mined later (new history) or from another repository. Until then the honest result for "co-citation improves discovery" is **not shown**, whatever the development numbers say.
- **The co-citation evidence so far is one exact hit** (R11) not reachable by the other sources, against 6 to 185 wiki-only candidates per case. That is a reason to keep the source and to rank it carefully. It is not evidence of benefit.
- **Missing pieces to build, not zeros to score**: ranking (stage 1, on these development cases), reading inside a changed symbol (the Agent stage), and links outside code structure (route directories, build paths). The last is outside v1's three sources. The cases that need it stay misses and are reported as misses.
- **Human confirmation is still owed** for every confirmed case before any of them is called gold. The labels here are Agent-confirmed.
- **No synthetic set was built.** The plan allows one only where removing a change provably breaks behaviour, ideally shown by a regression test. That proof was not attempted in this stage, and no synthetic result stands in for the real-case conclusion.

## Files

| File | Contents |
| --- | --- |
| `triage-pool.tsv` | The 145 pooled commits |
| `triage.jsonl` | The triage pass, one row per pooled commit |
| `inventory.jsonl` | Final status per row (`build-inventory.mjs` rebuilds it from the triage plus Claude's re-check) |
| `cases.json` | Analyzer input only |
| `gold.json` | Scoring only |
| `replay.ts`, `build.mjs` | The exploratory replay |
| `replay/` | Its per-case lists and summary |
| `mine-candidates.mjs` | The 200-commit blame/window miner and PR-record reader |
