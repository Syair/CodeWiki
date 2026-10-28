# Review v1 — stage 2 pre-registration: does the Shared Page source help?

Frozen 2026-10-28, before any held-out case exists. Read every later result against this file and do not edit it. A change to a rule here needs a new, dated pre-registration.

## Question

Does adding the **Shared Page** source (ADR-0070) to the import-mention and occurrence sources help a reviewer find the untouched code a change should have adapted? Two limits apply:

- the answer must not come at an unacceptable cost in list length, time or explanation quality;
- the question is about discovery, not about the wiki as background. The explanation stage reads Pages in both arms.

## What is frozen

| Item | Value |
| --- | --- |
| Discovery policy | `review-1` (`REVIEW_POLICY_VERSION`): order by source count, then symbol/lines before file, then non-test before test, then key. Fan-out is not in the order. |
| Dedup unit | The Citation unit: `path#symbol`, `path#Lstart-end`, `path` |
| Snapshot | `commits` comparison, `before` = X's first parent, `head` = X, wiki at `before` (in-repo shape) |
| Gold | `gold.json` as committed with this file. Locations are `path` + `symbol`, matched by bare symbol name. Same-file hits are reported, never counted. |
| Exclusion | A gold location inside a declaration the diff itself changed is reported but not counted (`inDiff`, `src/lib/bench/review-eval.ts`) |
| Scorer | `src/lib/bench/review-eval.ts`, run by `pnpm bench:review` |
| Initial explanations | The top 3 candidates of each arm |

## Partitions

- **Development: R01–R11.** All were read while building and ordering discovery (stage 0, and the ordering choice in ADR-0070). Their numbers are reported as development numbers and never as evidence of benefit. R06 and R07 share a missed location, and R03 and R08 share an X.
- **Held-out real: none exists at freeze.** A held-out case qualifies only if all of these hold:
  - it comes from commits after `d503b53`, or from another repository;
  - it is mined with the stage-0 cue and triage definition;
  - a human confirms it, not only an Agent;
  - its gold is written before discovery runs on it;
  - it shares no X and no missed location with R01–R11.

  Variants of one problem stay in one partition.
- **Synthetic: none.** If one is built later, it is reported apart and never stands in for the real held-out conclusion.

## Arms

**Primary.** On the same case, discovery runs twice:

- `all`: Shared Page, import mention and occurrence;
- `no-shared-page`: the same with Shared Page off.

The inputs, the policy and the other two sources are identical. Only the discovery path is switched off. The explanation stage still shows Pages in both arms.

**Secondary.** `all-with-fan-out`: `all`'s candidates re-sorted with fan-out after source count. Nothing else changes. Recorded apart, never folded into the primary result.

## Metrics

Each metric is reported with its real numerator and denominator, per partition.

| Metric | Definition |
| --- | --- |
| Location recall | Counted gold locations an arm lists anywhere / counted gold locations; also within the top 10 |
| Shared-Page-only hits | Counted gold locations `all` lists exactly and `no-shared-page` does not |
| Reading burden | Candidates after dedup (min, median, max), Shared-Page-only candidates, and the cases over 300 |
| Unknowns | Per source: unavailable or disabled, files outside the import graph, names truncated or incompletely searched. Never counted as safe. |
| Discovery time | Wall time to open the snapshot and discover, no Agent |
| Explanation hit | For each arm's top 3, whether the explanation names the gold behaviour risk itself (the contract mismatch in `gold.json`'s `problem`), not only the file |
| Explanation claims | Explanations asserting a concrete problem at a non-gold candidate: unlabelled, reported as counts, not as false positives |
| Explanation cost | Calls, wall time, tokens and provider usage per new review's top 3; provider cache hits shown apart; a first-use estimate where the provider reports no cache usage |

Discovery is deterministic, so one run counts. `--repeat 2` must report it as stable. Explanations run once per (case, arm, candidate) with one Agent configuration: the one named in the stage-4 report, recorded there before the run. A case is the independent unit. Repeating a case adds no samples, and any interval resamples cases.

## Decision rule (held-out real cases only)

Shared Page is reported as **helping discovery** only if all of these hold on held-out real cases:

1. **At least 10 independent held-out real cases exist.** With fewer, the result is "not shown", and each case is listed with what each arm found.
2. At least 3 cases gain a counted gold location that only `all` finds.
3. No case loses a counted gold location from its top 10 because Shared Page candidates pushed it down.
4. The median ratio of candidates, `all` / `no-shared-page`, is at most 1.6. Development measured 1.48 (267 / 180).
5. The median ratio of discovery time is at most 1.5.
6. Top-3 explanation hits in `all` are not fewer than in `no-shared-page` by more than one case.

**If any of these fails,** the conclusion is "not shown". The Shared Page source stays available as an experimental capability, and no product text claims it helps.

**Fan-out** joins the policy only if, on held-out real cases, it raises top-10 hits in at least 2 cases and lowers them in none. It is never measured together with the primary switch.

## Known before freezing

The development numbers were seen while freezing this file; they are in `dev-run/`:

- Shared Page added exactly one location, R11 `probeSymbol`.
- No arm ranked any gold location in the top 10. So on development data the top-3 explanation hit rate is expected to be 0 in both arms. The explanation stage there measures cost and unlabelled claims only.
