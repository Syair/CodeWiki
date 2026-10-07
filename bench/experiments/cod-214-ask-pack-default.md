# COD-214: the hybrid 8k EvidencePack as Ask's default

## Pre-registration

This section was committed before any trial of this study ran, and it is not edited after the runs. The results below are read against it.

### The question

COD-208's study found that the frozen configuration (`deepseek` · `deepseek-v4-flash` · `high`) with a hybrid 8k-token EvidencePack (`--evidence 8000`) was its best arm: 80% (36/45) against 64% (29/45) without the pack, and cheaper per question. That rests on 15 questions, 3 trials each, and its question-clustered 95% interval for the difference is [−8.9, +37.8] points (`scripts/analyze-ask-default.mjs` over runs `bench-20261007-1039-5416` and `bench-20261007-1040-285e`).

COD-214 asks whether the pack should be Ask's default for that configuration.

### Questions

`bench/experiments/cod-214/qa-manifest.yaml`, at anchor `0d5ad65`, the anchor COD-208 used:

- **The 15 COD-208 questions, unchanged.**
- **30 held-out questions.** They were written and gold-annotated for this study before any run, and nothing was calibrated on them. Writers drafted candidates over disjoint slices of the anchor's Pages, avoiding every Page that already answers a COD-208 question. A selector balanced them to 10 locate, 10 symbol and 10 behavior questions. For each one, two annotators answered from the code at the anchor independently, without seeing the writer's answer, and an adjudicator chose the required and acceptable Pages. The adjudications are in `cod-214/qa-gold.json`.

Each case's kind is a YAML comment, as in COD-208. Scoring is scorer v1: a trial succeeds when it cites every required Page, cites nothing outside required ∪ acceptable, and every quote verifies.

### Arms

Every arm runs every question for 5 trials, from the same codewiki commit. The four arms start together, so they see the same provider conditions.

| arm | flags | what it is |
| --- | --- | --- |
| `base` | (none) | the frozen configuration as Ask runs it without routing |
| `pack` | `--evidence 8000` | the same, with the hybrid 8k EvidencePack |
| `routing` | `--routing` | Ask as it ships today (ADR-0069) |
| `routing-pack` | `--routing --evidence 8000` | Ask as it would ship with the pack as default |

`pack` against `base` is the primary comparison, because it changes one variable.

`routing-pack` against `routing` is the composite. Routing already reads the pack for the routed attempt, and the default would also give it to every fallback and every unrouted question. The composite checks that the two decisions together do not regress the Ask that ships.

### The decision rule

The pack becomes the frozen configuration's default only if every gate below holds. The gates are `ASK_DEFAULT_GATES` in `src/lib/bench/ask-default-eval.ts`, under test, and `scripts/analyze-ask-default.mjs` prints each one as PASS or FAIL.

**Primary gates, `pack` against `base`:**

| gate | rule |
| --- | --- |
| quality floor | success over all 45 questions is no more than 5 points below `base` |
| held-out floor | success over the 30 held-out questions alone is no more than 5 points below `base` |
| unverified quotes | the share of trials with an unverified quote is at most `base`'s + 5 points |
| failed trials | the share of trials with no answer is at most `base`'s + 2 points |
| cost bound | mean cost per question is at most 1.10 × `base`'s |
| latency bound | p50 latency is at most 1.20 × `base`'s |

**Composite gates, `routing-pack` against `routing`:**

| gate | rule |
| --- | --- |
| quality floor | success is no more than 5 points below `routing` |
| cost bound | mean cost per question is at most 1.10 × `routing`'s |

Costs use the prices COD-208 used: DeepSeek's peak list prices for `deepseek-v4-flash`, read 2026-10-07. Per million tokens, a cache hit is $0.006, a cache miss $0.30 and output $1.20. A trial's cost counts every invocation, a fallback's included.

The decision is a non-inferiority decision with a cost and latency bound. It does not need the pack to be shown better: no worse, and no dearer, is enough to ship.

### What would count as a quality gain

A gain is claimed only if the 95% interval for success (`pack` − `base`) lies entirely above zero. The interval is a paired cluster bootstrap that resamples questions, keeping each question's trials together: 10,000 draws, seed 214 (`pairedSuccessDifference`).

Fisher's exact test on pooled trials is reported beside it, only so the numbers compare with COD-208's, which used it. It treats trials as independent, which they are not.

**Power.** COD-208's 15 questions gave a standard error of about 12 points for this difference. With 45 questions and 5 trials each, the standard error should fall to roughly 6 points. That gives a 15-point true gain about a 3-in-4 chance of an interval above zero. A smaller gain may well not be established. The ship decision does not depend on it.

### Scope, if it ships

- **Which turns.** The pack becomes the default only for the configuration measured: the frozen DeepSeek configuration. Every other Agent, model or effort keeps today's Ask byte for byte.
- **Kill switch.** `CODEWIKI_ASK_EVIDENCE=off` restores today's Ask exactly.
- **Where it is recorded.** The decision is an amendment to ADR-0067 and ADR-0052, noting the interaction with ADR-0069.

### What would invalidate a run

A run is repeated in full, and both runs reported, only for an infrastructure failure. That means more than 10% of its trials failing for a reason outside the configuration: provider capacity, rate limits, a network error, or a harness crash.

No run is repeated, and no question is dropped, because of its score.

A question whose gold turns out to be wrong stays in the scored set. The report names it and gives the decision with and without it.

## Results

**Verdict:** the pack stays opt-in. It does not become Ask's default.

- **No quality gain.** On all 45 questions, `pack` scored 1.8 points *below* `base` (95% CI [−8.9, +4.9]). COD-208's lift did not replicate. On COD-208's own 15 questions, the arm that scored 80% against 64% there scored 69% against 71% here.
- **The gates passed only as measured, and the cost gate measured the wrong thing.** Each trial sends its question's prompt again, and the pack arms running at the same time send the same pack. So almost all of a pack is read from the provider's cache, which a question asked once in the app would not get.
  - Priced as a first ask (*Cost, cold* below), the pack costs **1.49×** `base`.
  - On the first trial of each question alone, it costs **1.19×**.

  Both are past the 1.10× bound the gate was declared to hold. Measured with the cache warm, the pack looked 6% cheaper.
- **So this departs from the pre-registered rule.** The rule says ship when every gate holds, and every gate held as measured. But the cost gate was declared to bound what a question costs, and its measurement did not show that. With no quality gain to weigh against a 19–49% higher cost, the default would buy nothing. Declining it leaves Ask as it is.
- **What it fixed on the way.** A JSON answer that quotes a fenced code block could not be extracted. That fix ships here (see *The fence bug*).

No question's gold was found wrong, so there is no with-and-without decision to give.

### Runs

Every arm ran codewiki `cadc984`, which is the pre-registration plus the evaluation set: 45 questions, 5 trials each, at anchor `0d5ad65`. The four arms started together at 18:52 on 2026-10-07.

| arm | run |
| --- | --- |
| `base` | `bench-20261007-1852-ac21` |
| `pack` | `bench-20261007-1852-ba90` |
| `routing` | `bench-20261007-1852-5b0d` |
| `routing-pack` | `bench-20261007-1852-f667` |

All four ran their 225 trials. Failures stayed far below the 10% re-run threshold:

- `base`: 2 failed trials;
- `pack`: 3;
- `routing`: 3;
- `routing-pack`: 5.

All but one were the configuration's own `output-unparseable`. The exception is one `routing` trial that failed in 0 s with an error. No run was repeated.

`node --experimental-strip-types scripts/analyze-ask-default.mjs --base bench-20261007-1852-ac21 --pack bench-20261007-1852-ba90 --routing bench-20261007-1852-5b0d --routing-pack bench-20261007-1852-f667` prints every table below. The cold-cost table needs the runs' local traces.

### The gates, as measured

| gate | result | detail |
| --- | --- | --- |
| quality floor | PASS | 61.8% against 63.6% (floor 58.6%) |
| held-out floor | PASS | 58.0% against 60.0% (floor 55.0%) |
| unverified quotes | PASS | 19.6% against 15.6% (margin 5 points) |
| failed trials | PASS | 3/225 against 2/225 (margin 2 points) |
| cost bound | PASS | $0.00407 against $0.00432 (bound $0.00475) |
| latency bound | PASS | p50 11.6 s against 11.3 s (bound 13.6 s) |
| composite quality floor | PASS | 66.7% against 63.1% (floor 58.1%) |
| composite cost bound | PASS | $0.00409 against $0.00404 (bound $0.00444) |

### Cost, cold

This table was not pre-registered. The adversarial review found it after the runs.

**How it is computed.**

- **The shared prefix.** It is the instructions plus the Page catalog: the fewest cached tokens any first round of the arm read, about 3.6k tokens. Every question gets it from the cache.
- **Cold.** Every cached token a first round read beyond that prefix is priced as a miss. Later rounds re-send what the first sent, so they stay cached either way. This is `coldTrialCost` in `ask-default-eval.ts`.
- **Trial 0.** Only each question's first trial, the closest the runs come to a fresh question. Concurrent arms still warm even it.

| arm | measured | trial 0 | cold |
| --- | --- | --- | --- |
| `base` | $0.00432 | $0.00389 | $0.00433 |
| `pack` | $0.00407 | $0.00465 | $0.00644 |
| `routing` | $0.00402 | $0.00404 | $0.00443 |
| `routing-pack` | $0.00409 | $0.00480 | $0.00667 |

- `pack` against `base`: 0.94× measured, **1.19×** at trial 0, **1.49×** cold.
- `routing-pack` against `routing`: 1.02× measured, 1.19× at trial 0, 1.51× cold.

`base` costs the same warm or cold: its question-specific prompt is a few hundred tokens. The pack adds about 7k tokens a question. Those tokens are cheap only once the provider has seen them.

COD-208's "`high-pack` was cheaper per question" came from the same design, 3 trials and concurrent arms, so it was the same artifact.

### The arms

| arm | trials | success | strict precision | unverified-quote trials | failed | p50 | input (cached) | output | reasoning | mean cost (measured) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `base` | 225 | 64% (143) | 73% | 16% | 2 | 11.3 s | 23.4k (15.7k) | 1.58k | 0.48k | $0.00432 |
| `pack` | 225 | 62% (139) | 76% | 20% | 3 | 11.6 s | 31.5k (25.9k) | 1.88k | 0.70k | $0.00407 |
| `routing` | 225 | 63% (142) | 72% | 12% | 3 | 11.0 s | 23.4k (16.6k) | 1.57k | 0.43k | $0.00404 |
| `routing-pack` | 225 | 67% (150) | 79% | 18% | 5 | 12.2 s | 33.0k (27.6k) | 1.92k | 0.66k | $0.00409 |

Success by slice:

| slice | questions | `base` | `pack` | `routing` | `routing-pack` |
| --- | --- | --- | --- | --- | --- |
| held-out | 30 | 60% | 58% | 56% | 66% |
| COD-208 | 15 | 71% | 69% | 77% | 68% |
| locate | 14 | 51% | 56% | 56% | 57% |
| symbol | 15 | 69% | 64% | 77% | 87% |
| behavior | 16 | 69% | 65% | 56% | 56% |

Success differences, from the paired cluster bootstrap over questions:

| comparison | slice | difference | 95% CI | Fisher, pooled trials |
| --- | --- | --- | --- | --- |
| `pack` − `base` | all | −1.8 | [−8.9, +4.9] | p = 0.77 |
| `pack` − `base` | held-out | −2.0 | [−10.0, +6.0] | p = 0.81 |
| `pack` − `base` | COD-208 | −1.3 | [−16.0, +12.0] | p = 1.00 |
| `routing-pack` − `routing` | all | +3.6 | [−4.4, +12.0] | p = 0.49 |
| `routing-pack` − `routing` | held-out | +10.0 | [−0.7, +20.7] | p = 0.10 |
| `routing-pack` − `routing` | COD-208 | −9.3 | [−18.7, +1.3] | p = 0.27 |

**Per question.** The pack did better on 14 questions, worse on 15 and the same on 16. The per-case table is in the script's output.

### Reading it

- **The earlier lift was the winner's curse.** COD-208 picked `high-pack` as the best of four arms at 3 trials per question. Re-run on the same 15 questions at 5 trials, it falls back to the frozen configuration's level. The frozen configuration moved too: 64% in COD-208's study, 71% in its evaluation, 71% here.
- **The composite's signs disagree between slices.** It shows +10 points on the held-out questions and −9 on COD-208's, and both intervals cross zero. That is noise of the same size as the effect it would need to show.
- **What the pack does change.** Strict precision rose 3 points. Unverified-quote trials rose 4, close to the 5-point margin.

### ADR-0069's floor, re-checked

The `routing` arm against `base` is COD-208's own comparison (`scripts/analyze-routing.mjs --compare`). It routed 8 questions, 40 turns:

- 4 are COD-208's, the questions its thresholds were calibrated on;
- 4 are held out.

| routed questions | routed success | `base` success | unverified-quote trials | mean cost (measured) | fell back |
| --- | --- | --- | --- | --- | --- |
| all 8 | 68% (27/40) | 57% (23/40) | 3% against 23% | $0.00361 against $0.00458 | 14 |
| 4 held-out | 55% (11/20) | 55% (11/20) | 0% against 20% | $0.00418 against $0.00338 | 8 |
| 4 COD-208 | 80% (16/20) | 60% (12/20) | 5% against 25% | $0.00304 against $0.00578 | 6 |

**ADR-0069's floor holds.** Overall success is 63% against 64%. Routed turns have fewer unverified quotes, on the held-out questions too.

**Its lift and its saving do not carry over.** Both come from the 4 in-sample questions:

- on the held-out ones, routing matched `base` and cost 24% more as measured;
- its routed configuration reads the same pack, so the cold-cache artifact above applies to its cost claim as well.

That is a question for ADR-0069, outside this issue, and it is filed as a follow-up.

### The fence bug

`routing-pack` failed 4 of 5 trials of `qa-security-headers-csp-dev-vs-prod` as `output-unparseable`. An exploratory re-run of that one question with `--transcripts` showed the cause. This was not pre-registered, and its runs (`bench-20261007-1943-*`) are local only.

- **What the model wrote.** The model wrapped its JSON in a ```` ```json ```` fence, and its `answer` string quoted the Page's ```` ```ts ```` code block.
- **Where extraction went wrong.** `extractJson` closed the fence at the first ```` ``` ```` anywhere, which was the one inside the string.
- **The fix.** A JSON string holds no raw newline, so that inner fence is never alone on its line. When the long-standing extraction yields text that does not parse, `extractJson` now retries with only a fence alone on its line closing, and keeps the retry only if it parses (`src/lib/wiki/extract.ts`). Whatever extracted and parsed before extracts exactly as before.
- **Replay.** Over the 18 invocations in the exploratory transcripts, the old extraction parsed 12 and the fixed one parses 18.

**What the fix does not solve.** 7 of those 18 still fail Ask's schema, because they cite more quotes than its cap of 8 (`MAX_ANSWER_QUOTES`). So 11 of 18 validate. That cap also caused the exploratory routed attempts' `malformed` fallbacks, not the fence. The study's 10 `malformed` routed fallbacks may be either cause, and their traces do not say which.

The pack makes both likelier, because it puts more Page text in front of the model to quote. Neither is specific to it: the fence fix applies to every stage that extracts JSON.

### What this cannot say

- **One repository, one model, one anchor.** Of the 45 questions, 30 were held out, but they were written by the same kind of Agent panel as COD-208's, against the same wiki.
- **A small effect would go unseen.** The intervals are about ±7 points wide. A true gain or loss of a few points cannot be told apart from none.
- **The cold cost is an estimate.** It assumes a first ask would miss on everything beyond the shared prefix. A provider that caches across users, or a question asked twice, would cost less.
- **A benchmark that measures cost needs cold trials.** It would run each arm's first trial of a question before any other arm sends that prompt, or price it cold as above. That applies to every earlier cost claim made with repeated trials and concurrent arms.
