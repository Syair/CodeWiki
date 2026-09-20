# Planning uses optional task-scoped decision adapters

Status: accepted for an experimental comparison rollout; no production speedup or calibrated accuracy is claimed.

## Task configuration

Version 2 keeps one registered provider/model and three independent modes: `tasks.consolidation`, `tasks.frontierAlias`, and `tasks.scoutContext`, each `off | shadow | active`. All default off. Stored v1 settings migrate only the Consolidation consumer; Planning always starts off. The settings API accepts canonical v2, so an old browser cannot overwrite the new task choices with a v1 global toggle. Unknown settings still fail closed. Removing credentials preserves the original Agent path. Disabling one task never changes another.

Foreground Planning and Scout-ahead each snapshot settings once per batch, then pass the snapshot through Scout, merge/fold and Frontier. Survey, deterministic Coverage/slicing, semantic Merge synthesis, generation and human review are unchanged. Consumers speak `DecisionProvider`, not TypeSafe primitives. Compatible models can be selected globally after their adapter, capabilities and task policy have been registered and evaluated.

## Handoff comparison

The existing frontier candidate filter supplies at most eight same-kind, opposite-direction, different-slice pairs with overlapping key tokens. Exact matches remain mechanical. A self-contained Choice asks `same | different | insufficient_evidence` using only keys, directions, area IDs and cited paths, never source bodies. Shared paths and similar names alone do not prove endpoint identity.

Shadow runs the original Planning Agent alongside the decision provider and returns only the original matches. Active skips the original call only if every pair passes this model's frontier gate; otherwise the entire bounded comparison uses the original Agent. Cancellation cannot start a fallback. Comparison failure remains best-effort and cannot fail Planning. Agent JSON must have one unique, in-range verdict per input pair, so missing outputs are not scored as negatives. A failed baseline is recorded as failed and excluded from agreement counts.

The Jev frontier policy has experimental confidence/probability gates 0.95/0.98, independently versioned from Consolidation. These values are not validation results. Raw and gated agreement have separate denominators. The existing frontier core still owns identities, evidence staleness, match groups and persistence; the adapter does not create Pages or approve proposals.

## Scout context experiment

A second bounded Choice judges optional nearby Page purpose summaries as relevant, irrelevant or insufficient evidence. Only confident `irrelevant` decisions may clear a purpose summary. Titles, IDs, types, roles, parents, Area/ancestor summaries, target gaps, source allowlists and import edges remain intact. Existing Page identities remain visible to prevent duplicate proposals. The bounded Planning Brief is rebuilt from the selected evidence, so omitted prose is not silently reintroduced through a duplicate context channel.

Observe (`shadow`) keeps the exact original Scout prompt and records potential context reduction. Active uses the selected prompt. Unknown, failed or low-confidence classifications retain summaries. A `filtered` outcome means context changed, not that the Scout ran faster; an unchanged Scout invocation is never counted as avoided. The selector has its own versioned experimental 0.95/0.98 gates.

The selector cache stores bounded omission indexes and counters in one advisory entry per slice under the existing Scout cache directory. Its key includes provider, model, complete policy, exact decision request, original bounded Wiki evidence and source evidence hash. Cache hits do not repeat classification or jitter with probabilities. Failed calls are not cached. Active Scout cache keys include the selected prompt and decision identity; off/shadow keep the original key. Off/shadow Scout-result hits run neither model. Active hits reuse the selector cache before looking up the Scout result. Results retain the original full evidence hash and nearby Page metadata for proposal/backlog and speculative revalidation. No source-staleness check is weakened by selection.

## Evaluation and reports

Decision history remains bounded, contains no prompts/source/credentials, and now identifies the task, policy, actual baseline Agent/model/effort, raw/gated comparisons, potential/actual context characters and selector reuse. Persistence failure cannot invalidate useful Planning output.

`scripts/planning-decision-eval.ts` defaults to dry-run. Explicit `--live --out <new-directory>` runs three rounds against GPT-5.6-Sol / Medium on authored synthetic fixtures. It checkpoints each trial, rejects existing result files to prevent accidental repeat spend, checks original versus selected Scout inputs with alternating order, and records real durations, missing target claims, outputs and CLI model headers. It never applies proposals or reads private source for the fixture. Its predeclared labels are reviewable expectations, not human-reviewed gold. CLI token summaries and observed exec markers are retained without inventing exact API usage or complete tool counts.

The synthetic fixture is a smoke test for the bounded mechanism, not proof of real repository quality or whole-Planning speed. Roll out shadow first; inspect positive, negative and insufficient-evidence cases, false endpoint links, proposal omissions and actual end-to-end waits before opting into active behavior. Changing providers or tasks requires recalibration rather than carrying thresholds across confidence semantics.
