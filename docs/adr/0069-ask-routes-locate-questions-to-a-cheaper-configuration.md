# ADR-0069: Ask routes locate questions to a cheaper configuration, with one bounded fallback

Status: Accepted (2026-10-07)

> **Builds on** [ADR-0052](0052-ask-is-a-grounded-synthesis-surface.md) (Ask's grounding checks are the quality gate), [ADR-0066](0066-a-provider-neutral-native-agent-runtime.md) (the DeepSeek adapter's effort parameter) and [ADR-0067](0067-evidence-packs-are-deterministic-explainable-selections.md) (the EvidencePack whose retrieval the policy reads). **Changes no default Agent:** routing only ever replaces the frozen configuration a caller already asked for.

COD-208 asked for the smallest routing policy the benchmark could justify. The policy routes one task class to a cheaper or faster configuration, and only where repeated evaluation shows it meets a declared quality floor. Everything else falls back to the frozen DeepSeek configuration, and so does any doubt or failure.

## Decision

**One task class is routed: code-location questions in Ask ("where is…", "which function…").**

- **Who is eligible.** A question is routed only when it is asked of the frozen configuration: `deepseek` · `deepseek-v4-flash` · effort `high`, or the provider default, which is the same.
- **The routed configuration.** It is the same model with thinking off (effort `none`, newly offered in the catalog), plus a hybrid 8k-token EvidencePack in the prompt.
- **The fallback.** It is the frozen configuration, run exactly as before routing: no pack unless the caller asked for one.

### The policy

`decideAskRoute` (`src/lib/wiki/ask-routing.ts`, `ASK_ROUTING_VERSION` 1) is pure and deterministic. It reads only bounded metadata that is available before any invocation:

- **The requested configuration.** Anything other than the frozen one is never routed (`agent-not-frozen`).
- **The transcript depth.** A follow-up depends on the conversation, so it falls back (`follow-up`).
- **The question length.** A question over 320 characters is likely compound (`long-question`).
- **The question kind.** The kind comes from the question's own words:
  - `locate`: "where is", "which function";
  - `behavior`: "what happens", "how does", "why";
  - `symbol`: names code.

  A question with no kind cue (`no-kind`), more than one (`mixed-kinds`) or a kind outside the routed class (`kind-not-routed`) falls back.
- **Retrieval concentration.** The EvidencePack's best Page must score at least 0.7 and lead the next Page by at least 0.1 (`weak-retrieval` otherwise). A routed answer leans on the pack, so the pack must point at one Page.
- **Confidence** in [0, 1] combines the kind and the concentration. Below 0.6 the question falls back (`low-confidence`).

Every decision records its reasons, its confidence and its features: counts, kinds and scores, never the question.

### The bounded fallback

A routed attempt gets one try, with no validation retry and no transient retry. It hands over to the fallback exactly once when:

- the provider errs (`provider-error`);
- the provider stays busy (`capacity`);
- the answer is malformed (`malformed`);
- the routed Agent cannot be built (`unavailable`);
- the answer fails the quality gate (`quality-gate`): it must land on at least one Page that resolves, and every quote must verify verbatim. These are Ask's own grounding checks (ADR-0052), and the benchmark checks the same two before it compares gold.

A cancellation never falls back. The fallback keeps its own bounded retries and is never retried by routing. A turn therefore makes at most one routed call plus the fallback's usual budget.

### Surfaces

- **The app.** `/api/ask` routes by default. `CODEWIKI_ASK_ROUTING=off` reproduces the pre-routing Ask exactly. The response names the configuration that answered.
- **The benchmark.** `pnpm bench --routing` routes each qa trial. The treatment records the policy. Each trace gains an `ask-routing` event with:
  - the decision;
  - the id of the EvidencePack it read;
  - every attempt's configuration, outcome, cause and duration.

  Both attempts' invocations are traced and counted, in one sequence. Without the flag, a run reproduces the pre-routing benchmark.

## Evidence

The study is in `bench/experiments/cod-208-routing.md`: 15 annotated questions (`bench/experiments/cod-208/qa-manifest.yaml`).

**Four configurations, 3 trials each:**

- Thinking off without a pack lost 6 points and *raised* input tokens and cost: Ask made more provider rounds and tool calls.
- Thinking off with an 8k pack matched that 58% overall, and was the cheapest (42% below the frozen cost) and the fastest. By question kind:
  - locate questions held up: 50% against the frozen 33%, with fewer unverified quotes;
  - symbol questions regressed: 67% against 80%;
  - behavior questions regressed: 56% against 72%.
- The frozen configuration with a pack scored best overall, 80%. It read about 18% more input tokens, yet cost 11% less per question, because more of its input hit the provider's cache. It changes every turn's configuration, the fallback's included, so it is a change to Ask's default rather than a route. It is out of scope here and filed as a follow-up.

**The quality floor**, declared before the evaluation ran:

- across all 15 questions, the routed run's success may fall no more than 5 points below always-fallback;
- on routed turns, unverified quotes may be no more frequent than the fallback's on the same questions.

**The routed policy against always-fallback, 5 trials each:**

- **Routing.** The policy routed all 4 locate questions and none of the other 11, identically in every trial.
- **Success.** Overall success was 79% against 71%, so the floor held. The 11 unrouted questions scored 42/55 in both runs.
- **Routed turns.** They succeeded in 85% of trials, against 55% on the same questions. Unverified-quote trials were 5% against 30%. Mean cost was $0.00281 against $0.00518 (−46%), and p50 latency 8.3 s against 11.5 s.
- **Overall cost.** A turn cost 15% less.
- **Fallbacks.** 3 of 20 routed turns fell back, all on the quality gate, and none made more than two attempts.

The lift is not established: p = 0.08 on routed turns, and 0.35 overall. What the evidence supports is that the floor holds at a lower cost. The thresholds are also in-sample: they were calibrated on the same four questions.

## Considered and rejected

- **Routing every question to the cheaper configuration.** It lost 6 points overall.
- **Thinking off without a pack.** It was slower to settle and cost more input.
- **A second model, or a general router.** COD-208 forbids a framework before one path is proven. A second native model adapter needs its own evidence.
- **Classifying questions with an Agent.** That spends a call to save a call, and it is not deterministic.

## Consequences

- The Model Setup picker offers DeepSeek's thinking-off effort as "Off (no thinking)".
- The thresholds are calibrated on 15 questions from one repository, and the study says so. Widening the routed class, or moving a threshold, takes a new study.
