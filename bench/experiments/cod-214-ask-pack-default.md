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
