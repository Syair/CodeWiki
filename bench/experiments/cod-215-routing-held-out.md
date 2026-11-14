# COD-215: Ask routing on held-out questions, priced cold

## Pre-registration

This section was committed before any trial of this study ran, and it is not edited after the runs. The results below are read against it.

### The question

ADR-0069 routes code-location questions asked of the frozen configuration (`deepseek` · `deepseek-v4-flash` · `high`) to the same model with thinking off and a hybrid 8k EvidencePack. Its case was that routing holds Ask's quality floor while being cheaper and faster: −46% cost and 8.3 s against 11.5 s p50 on routed turns (COD-208).

COD-214 re-checked it and found three problems:

- **In-sample.** The lift and the saving came from the 4 questions the thresholds were calibrated on. On the 4 held-out questions routing took, routed success matched always-fallback (11/20 against 11/20) and cost 24% more as measured.
- **Cache-warm.** The −46% was measured with repeated trials and concurrent arms, which read most of each pack from the provider's cache. Priced as a first ask, the pack added about 50% to a question's cost.
- **Fallbacks.** 14 of 40 routed turns fell back, 10 of them `malformed`. Two causes have since been fixed: a fenced code block quoted inside a JSON answer (COD-214) and answers over the 8-quote cap, whose first eight quotes are now kept (`5aee33e`).

COD-215 asks whether routing still earns its place as Ask's default.

### Questions

`bench/experiments/cod-215/qa-manifest.yaml`, at anchor `0d5ad65`, the anchor COD-208 and COD-214 used.

**The population is held-out questions the policy routes.** Routing only changes the questions it takes; on every other question both arms run the same configuration, which COD-208 used as an A/A control. So the study runs only routed questions.

- **New questions.** Writers drafted single-part locate questions ("Where is…", "Which function…") over four disjoint, seeded slices of the anchor's Pages. Every Page that is gold, required or acceptable, for any COD-208, COD-214 or blessed question was left out. Writers were not told about routing.
- **Screening.** `pnpm bench:screen-routing` runs `decideAskRoute` on each candidate exactly as Ask does, building the routed pack at the anchor, with no Agent call. A candidate enters the study only if the policy routes it. Screening reproduces COD-214: of its 30 held-out questions it routes the same 4 that its live `routing` run routed.
- **COD-214's 4 held-out routed questions,** unchanged: `qa-api-dns-rebinding-guard-location`, `qa-bin-crlf-pack-guard-location`, `qa-frontmatter-sha-sci-notation-guard`, `qa-security-headers-csp-dev-vs-prod`. Nothing was calibrated on them.
- **Not COD-208's 4 locate questions.** The thresholds were calibrated on them.

Gold follows COD-214: two annotators answer each screened question from the code at the anchor independently, without the writer's answer, and an adjudicator chooses the required and acceptable Pages. A question is dropped only before any trial, when the adjudicator finds it has no single answer at the anchor; the report names each one.

**Target size.** Candidates are written until at least 30 held-out questions route, the 4 from COD-214 included. All candidates and the screen's output are kept under `bench/experiments/cod-215/`.

Scoring is scorer v1: a trial succeeds when it cites every required Page, cites nothing outside required ∪ acceptable, and every quote verifies.

### Arms

Both arms run every question for 5 trials, from the same codewiki commit, started together.

| arm | flags | what it is |
| --- | --- | --- |
| `fallback` | (none) | the frozen configuration, routing off |
| `routing` | `--routing` | Ask as it ships today (ADR-0069) |

### Cost, cold

The cost that matters is a question asked for the first time. The runs cannot give that directly: every trial after the first re-sends the question's prompt, and the `routing` arm's fallbacks send the same prompt as the `fallback` arm.

So cost is priced cold, as COD-214's review did: every cached input token a first round read beyond the shared prefix (the fewest cached tokens any first round of that run read) is priced as a miss. This covers every invocation's first round, a fallback's included. It is `coldTrialCost` through `traceTrialCosts` in `src/lib/bench/ask-default-eval.ts`. Measured cost and trial-0 cost are reported beside it.

Prices are COD-208's: DeepSeek's peak list prices for `deepseek-v4-flash` read 2026-10-07. Per million tokens, a cache hit is $0.006, a cache miss $0.30 and output $1.20.

### The decision rule

Routing stays on by default only if every gate holds, on the routed questions, `routing` against `fallback`. The gates are `ROUTING_KEEP_GATES` in `src/lib/bench/routing-eval.ts`, under test, and `pnpm bench:analyze-routing --manifest bench/experiments/cod-215/qa-manifest.yaml --compare <fallback> <routing>` prints each as PASS or FAIL.

| gate | rule |
| --- | --- |
| success floor | routed success is no more than 5 points below `fallback`'s, ADR-0069's floor |
| unverified quotes | the share of routed trials with an unverified quote is no higher than `fallback`'s |
| cheaper or faster | cold mean cost per question is at most 0.90× `fallback`'s, or p50 latency at most 0.80× |

The third gate is ADR-0069's own case. Routing answers a question with a configuration the user did not pick (it amends ADR-0052 for that), so it has to buy something. If it holds the floor but is neither cheaper nor faster, it buys nothing.

**If any gate fails,** `CODEWIKI_ASK_ROUTING` defaults to off, `pnpm bench --routing` stays for future studies, and ADR-0069 is amended with this result.

**If every gate holds,** routing stays on, and ADR-0069's evidence is replaced with this study's numbers.

### What the interval says

The lift is reported as the success difference (`routing` − `fallback`) with a 95% paired cluster-bootstrap interval over questions, keeping each question's trials together: 10,000 draws, seed 215 (`pairedSuccessDifference`). A lift is claimed only if the interval lies entirely above zero. It does not enter the decision.

With about 30 questions and 5 trials each, COD-214's spread suggests a half-width near 10 points. So the study can rule out a large lift or a large loss, not a small one.

### What would invalidate a run

Both arms are repeated in full, and every run reported, only for an infrastructure failure: more than 10% of an arm's trials failing for a reason outside the configuration (provider capacity, rate limits, a network error, a harness crash).

No run is repeated, and no question is dropped, because of its score. A question whose gold turns out wrong stays in the scored set, and the report gives the decision with and without it.

## Results

**Verdict:** Ask routing is deleted. It failed the pre-registered success floor, and it is no cheaper priced cold.

- **Below the floor.** On the 43 routed questions, routed turns succeeded in 38.1% of trials, against 47.0% for always-fallback. The floor was 42.0%. The difference is −8.8 points, 95% CI [−20.9, +3.7].
- **No lift.** The interval's upper bound rules out any lift above about 4 points. COD-208's 30-point lift on its four calibration questions does not carry over.
- **No saving, priced cold.** A routed question costs $0.00406 cold against $0.00406, a ratio of 1.00×. As measured, the ratio is 0.57×, and that is the cache artifact COD-214 found. On trial 0 alone it is 1.01×.
- **Faster, with fewer unverified quotes.** p50 latency is 4.3 s against 9.4 s. 2.3% of routed trials carried an unverified quote, against 16.3%.

Under the rule, the speed passes the third gate on its own, but the failed floor decides.

### Runs

Both arms ran codewiki `6590c8f`, which is the pre-registration plus the evaluation set: 43 questions, 5 trials each, at anchor `0d5ad65`. They started together on 2026-11-14.

| arm | run |
| --- | --- |
| `fallback` | `bench-20261114-1227-ce38` |
| `routing` | `bench-20261114-1227-41f5` |

Both ran all 215 trials. Neither had a failed trial or a trial with no answer, so nothing approached the re-run threshold.

The policy routed all 215 `routing` turns (`eligible` every time), as the screen predicted. 33 fell back (15%): 27 on the quality gate and 6 `malformed`. No turn made more than two attempts.

At codewiki `e8b7223`, `pnpm bench:analyze-routing --manifest bench/experiments/cod-215/qa-manifest.yaml --compare bench-20261114-1227-ce38 bench-20261114-1227-41f5` prints every number above and the per-question table. The cold cost needs the runs' local traces. Like `pnpm bench:screen-routing` and `--routing`, that command was removed with routing; check out that commit to rerun it.

### The set

- **Candidates.** Writers drafted 79, in two rounds (`candidates-round-*.yaml`).
- **Screening.** The policy routed 39 of them (`screen-round-*.txt`).
- **Annotation.** Every routed question was annotated (`annotation/`). The adjudicator marked none ambiguous, so none was dropped.
- **The set.** With COD-214's 4 held-out routed questions, the set is 43 questions.
- **Rejections.** The policy rejected 40 candidates:
  - 30 for weak retrieval;
  - 6 for low confidence;
  - 4 with no kind cue.

### The gates

| gate | result | detail |
| --- | --- | --- |
| success floor | FAIL | 38.1% against 47.0% (floor 42.0%) |
| unverified quotes | PASS | 2.3% against 16.3% |
| cheaper or faster | PASS | cold cost $0.00406 against $0.00406, bound $0.00366, not met; p50 4.3 s against 9.4 s, bound 7.5 s, met |

### The arms

| arm | trials | success | strict precision | unverified-quote trials | p50 | mean | input (cached) | output | mean cost (measured) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `fallback` | 215 | 47% | 54% | 16% | 9.4 s | 10.4 s | 30.9k (23.9k) | 1.50k | $0.00403 |
| `routing` | 215 | 38% | 39% | 2% | 4.3 s | 6.1 s | 21.4k (17.9k) | 0.93k | $0.00230 |

Cost per routed question, from the traces:

| arm | shared prefix | measured | trial 0 | cold |
| --- | --- | --- | --- | --- |
| `fallback` | 4,480 | $0.00403 | $0.00394 | $0.00406 |
| `routing` | 4,352 | $0.00230 | $0.00399 | $0.00406 |

The routed attempt sends an 8k pack and skips thinking. Cold, the pack's uncached input costs about what the skipped reasoning saves. With the cache warm, the pack costs almost nothing, which is where the measured 0.57× comes from.

### Why routed turns fail

This analysis was not pre-registered.

Nearly every failure in both arms is an extra citation, not a missed answer:

| arm | failed trials | missed the required Page | cited a Page outside required ∪ acceptable | unverified quote |
| --- | --- | --- | --- | --- |
| `fallback` | 114 | 1 | 98 | 35 |
| `routing` | 133 | 2 | 131 | 5 |

So the routed configuration finds the right Page. It also cites Pages the gold does not accept, most likely ones that sit in its pack. Counting only "cites the required Page, and every quote verifies", routed turns score 208/215 (97%) against 179/215 (83%). Mean precision is 0.64 against 0.74.

That is a different scorer from the one the floor was declared on, and the decision does not use it. It does say where a future routed configuration would have to improve: citing fewer Pages, not finding better ones.

### Per question

Routing did better on 8 questions, worse on 20, and the same on 15. Five questions scored 0/5 in both arms, so they move neither arm. The gold of each was adjudicated with no disagreement on the required Page. No question's gold was found wrong, so there is no with-and-without decision to give.

### What this means for ADR-0069

- **The floor fails on held-out questions.** COD-208's evaluation passed it on 4 in-sample questions, and COD-214 passed it on 8 questions of mixed provenance. On 43 held-out questions it falls 3.9 points below the floor.
- **The cost saving was the cache.** The −46% that ADR-0069 recorded was measured warm. Priced cold, there is no saving.
- **What remains is latency and quote hygiene.** Those are real, but ADR-0069 admitted routing on the condition that it holds the floor. It does not.

The rule registered a consequence of turning routing off by default and keeping it for later study. The outcome goes one step further:

- **Withdrawn, not parked.** ADR-0069 is withdrawn and routing is deleted: the policy, the bounded fallback, the `--routing` bench treatment and its analysis scripts.
- **Why.** An off-by-default feature with no study planned is code that every reader of Ask pays for and no user runs. COD-215 also shows that a later routed configuration would have to fix over-citation, so it would be a new design rather than this one switched back on.
- **What stays.** The thinking-off effort stays in the catalog as a user choice.

### What this cannot say

- **One repository, one model, one anchor.** The questions are held out from the thresholds, but they were written by the same kind of Agent panel, against the same wiki.
- **Selected by the policy.** Every question is one the policy routes. That is the population routing changes, but it is shaped by the policy's thresholds. A different threshold would route a different set.
- **The cold cost is an estimate.** It assumes a first ask misses on everything beyond the shared prefix. Trial 0, which concurrent arms only partly warm, gives the same answer: 1.01×.
- **Strict scoring.** A trial that cites one extra Page fails. That is scorer v1, the scorer ADR-0069's floor was declared on, so the decision is read against it.
