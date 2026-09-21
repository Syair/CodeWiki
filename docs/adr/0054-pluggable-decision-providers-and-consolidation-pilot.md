# Typed decisions have a provider boundary separate from Agents

Status: accepted for the Consolidation pilot. Task-scoped settings and Planning consumers are extended by ADR-0055.

An Agent generates text and can inspect a repository. A decision provider evaluates a fixed set of typed questions against evidence supplied by CodeWiki. Jev cannot replace an Agent's text generation contract. The two ports therefore remain separate: `Agent.invoke` for authorship, `DecisionProvider.evaluate` for choice, boolean probability, and rubric scoring. TypeSafe wire primitives are translated only in its adapter. No decision provider gets repository tools or a write operation.

## Configuration and credentials

Model Setup exposes an initially disabled Decision acceleration switch, provider/model selection, and two modes. Compare with Agent (`shadow`, the initial mode) runs both reviewers but returns only the existing Maintenance Agent verdicts. Use judgments (`active`, explicitly selected) can avoid the Agent call when every candidate passes the pilot gate. Both modes leave the Consolidation approval/apply boundary intact.

Settings live on the local server in `~/.codewiki/decisions.json`, outside the wiki and outside browser preferences. Each review reads one snapshot. Disabling stops new decision requests; an already running review retains its snapshot and can be cancelled separately. The current model is pinned to `jev-1.13.0`. Unknown settings fail closed to disabled defaults.

TypeSafe uses the same restricted, atomic, cross-process-locked `~/.codewiki/secrets.json` as DeepSeek, under `providers.typesafe`. `TYPESAFE_API_KEY` takes precedence over the saved key, and the UI/API refuse editing an environment-managed key. Save, replace, and remove affect only the requested provider. Neither API ever returns a key. The original DeepSeek functions remain compatibility wrappers around this shared store.

## Pilot contract

The deterministic Consolidation detector still proposes the exact moves. The decision reviewer receives the existing judge's meaning-only candidate descriptions: titles, purposes, and Category shelf transitions; never references or source contents. One Choice per candidate selects endorse, unrelated topics, inverted hierarchy, wrong shelf, or insufficient evidence. Flag explanations come from fixed reason-code templates rather than invented generated prose. Verdict identity includes kind, subject, and destination, preserving the current client join.

The initial Jev gate requires confidence >= 0.90 and selected-option probability >= 0.95. These are conservative experimental starting values, **not calibrated accuracy claims**. They are stored with the provider/model's Consolidation policy, not a universal threshold. Any uncertain, missing, invalid, unavailable, oversized, or failed judgment sends the whole proposal through the original judge. This intentionally simple first pilot does not partially blend reviewers. Shadow comparisons use only accepted decisions and report their denominator and abstentions.

Questions are packed into at most 12 candidates per request, with a maximum 120 candidates admitted to the pilot. The adapter additionally bounds UTF-8 input size, choice cardinality, and score levels. It validates the returned model, exact answer IDs, answer kinds, probability options and sums, and selected values before exposing a result. Four concurrent decision requests share a server-wide pool. The complete decision pass has a 3-second abort deadline (including queue time); the HTTP adapter makes one attempt and falls back rather than spending the acceleration budget on retries. User cancellation never launches the fallback. API keys are only sent to the fixed HTTPS TypeSafe origin; redirects are refused.

There is no decision cache in this pilot. Every review computes live candidates and reads current settings; no old model or evidence result can be reused accidentally. Cached decisions, if later introduced, must bind provider/model, question/policy version, candidate identities, and all evidence revisions.

## Evaluation and extensibility

The response and Model Setup history distinguish accelerated, shadow, and fallback outcomes. The server retains at most 50 reports with candidate counts, accepted/abstained judgments, comparison/disagreement counts, request/token counts, decision/total durations, baseline outcome, and avoided Agent calls. It persists no candidate text, source paths, prompts, responses, or credentials. Missing token usage stays absent. A comparison against an Agent is not ground truth or an accuracy score. Telemetry failure does not discard a completed review.

To add an equivalent provider, implement the neutral port, register its factory and metadata/models, connect its credentials to the shared lifecycle, and supply an evaluated task policy. Feature code continues to ask the same domain questions. Selecting the registered provider once then routes all enabled decision steps through that provider. New confidence semantics require their own evaluation; never copy Jev's thresholds by assumption.

Before expanding beyond this pilot, evaluate accepted and abstained cases against human-reviewed examples, including ambiguous hierarchy, cross-shelf moves, misleading descriptions, and non-English content. Measure end-to-end latency (including fallback), p95, actual calls avoided, cost, and corrections. Planning, Drift, search, generation, and Area/Category naming are unchanged by this implementation.

References: [TypeSafe API](https://docs.typesafe.ai/api), [models](https://docs.typesafe.ai/models), [confidence](https://docs.typesafe.ai/confidence), [known limitations](https://docs.typesafe.ai/model-jaggedness/jev-1.13). Checked 2026-09-20.
