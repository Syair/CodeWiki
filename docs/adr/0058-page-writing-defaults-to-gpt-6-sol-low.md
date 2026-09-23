# ADR-0058: Page writing defaults to Codex GPT-6 Sol at Low effort

Status: Accepted

## Decision

The Page writing feature profile starts on the Codex Agent with `gpt-6-sol` at `low` effort. The other profiles (Planning, Maintenance, Ask) keep their earlier behavior: first available Agent, provider-default model and effort.

The default only fills what the user has not chosen. An unset writing Agent resolves to Codex when it is available, and an unset model or effort for Codex resolves to GPT-6 Sol / Low. Any explicit choice wins, including "Provider default", which is now stored as an explicit empty value instead of being deleted. The default still passes the runtime model allowlist (ADR-0006), so a Codex CLI that does not offer GPT-6 Sol falls back to the CLI default instead of failing the run. Any other Agent keeps its first-available and provider-default behavior. Picker-less writing requests resolve through the same default.

## Evidence

This is a paired trial on the same 6 historical Planning candidates, with the Pages removed from an unreachable single-commit snapshot of the repository. It ran at concurrency 5 with Agent-written References and provenance removed (ADR-0057). Execution time excludes queueing.

| Writer | Total model time | Pages published | Blinded rubric | Major errors |
|---|---:|---:|---:|---:|
| GPT-5.6 Sol · Low (previous run, different day) | 613.6 s | 6/6 | 29/29 | 0 |
| **GPT-6 Sol · Low** | **243.6 s** | 6/6 | 27/29 | 0 |
| GPT-6 Luna · Low | 98.2 s (5 Pages) | 5/6 | 18/23 | 1 |
| GPT-6 Luna · Max | 1,284.5 s | 6/6 | 28/29 | 0 |

- **Scoring:** the reviewers checked each Page against source, blind to which model wrote it, and scored it on its own. They did not compare Pages pairwise, because two earlier pairwise reviews showed position bias.
- **GPT-6 Sol · Low:** the two missed rubric points were omissions, not incorrect statements. It also had the fewest minor errors (1) and citation issues (4).
- **GPT-6 Luna · Low:** it was the fastest, but it was rejected because speed must not cost accuracy.
  - It invented CrossLink targets twice on one Page, so that Page failed to publish.
  - It stated a failure-to-HTTP-409 mapping that the code does the opposite of.
  - Two of its Pages were judged thin.
- **GPT-6 Luna · Max:** it matched Sol's accuracy but took a median of 5.3× as long.

Limits: each writer produced each Page once, the reviewers were Agents, and the GPT-5.6 baseline ran on a different day.

## Consequences

- New installs write Pages faster without any setup. Users who never saved a writing model, including anyone who earlier chose "Provider default" (which was not stored), now get GPT-6 Sol / Low.
- The default is a dated recommendation, not a capability claim. Revisit it with the same paired, blinded protocol when the Codex model catalog changes. Do not change it based on speed alone.
- Effort remains a per-model user choice. The profile recommendation text states the default and why.
