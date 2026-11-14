# COD-208: routing one Ask task class to a cheaper configuration

> **Re-checked by COD-214 (2026-10-07, `cod-214-ask-pack-default.md`).**
>
> - **The pack's lift did not replicate.** `high-pack`'s 80% against 64% did not hold up: with 45 questions, the pack scored 1.8 points below no pack.
> - **The cost figures below are cache-warm.** Repeated trials and concurrent arms read most of each pack from the provider's cache, so they understate what a question costs the first time it is asked.
> - **On held-out questions, routing held its floor but showed no lift.**

> **Re-measured by COD-215 (2026-11-14, `cod-215-routing-held-out.md`): ADR-0069 is withdrawn and Ask routing is deleted.** On 43 held-out questions the policy routes, routed turns scored 38% against 47%, below the floor. Priced cold, they cost the same as the fallback.

**Verdict:**

- **Route code-location questions** ("where is…", "which function…") to `deepseek-v4-flash` with thinking off and a hybrid 8k-token EvidencePack. Every other question, and every routed answer that fails Ask's grounding checks, stays on the frozen configuration (`deepseek-v4-flash`/high). This is ADR-0069, on by default in the app.
- **It holds the declared quality floor.** Over 15 questions and 5 trials each:
  - success was 79% against always-fallback's 71%;
  - routed turns showed fewer unverified quotes, 5% against 30% on the same questions.
- **It is cheaper and faster where it applies.** On routed turns:
  - mean cost was $0.00281 against $0.00518 (−46%), counting the three fallbacks' second call;
  - median latency was 8.3 s against 11.5 s.

  Across all 15 questions, a turn costs 15% less.
- **The quality gain is not established.** The floor is the claim. The 30-point lift on routed turns has p = 0.08 (Fisher, two-sided) and rests on 4 questions.
- **A larger finding sits next to it.** The frozen configuration *with* the same pack was the best arm of the study, 80% against 64%, and it was cheaper per question too. That is COD-204's open question, not routing, and it is filed as a follow-up.

## The question

COD-208 asked for the smallest routing policy the benchmark could justify:

- route one task class to a cheaper or faster configuration, and only where repeated evaluation shows it meets a declared quality floor;
- send everything else, and any doubt or failure, to the frozen configuration;
- no general router, no second model without its own evidence.

The quality floor was declared before the evaluation ran. Across all questions, the routed run's success may fall no more than 5 points below always-fallback. On routed turns, unverified quotes may be no more frequent than the fallback's on the same questions.

## Method

### Questions

`bench/experiments/cod-208/qa-manifest.yaml` holds 15 `qa` cases at anchor `0d5ad65`:

- the blessed case, `qa-agent-capacity-pool`;
- 14 questions written for COD-208 against the Pages at the anchor.

Two annotators answered each question from the code independently. An adjudicator chose the required and acceptable Pages. The per-case reasons are each case's `reason` in `cod-208/qa-manifest.yaml`.

Each case's kind is a YAML comment, so the policy never reads it:

| kind | questions | example shape |
| --- | --- | --- |
| locate | 4 | "Where is the parent-cycle check … implemented?" |
| symbol | 5 | "What does `shouldCategorize` require …?" |
| behavior | 6 | "How does CodeWiki bound … and what happens …?" |

A trial succeeds when the answer lands on every required Page, cites no Page outside required ∪ acceptable, and every quote verifies (scorer v1).

### Costs

Cost uses DeepSeek's peak list prices for `deepseek-v4-flash`, read 2026-10-07, in USD per million tokens:

| token type | price |
| --- | --- |
| cache hit | 0.006 |
| cache miss | 0.30 |
| output | 1.20 |

Each trial's usage counts every invocation, including a fallback's.

## The study: four configurations

Each arm ran 3 trials per question at codewiki `88c2ff2`:

| arm | run |
| --- | --- |
| `high` (frozen) | `bench-20261007-1039-5416` |
| `none` | `bench-20261007-1040-9e9e` |
| `none-pack` | `bench-20261007-1040-18df` |
| `high-pack` | `bench-20261007-1040-285e` |

`none` is thinking off (`thinking: {type: "disabled"}`), the effort this issue added to the catalog. `pack` is `--evidence 8000`, which retrieves with the hybrid strategy.

| arm | success | strict precision | unverified-quote trials | p50 | input (cached) | output | reasoning | mean cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `high` (frozen) | 64% (29/45) | 76% | 18% | 12.5 s | 26.6k (17.2k) | 1.80k | 0.59k | $0.00509 |
| `none` | 58% (26/45) | 80% | 29% | 11.1 s | 47.0k (31.7k) | 1.44k | 0 | $0.00650 |
| `none-pack` | 58% (26/45) | 67% | 11% | 7.2 s | 23.4k (18.0k) | 1.01k | 0 | $0.00295 |
| `high-pack` | 80% (36/45) | 93% | 16% | 10.7 s | 31.5k (23.8k) | 1.74k | 0.63k | $0.00454 |

By kind, success over trials:

| kind | `high` | `none` | `none-pack` | `high-pack` |
| --- | --- | --- | --- | --- |
| locate (12) | 4 | 5 | **6** | 11 |
| symbol (15) | 12 | 11 | 10 | 11 |
| behavior (18) | 13 | 10 | 10 | 14 |

What the study showed:

- **Thinking off alone is worse and dearer.** It lost about 7 points (26/45 against 29/45) and cost 28% more. Ask made more provider rounds and tool calls (4.0 and 5.6 per question, against 3.4 and 5.0), so its input grew to 47.0k tokens.
- **Thinking off with a pack is the cheapest and fastest arm,** at 42% below the frozen cost and a p50 of 7.2 s. It also lost about 7 points overall (26/45 against 29/45), so it cannot take every question.
- **By kind, only locate questions held up.** The pack arm scored 6/12 against the frozen 4/12, with fewer unverified-quote trials (8% against 17%), at $0.00292 against $0.00607. Symbol and behavior questions regressed.

Locate questions were therefore the one candidate class. The study's per-kind estimates are noisy, though; see *Variance* below. The decision rests on the evaluation, not on these point estimates.

## The policy

`decideAskRoute` (ADR-0069) reads only metadata available before any invocation:

- the requested configuration;
- the transcript depth;
- the question's length;
- its kind cues ("where is", "which function"; "how does", "what happens", "why"; code identifiers);
- how concentrated the EvidencePack's retrieval is.

A named identifier makes a question `symbol`, except under a locate cue: a locate question names the code it looks for, and all four in the study do. A locate question that also asks what named code does, returns or requires ("where is X, and what does `foo` return?") is mixed. The pack is built last, only when every other rule held, so a question kept for another reason costs no wiki read.

A question is routed only if all of these hold:

- it is single-kind `locate`;
- the pack's best Page scores at least 0.7 and leads the next by at least 0.1;
- confidence is at least 0.72.

Confidence measures how far retrieval clears those two floors. Clearing both already guarantees 0.6875, so a floor at or below that could never fire; at 0.72 a question that barely clears them (0.75, lead 0.11: 0.703) falls back, and the four locate questions (0.737 to 0.861) still route.

Its decisions over the 15 questions were the same in every trial:

| decision | questions | annotated kinds |
| --- | --- | --- |
| routed (`eligible`) | 4 | all 4 locate |
| `mixed-kinds` | 6 | 4 symbol, 2 behavior |
| `kind-not-routed` | 2 | 1 symbol, 1 behavior |
| `kind-not-routed` + `weak-retrieval` | 3 | 3 behavior |

The classifier read four symbol questions as behavior + symbol, because they also ask "why" or "how". That is harmless: those questions fall back either way. What matters is the routed class:

- every locate question was routed;
- no other question was.

The four locate questions retrieved their best Page at 0.755 to 0.959, with leads of 0.140 to 0.318. The thresholds sit just below that, so they were calibrated on the very questions evaluated below.

The runs here predate the review fixes: the 0.72 confidence floor (it was 0.6), the lazy pack, the symbol-asking cue, the split fallback causes, and the routed attempt's one request per round and own deadline. Those runs record routing v1 (a 0.6 floor, no symbol-asking cue, an eagerly built pack); the current decision function is v2. Replaying the current policy over the study's packs (`pnpm bench:analyze-routing … --pack-run bench-20261007-1040-18df`) gives every question the same decision, reasons and confidence as before: the four locate questions route, and no other question does. Traces from runs after the fixes carry no retrieval features for a question kept on kind, since no pack is built for it.

### The bounded fallback

A routed attempt is one Agent invocation, with no validation retry and no pipeline transient retry. Its Agent makes one request per provider round, and the attempt has its own 60-second deadline. It hands over to the frozen configuration exactly once when:

- the provider is overloaded or rate-limited (`capacity`);
- the provider fails any other way, a network failure included (`provider-error`);
- the provider's body or the answer never parses or validates (`malformed`);
- the attempt outlives its deadline (`timeout`);
- the routed Agent cannot be built (`unavailable`);
- the answer fails the quality gate (`quality-gate`): it must name a Page that resolves, and every quote must verify verbatim.

A cancellation by the caller never falls back. A failed fallback attempt records its own cause. The unit tests cover each cause and the bound. The evaluation below exercised only the quality gate.

The evaluation ran before the one-request-per-round limit and the deadline existed. Its routed traces hold no retried round, and the longest routed attempt took 10.4 s, so neither would have changed a turn.

## The evaluation: routed policy against always-fallback

Both runs used codewiki `d878c21`, the same 15 questions and 5 trials each:

- **Always-fallback** (`bench-20261007-1051-39ef`) is the frozen configuration with routing off. It is the pre-routing benchmark.
- **The routed run** (`bench-20261007-1051-eef7`) used `pnpm bench --routing`. Each trace has an `ask-routing` event with the decision and every attempt.

| run | trials | success | strict precision | unverified-quote trials | p50 | mean | input (cached) | output | mean cost | total cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| always-fallback · all | 75 | 71% (53) | 84% | 20% | 11.3 s | 11.8 s | 23.9k (15.4k) | 1.57k | $0.00452 | $0.339 |
| routed policy · all | 75 | **79%** (59) | 83% | **11%** | 9.9 s | 11.0 s | 24.0k (17.1k) | 1.38k | **$0.00383** | $0.287 |
| always-fallback · the 4 locate questions | 20 | 55% (11) | 80% | 30% | 11.5 s | 12.0 s | 27.0k (17.3k) | 1.80k | $0.00518 | $0.104 |
| routed policy · routed turns | 20 | **85%** (17) | 85% | **5%** | 8.3 s | 9.1 s | 25.8k (21.4k) | 1.15k | **$0.00281** | $0.056 |

The quality floor held on both counts (`--compare` prints this check as PASS/FAIL):

- overall success was 79%, well above the floor of 71% − 5;
- unverified-quote trials on routed turns were 5%, against 30% on the same questions under always-fallback.

The 11 questions routing kept succeeded in 42 of 55 trials in both runs. They ran the same configuration both times, so this part of the comparison is an A/A control.

### Per locate question

| question | always-fallback | routed | fell back |
| --- | --- | --- | --- |
| `qa-area-plan-file-set-source` | 4/5 | 4/5 | 1 |
| `qa-concurrent-create-dedup-locus` | 3/5 | 5/5 | 1 |
| `qa-find-related-ranking-locus` | 2/5 | 3/5 | 1 |
| `qa-forest-validation-locus` | 2/5 | 5/5 | 0 |

The fallback:

- **How often.** 3 of the 20 routed turns fell back (15%), all on the quality gate.
- **What it answered.** Each fallback answered, and 2 of the 3 succeeded.
- **The bound.** No turn made more than two attempts.
- **Kept answers.** Of the 17 routed answers kept, 15 succeeded. The 2 failures each cited a Page outside the gold.
- **Where the one unverified quote came from.** It was on a turn whose routed attempt had failed the gate (`qa-find-related-ranking-locus`, trial 0). By construction, no routed answer that reaches a reader carries an unverified quote.

The cost on routed turns includes the fallbacks' second call. A fallback turn costs more than either configuration alone, and at a 15% fallback rate the routed turns still cost 46% less.

## Variance

The same configuration on the same questions moved a lot between runs:

- **The cheaper configuration.** On the four locate questions, `none-pack` scored 6/12 in the study and 15/17 as kept routed answers in the evaluation. The routed attempts read the same packs as the study's `none-pack` arm. The evaluation predates the pack id in the routing record, so the packs were recomputed at the anchor, and all four `packId`s match the study's traces byte for byte. Merging COD-204's review fixes made the pack v3, which changes every `packId`. So the decisions were recomputed again under v3: every one of the 15 questions has the same decision, reasons, confidence, top score and margin.
- **The frozen configuration.** On the same questions it scored 4/12 in the study and 11/20 in the evaluation.
- **One question.** `qa-area-plan-file-set-source` went from 0/3 to 4/5 with an identical pack. All three study failures cited one extra Page.

Three trials per question cannot rank configurations within a kind. Five trials per question support the floor check, which is a one-sided claim with a wide margin. They do not support the size of the lift:

| comparison | Fisher p (two-sided) |
| --- | --- |
| routed turns, 17/20 against 11/20 | 0.08 |
| all turns, 59/75 against 53/75 | 0.35 |

## What this points to: the pack as Ask's default

`high-pack` scored 80% against the frozen 64%. It cost $0.00454 a question against $0.00509, because more of its input hit the provider's cache, although it read 18% more input tokens. Its strict precision was 93% against 76%. The comparison is 36/45 against 29/45, p = 0.16.

This is the re-test COD-204 asked for, under COD-207's hybrid retrieval and with more cases. It points the same way COD-204's single case did.

Routing cannot take it, because it would change the configuration of every Ask turn, the fallback included. That is a change to Ask's default, and it needs its own evaluation against the frozen configuration. It is filed as a follow-up, and the routed policy does not depend on it.

## What this cannot say

- **One repository, 15 questions, 4 of them routed.** The routed class's evidence is 4 questions × 5 trials.
- **In-sample thresholds.** The retrieval thresholds were set from the four routed questions, and no held-out questions exist. A new locate question whose retrieval is weaker falls back, which is the conservative direction. A locate question whose concentrated retrieval points at the wrong Page would be routed. None of these four did.
- **The gold came from an Agent panel,** independent and adjudicated, but not a person.
- **Untested fallback causes.** The live run exercised only the quality-gate fallback. Provider errors, capacity, malformed output, a timeout and an unbuildable Agent are covered by unit tests, not by a live run.
- **Pricing changes.** Prices are DeepSeek's peak list prices on one day. The cache-hit share drives most of the difference, and it depends on the provider's cache.
