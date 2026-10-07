# COD-210: semantic impact expansion for diff refresh

**Verdict:**

- **Default.** Plan diff refresh with `expanded` at depth 1, `closure` propagation and dependents listed for review (ADR-0068). It selects the same 36 Pages as `symbol` over 21 commits (about 33 Agent calls), and puts in front of a person the one affected Page that no refresh policy can usefully refresh.
- **In a real-Agent run** over the 16 cases it selects Pages for, 2 trials each:
  - the default surfaced every affected Page in 32 of 32 trials, against 30 of 32 for today's drift check;
  - its cost was about the same ($1.16 against $1.26, 57 against 55 Agent invocations).
- **What expansion cannot buy.** A Refresh is shown only a Page's own stale citations, never the change that reached it (`prepareRefresh`). So dependency expansion cannot buy Agent savings or extra refresh recall today. Its value is the review list, at no Agent cost.
- **The review list is long when a change reaches widely:** 101 items over 21 commits, 72 of them from one commit that widened an interface.
- **Noise revalidation** would save the most. It cuts 10 of 33 estimated Agent calls, and 39% of the real run's cost at the drift check's success. It stays off: only a person attests.

## The question

Diff refresh refreshed every Page that cites a changed file and that the drift check calls stale or broken. COD-210 asked two things:

- Can symbol- and dependency-aware impact analysis avoid Agent work without missing Pages a change made wrong?
- Can it catch the Pages that today's mapping misses?

Optimizing is only worth it once the misses are visible. So the study measures false negatives first and cost second.

## Method

### Cases

`bench/impact-cases.yaml` holds 21 commits of this repository, replayed with no Agent call. For each case, `pnpm bench:impact`:

1. checks out `after`;
2. restores the wiki from `before` over it, as the benchmark's diff anchor does;
3. plans under each policy and scores the plan against gold.

The cases cover the change kinds the issue names:

| change kind (`covers`) | cases |
| --- | --- |
| changed definitions | 18 |
| added symbols | 14 |
| deleted symbols | 6 |
| renamed symbols | 1 |
| dependency reach | 7 |
| tests-only | 3 |
| configuration-only | 3 |
| noise | 4 |
| comment-only | 2 |
| unsupported language | 5 |
| uncited | 3 |
| fallback | 1 |

A case usually covers several kinds.

Planner tests cover import cycles, stale indexes and each fallback.

### Gold

Gold asks one question: as written at `before`, would the Page mislead a reader about the code at `after`?

- **Round one.** Two annotators labeled every candidate independently, one reading the diff first and one reading the Pages first. They also searched the wiki for prose-only Pages that no policy proposes. An adjudicator read every disagreement and every affected verdict against the diff and the Page.
- **Round two.** It labeled the 20 Pages that only closure propagation reaches. All 20 were unaffected.
- **Round three.** It labeled the 91 Pages the review list reaches in `dirty-files-relative` once the expansion ceiling stopped clearing that list. Both annotators found all 91 unaffected.

No selected or reviewed Page is unlabeled. The panel was an Agent panel, not a person. The per-Page reasons are in [`cod-210/gold.json`](cod-210/gold.json).

The gold has 9 affected Pages, in 7 of the 21 cases.

### Policies

Each policy is a preset of the versioned policy (`IMPACT_POLICY_VERSION` 1). `scripts/bench-impact.ts` defines them:

| policy | mode | propagation | depth | dependents | noise |
| --- | --- | --- | --- | --- | --- |
| `file` | every Page citing a changed file | — | — | — | refreshed |
| `symbol` | direct Pages by drift verdict | — | — | — | refreshed |
| `symbol+revalidate` | as `symbol` | — | — | — | revalidated |
| `expanded` | direct, plus dependents | direct | 1 | refreshed | refreshed |
| `expanded-closure` | as `expanded` | closure | 1 | refreshed | refreshed |
| `expanded-closure-2` | as `expanded` | closure | 2 | refreshed | refreshed |
| **`closure-review`** (default) | as `expanded` | closure | 1 | **listed for review** | refreshed |
| `closure-2-review` | as `expanded` | closure | 2 | listed for review | refreshed |

`symbol` is today's drift-check selection (stale or broken), plus Pages whose verdict is unknown or that cite a file with no grammar. Here that adds one Page (`build-packaging-artifacts` in `vendored-fonts`), so today's drift check selects 35.

### Cost

The policies differ only in which Pages they hand to the same refresh. A selected Page costs an Agent call only when a Refresh would not turn it away: `prepareRefresh` refuses a Page with no stale citation, or with a broken or unknown one, before any call (the plan's `estimate.turnedAway`). Each call is estimated from the mean of the COD-211 baseline diff run (`bench-20261007-0450-cda0`, one case, 5 trials of 2 Pages): 47.4k input tokens (43.9k cached), 8.1k output tokens and 33.7 s per Page. Per trial it ranged from 8k to 89k input tokens per Page. The planner reads no drift for a Page that cites no changed file, so it counts a dependent with older, unrelated drift as turned away, although a Refresh would take it.

## Results

Each case was analyzed 3 times, and each analysis planned all 8 policies. Every plan had the same identity in all three runs. One analysis took p50 1.6 s, p95 2.2 s and at most 2.9 s, over 63 analyses. The per-case output is in [`cod-210/impact-eval.txt`](cod-210/impact-eval.txt).

| policy | refresh recall | false negatives | surfaced recall | precision | false positives | Pages selected | est. Agent calls | to review | est. input | est. refresh time |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `file` | 8/9 | 1 | 8/9 | 0.12 | 57 | 65 | 46 | 0 | 2,180k | 25.9 min |
| `symbol` | 8/9 | 1 | 8/9 | 0.22 | 28 | 36 | 33 | 0 | 1,564k | 18.6 min |
| `symbol+revalidate` | 8/9 | 1 | 8/9 | 0.31 | 18 | 26 (+10 revalidated) | 23 | 0 | 1,090k | 12.9 min |
| `expanded` | 8/9 | 1 | 8/9 | 0.13 | 55 | 63 | 38 | 0 | 1,801k | 21.4 min |
| `expanded-closure` | 9/9 | 0 | 9/9 | 0.13 | 58 | 67 | 38 | 0 | 1,801k | 21.4 min |
| `expanded-closure-2` | 9/9 | 0 | 9/9 | 0.10 | 81 | 90 | 38 | 0 | 1,801k | 21.4 min |
| **`closure-review`** | 8/9 | 1 | **9/9** | 0.22 | 28 | **36** | **33** | 101 | 1,564k | 18.6 min |
| `closure-2-review` | 8/9 | 1 | 9/9 | 0.22 | 28 | 36 | 33 | 145 | 1,564k | 18.6 min |

How to read the columns:

- **Refresh recall** counts the affected Pages a policy selects for refresh. A selected Page with a broken or unknown citation is turned away to a full repair rather than refreshed. `page-body-prose-search` in `body-search-rarity` is one: it is counted, though no refresh call is made for it.
- **Surfaced recall** also counts the Pages it lists for review.
- **Precision** is pooled over all selected Pages.
- **Est. Agent calls** counts the selected Pages a Refresh would not turn away. The token and time estimates scale with it, not with the Pages selected.
- **Fallbacks:** each expanded policy that refreshes its dependents fell back once, in `dirty-files-relative`. Its dependents passed the 20-Page expansion ceiling, so it selected every Page citing a changed file. The review policies did not fall back: the ceiling binds only when dependents would be refreshed, so they keep their review list (72 Pages at depth 1, 93 at depth 2).

### The one miss

Every refresh policy without closure missed `live-coverage-computation` (`graph-deleted-nodes`, `2668add..c3cdb5e`).

- The commit changed `importGraphContentIdentity`.
- The Page cites `buildCoverageReport` and `buildCoverageGraph`. Each reaches that function, in `repository-content.ts`, only through `loadImportGraph`, an uncited declaration in `coverage.ts`.
- The Page's claim that coverage and the Area bootstrap "can never disagree" about the file universe became false.

Only closure propagation, which follows a change through an importer's own declarations, reaches the Page. Refreshing it would not help. Its one stale citation, `buildImportEdges`, changed in `9f9ff73`, before this commit, and has nothing to do with the claim. A Refresh would therefore be shown only that unrelated change, never the `importGraphContentIdentity` change that made the Page wrong. `expanded-closure`'s 9/9 is therefore not a useful refresh. `closure-review` reaches the same 9/9 by listing the Page for a person, at no Agent cost.

### Why the default is `closure-review`

- **Cost.** It selects the same 36 Pages as `symbol` in every case, for about 33 Agent calls.
- **Recall.** It surfaces all 9 affected Pages.
- **Review load.** 101 review items across 21 commits. 72 come from one commit, `dirty-files-relative`, whose change reaches widely; the other 20 commits list 29, about 1.5 each. Gold found every review item unaffected except `live-coverage-computation`. Depth 2 lists 145 items and finds nothing more.
- **Dependents.** Refreshing them (`expanded`, `expanded-closure`) selects 27 to 31 more Pages than `symbol`. The estimate counts 5 more Agent calls (38 against 33), all on Pages gold found unaffected, and counts the rest as turned away (see *Cost* for where that undercounts).

### Noise

`symbol+revalidate` would revalidate 10 Pages without an Agent. Each was stale only through noise: a comment edit, or a container whose change belongs to a member the Page neither cites nor names. Gold found none of the 10 affected, so the policy is safe on these cases and cuts the estimated Agent calls by 30% (23 against 33).

It stays off by default. Revalidation is a person's attestation (ADR-0039), and an Unattended run never attests (ADR-0063). A person can still turn it on.

### False positives

Most false positives are Pages the drift check calls stale whose prose still holds:

- a new optional parameter the Page never mentions (`dirty-files-relative`);
- a hardened internal path (`scoped-access-canonical`);
- a raised constant no Page states (`max-areas-ceiling`).

Impact analysis cannot see prose, so it cannot remove them. The Refresh Agent then decides each one and answers `unchanged` when nothing needs to change. That is the cost of caution, not a miss.

## The Agent run

Three treatments ran the 16 cases in which the default selects at least one Page (`cod-210/impact-manifest.yaml`). Each ran 2 trials per case on `deepseek-v4-flash`/high, through the benchmark's diff driver:

| treatment | run | codewiki |
| --- | --- | --- |
| drift check, today's selection | `bench-20261007-1034-3285` | `2edda56` |
| `--impact default` | `bench-20261007-1134-418d` | `7d97bcb` |
| `--impact symbol-revalidate` | `bench-20261007-1232-9f21` | `7d97bcb` |

The drift arm uses no planner code, so the planner fixes between those revisions do not touch it. The later fixes (`c0265fb`) change the estimate and the notes, not any case's selection: the replay above, run after them, selects the same Pages.

A diff trial succeeds when every gold-affected Page is refreshed or flagged for a person. A refusal that sends a Page to full repair flags it, and so does a Page on the plan's review list.

| treatment | success | Agent invocations | input (cached) | output | cost | trial time | p50 trial |
| --- | --- | --- | --- | --- | --- | --- | --- |
| drift check | 30/32 | 55 | 12.36M (11.38M) | 750k | $1.26 | 59.6 min | 65.7 s |
| **`default`** | **32/32** | 57 | 10.24M (9.57M) | 753k | $1.16 | 57.8 min | 92.0 s |
| `symbol-revalidate` | 30/32 | 45 | 6.43M (5.94M) | 490k | **$0.77** | 39.3 min | 48.2 s |

Cost uses DeepSeek's peak list prices for `deepseek-v4-flash` (USD per million tokens: 0.006 cache hit, 0.30 cache miss, 1.20 output).

- **The two misses are the same case.** The drift check and `symbol-revalidate` failed `graph-deleted-nodes` in both trials. They miss `live-coverage-computation`, the one affected Page only a dependency reaches. The default lists it for review in both trials, which is its whole recall gain.
- **The default spends what the drift check spends.** It selects the same Pages in 15 of the 16 cases. In `vendored-fonts` it also selects `build-packaging-artifacts`, which cites a file with no grammar. Its invocations and cost are within the run-to-run spread, which is wide: grouped refreshes and validation retries make the same case take 1 invocation in one trial and 3 in the next.
- **The price of the review list is false flags.** The default flagged 254 Page-trials that gold calls unaffected, against 54 for the drift check. 144 of them are `dirty-files-relative`'s 72 review Pages, twice. A person reads those; no Agent does.
- **Noise revalidation is the only real saving.** `symbol-revalidate` revalidated the 10 noise-stale Pages instead of refreshing them. That cut cost by 39% and time by 34%, at the drift check's success, and gold found none of the 10 affected. It stays off by default for the reason above: Revalidation is a person's attestation.

## What this cannot say

- **One repository.** The cases are this repository's own commits, and its wiki is this repository's dogfood wiki.
- **The gold came from an Agent panel**, independent and adjudicated, but not a person.
- **Cost is estimated** from the mean of one measured diff case, except in the Agent run above. The Agent run itself is 2 trials per case, and the same case can take 1 Agent invocation in one trial and 3 in the next.
- **Review cost.** A review item costs a person a read, and this study does not measure how long that takes.
- **Unknown dependents.** Dependency reach is textual. A dependent that reaches a change without naming it, through dynamic dispatch or a re-export under another name, stays unseen. The uncertainty list says so whenever the graph is missing.
