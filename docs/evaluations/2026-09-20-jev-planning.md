# Jev Planning pilot: measured result, 2026-09-20

Recommendation: keep both Planning steps in shadow and Consolidate off. The implementation supports independent switches, but this test does not justify activating either replacement.

The baseline was GPT-5.6-Sol / Medium, verified from every CLI invocation header. Three rounds used the fixed, authored synthetic fixtures in `scripts/planning-decision-fixture.ts`. No private source was used and no Wiki proposals were applied. Labels were declared before the calls and include rationales; they are reviewable fixture expectations, not human-reviewed gold.

## Handoff matching

| Round | Jev | Sol Medium | Accepted | Positive matches accepted | Agent calls avoidable |
|---|---:|---:|---:|---:|---:|
| 1 | 258 ms | 7,253 ms | 4 / 8 | 0 | 0 |
| 2 | 153 ms | 6,479 ms | 4 / 8 | 0 | 0 |
| 3 | 230 ms | 7,873 ms | 4 / 8 | 0 | 0 |

Jev's raw choices were stable across rounds: three same, five different. All three positive aliases fell below the current gate. It also classified both evidence-insufficient examples as different, including one accepted negative. This does not create a false positive link, but demonstrates that the three-way semantics are not yet calibrated. Saying “zero incorrect accepted links” alone would hide the fact that no positive link was accepted at all.

Sol agreed with the intended binary action in rounds 1 and 3, but rejected all eight pairs in round 2, including the three positive fixtures. Agreement with a baseline is therefore not a substitute for evidence-backed labels. The current active policy requires all eight judgments to pass, so these batches would all fall back to the Agent. The lower Jev latency does not currently remove an Agent call.

## Scout context

The fixture deliberately includes ten clearly unrelated nearby summaries plus one relevant existing Page. In all three rounds Jev omitted exactly those ten summaries and retained the relevant one. Page identities, Area context, seed gaps, code scope and import edges stayed present.

Prompt length fell from 9,110 to 4,844 characters (46.8%). This is a character count, not a measured provider input-token reduction.

| Round | Original Scout | Selected Scout + selector | Missing target files (original / selected) |
|---|---:|---:|---:|
| 1 | 54.364 s | 52.963 s | 0 / 0 |
| 2 | 54.087 s | 66.473 s | 0 / 0 |
| 3 | 45.489 s | 53.478 s | 0 / 0 |

Mean elapsed time rose from 51.313 s to 57.638 s, about 12.3%. The small sample and output/CLI variance do not prove the selector causes that increase; they do rule out claiming demonstrated acceleration here. Both modes produced valid proposals covering the fixture's two target files. Inspection of their final topics found the core rotation, expiration/revocation, replay-family invalidation and audit behavior present. Some runs split audit details into a second Module; others kept one Flow. This is a limited fixture check, not a full repository omission audit.

This experiment bypasses Scout caches and times the Scout unit, not Survey, Merge, Frontier, review or page generation. Production end-to-end Planning speed remains unmeasured. CLI `tokens used` summaries and observed exec markers were retained in the local raw artifact, but no exact input/output billing or complete tool-round count is inferred from them.

## Reproduction and rollout

- Preview without model calls: `pnpm exec tsx scripts/planning-decision-eval.ts`.
- Paid synthetic comparison: `pnpm exec tsx scripts/planning-decision-eval.ts --live --out <fresh-local-directory>`.
- Read the sibling JSON for per-round judgments, gates, timings, fixture hash and limitations.
- Observe real Planning in shadow, inspect missed positive aliases and real context relevance, and measure full Planning waits before choosing active mode. Do not lower thresholds merely to improve this fixture's pass count.

The selector cache and Scout-result cache have separate identities; repeated production cache hits avoid the extra request. Independent settings let future registered models replace Jev without editing Planning's domain logic. See ADR-0055 for the implemented boundaries.
