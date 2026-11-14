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
