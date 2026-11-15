# ADR-0069: Ask routes locate questions to a cheaper configuration, with one bounded fallback

Status: Withdrawn (2026-11-14). Accepted 2026-10-07.

> **Withdrawn (2026-11-14) by COD-215: Ask routing is deleted.** The study is summarized in `bench/DECISIONS.md`; its full report is in git at `f13988f`. A pre-registered re-measure on 43 held-out questions that the policy routes, with cost priced as a first ask, failed this ADR's quality floor:
>
> - **Below the floor.** Routed turns succeeded in 38.1% of trials against 47.0% for always-fallback, with a floor of 42.0%. The difference is −8.8 points, 95% CI [−20.9, +3.7].
> - **No saving, priced cold.** Cold, a routed question costs the same as the fallback (1.00×). The −46% below was measured with the provider's cache warm.
> - **Faster, with fewer unverified quotes,** but that does not stand in for the floor. p50 was 4.3 s against 9.4 s, and 2.3% of trials had an unverified quote against 16.3%. Routed answers nearly always cite the right Page, but they also cite Pages the gold does not accept.
>
> Ask again runs every turn on the configuration the caller chose. The routing policy, the bounded fallback, the `--routing` bench treatment and their analysis scripts are removed. The thinking-off effort (`none`) stays in the catalog as a user choice. A future routed configuration would need its own ADR and a study that passes COD-215's gates. The text below is the decision as it stood, kept as the record.

> **Amends** [ADR-0052](0052-ask-is-a-grounded-synthesis-surface.md): the user still picks Ask's Agent and model, but a routed turn may be answered by a configuration other than the one chosen, and the response names the configuration that answered. **Builds on** ADR-0052 (Ask's grounding checks are the quality gate), [ADR-0066](0066-a-provider-neutral-native-agent-runtime.md) (the DeepSeek adapter's effort parameter and the runtime's per-round retries) and [ADR-0067](0067-evidence-packs-are-deterministic-explainable-selections.md) (the EvidencePack whose retrieval the policy reads). **Changes no default Agent:** routing only ever replaces the frozen configuration a caller already asked for.

COD-208 asked for the smallest routing policy the benchmark could justify. The policy routes one task class to a cheaper or faster configuration, and only where repeated evaluation shows it meets a declared quality floor. Everything else falls back to the frozen DeepSeek configuration, and so does any doubt or failure.

## Decision

**One task class is routed: code-location questions in Ask ("where is…", "which function…").**

- **Who is eligible.** A question is routed only when it is asked of the frozen configuration: `deepseek` · `deepseek-v4-flash` · effort `high`, or the provider default, which is the same.
- **The routed configuration.** It is the same model with thinking off (effort `none`, newly offered in the catalog), plus a hybrid 8k-token EvidencePack in the prompt.
- **The fallback.** It is the frozen configuration, run exactly as before routing: no pack unless the caller asked for one.

### The policy

`decideAskRoute` (`src/lib/wiki/ask-routing.ts`, `ASK_ROUTING_VERSION` 2) is pure and deterministic. It reads only bounded metadata that is available before any invocation:

- **The requested configuration.** Anything other than the frozen one is never routed (`agent-not-frozen`).
- **The transcript depth.** A follow-up depends on the conversation, so it falls back (`follow-up`).
- **The question length.** A question over 320 characters is likely compound (`long-question`).
- **The question kind.** The kind comes from the question's own words:
  - `locate`: "where is", "which function";
  - `behavior`: "what happens", "how does", "why";
  - `symbol`: names code. A locate question is exempt: it usually names the code it looks for ("where is the check in `save_page`?"), and every locate question in the study did. The exemption ends when the question also asks what named code does, returns or requires ("where is X, and what does `foo` return?"): that half is a symbol question.

  A question with no kind cue (`no-kind`), more than one (`mixed-kinds`) or a kind outside the routed class (`kind-not-routed`) falls back.
- **Retrieval concentration.** The EvidencePack's best Page must score at least 0.7 and lead the next Page by at least 0.1 (`weak-retrieval` otherwise). A routed answer leans on the pack, so the pack must point at one Page. The pack is built last, and only when every other rule held: a turn those rules keep never reads the wiki for it. A pack that cannot be built is no retrieval (`no-retrieval`), and the turn falls back rather than failing.
- **Confidence** in [0, 1] measures how far retrieval concentration clears its floors, for a single-kind question: 0.5, plus a quarter each for the best Page's score and its lead, scaled to twice and four times their floors and capped. A question that only just clears both floors scores 0.6875, so the floor sits above that, at 0.72 (`low-confidence` below it). The study's four locate questions scored 0.737 to 0.861; a question at 0.75 with a 0.11 lead scores 0.703 and falls back.

Every decision records its reasons, its confidence and its features: counts, kinds and scores, never the question.

### The bounded fallback

A routed attempt is one Agent invocation, with no validation retry and no pipeline transient retry. Its Agent is built with one request per provider round (`roundAttempts: 1`), so a busy provider hands over at once instead of retrying in place under the native runtime's policy. It has its own 60-second deadline; the evaluation's routed attempts took 5.7 s at p50 and 10.4 s at most. It hands over to the fallback exactly once when:

- the provider is overloaded or rate-limited (`capacity`);
- the provider fails any other way, a network failure or a 500/503 included (`provider-error`);
- the provider's body or the answer never parses or validates (`malformed`);
- the attempt outlives its deadline (`timeout`);
- the routed Agent cannot be built (`unavailable`);
- the answer fails the quality gate (`quality-gate`): it must land on at least one Page that resolves, and every quote must verify verbatim. These are Ask's own grounding checks (ADR-0052), and the benchmark checks the same two before it compares gold.

A cancellation by the caller never falls back, including one that lands between the two attempts; only the routed attempt's own deadline is a `timeout`. The fallback keeps its own bounded retries and is never retried by routing. A turn therefore makes at most one routed invocation, of at most one request per round, plus the fallback's usual budget.

### Surfaces

- **The app.** `/api/ask` routes by default. `CODEWIKI_ASK_ROUTING=off` reproduces the pre-routing Ask exactly. The response names the configuration that answered.
- **The benchmark.** `pnpm bench --routing` routes each qa trial. It refuses any Agent but the frozen one (effort `high` or unset), on which nothing would route while the treatment still claimed a routed policy. The routed Agent is built with the run's own options, `--tools` included, changing only model, effort and the runtime overrides. The treatment records the policy and the overrides. Each trace gains an `ask-routing` event with:
  - the decision;
  - the id of the EvidencePack it read, or null when none was built;
  - every attempt's configuration, outcome, cause and duration. A failed fallback attempt records its own cause; the record's `fallback` stays the cause that started the fallback.

  Both attempts' invocations are traced and counted, in one sequence. Without the flag, a run reproduces the pre-routing benchmark.

## Evidence

The study is summarized under COD-208 in `bench/DECISIONS.md`; its full report and its 15 annotated questions are in git at `f13988f`.

**Four configurations, 3 trials each:**

- Thinking off without a pack lost about 7 points (29/45 to 26/45, 64% to 58%) and *raised* input tokens and cost: Ask made more provider rounds and tool calls.
- Thinking off with an 8k pack matched that 58% overall, and was the cheapest (42% below the frozen cost) and the fastest. By question kind:
  - locate questions held up: 50% against the frozen 33%, with fewer unverified quotes;
  - symbol questions regressed: 67% against 80%;
  - behavior questions regressed: 56% against 72%.
- The frozen configuration with a pack scored best overall, 80%. It read about 18% more input tokens, yet cost 11% less per question, because more of its input hit the provider's cache. It changes every turn's configuration, the fallback's included, so it is a change to Ask's default rather than a route. It is out of scope here and filed as a follow-up.

**The quality floor**, declared before the evaluation ran:

- across all 15 questions, the routed run's success may fall no more than 5 points below always-fallback;
- on routed turns, unverified quotes may be no more frequent than the fallback's on the same questions.

`pnpm bench:analyze-routing --compare` (`scripts/analyze-routing.ts`) checks both and prints PASS or FAIL with the numbers.

**The routed policy against always-fallback, 5 trials each:**

- **Routing.** The policy routed all 4 locate questions and none of the other 11, identically in every trial.
- **Success.** Overall success was 79% against 71%, so the floor held. The 11 unrouted questions scored 42/55 in both runs.
- **Routed turns.** They succeeded in 85% of trials, against 55% on the same questions. Unverified-quote trials were 5% against 30%. Mean cost was $0.00281 against $0.00518 (−46%), and p50 latency 8.3 s against 11.5 s.
- **Overall cost.** A turn cost 15% less.
- **Fallbacks.** 3 of 20 routed turns fell back, all on the quality gate, and none made more than two attempts.

The lift is not established: p = 0.08 on routed turns, and 0.35 overall. What the evidence supports is that the floor holds at a lower cost. The thresholds are also in-sample: they were calibrated on the same four questions.

**The runs predate the review fixes** that set the confidence floor at 0.72, build the pack lazily, give the routed attempt one request per round and its own deadline, split the fallback causes and add the symbol-asking cue. The study and the evaluation ran under routing v1 (a 0.6 floor, no symbol-asking cue, an eagerly built pack); the fixes are v2. Replaying the policy over the study's packs gives the same decision, reasons and confidence for all 15 questions as before them: the four locate questions still route, and no other does. The evaluation's routed attempts ran under the runtime's in-place round retries and no deadline of their own. The routed run's traces hold no retried round, no routed attempt failed on the provider, and the longest took 10.4 s, so neither change would have moved a turn.

## Considered and rejected

- **Routing every question to the cheaper configuration.** It lost about 7 points overall (64% to 58%).
- **Thinking off without a pack.** It made more provider rounds and tool calls than the frozen configuration (4.0 and 5.6 per question, against 3.4 and 5.0), so it read 77% more input and cost 28% more, and it lost about 7 points. Its p50 latency was 11.1 s against 12.5 s.
- **A confidence score that only restates the retrieval floors.** At a 0.6 floor the gate could never fire, since the floors alone guarantee 0.6875. The floor was raised so that low confidence can fall back, as COD-208 requires.
- **A second model, or a general router.** COD-208 forbids a framework before one path is proven. A second native model adapter needs its own evidence.
- **Classifying questions with an Agent.** That spends a call to save a call, and it is not deterministic.

## Consequences

- The Model Setup picker offers DeepSeek's thinking-off effort as "Off (no thinking)".
- COD-214 re-ran this ADR's floor check with 30 held-out questions (COD-214 in `bench/DECISIONS.md`; full report in git at `f13988f`).
  - **The floor held:** overall success was 63% against 64%, and routed turns had fewer unverified quotes, on the held-out questions too.
  - **The lift did not carry over.** On the 4 held-out questions routing took, routed success matched always-fallback (11/20 against 11/20) and cost 24% more as measured. The lift and the saving came from the 4 questions the thresholds were calibrated on.
  - **The cost claim is in doubt too.** Its −46% was measured the way COD-214 found overstates a pack's cache hits, so it needs a cold-cache re-measure before it stands.
- COD-215 made that re-measure, on 43 held-out routed questions priced cold. Routing failed the floor and saved nothing, so this ADR is withdrawn (see the note at the top).
- The thresholds are calibrated on 15 questions from one repository, and the study says so. Widening the routed class, or moving a threshold, takes a new study.
- Traces of turns routing keeps for a retrieval-free reason carry no retrieval features, since no pack is built for them. Calibrating a threshold on such questions needs a pack run (`--evidence`), as the study did.
