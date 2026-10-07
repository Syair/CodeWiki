# COD-211: symbol-aware repository tools

**Verdict: keep the tools behind `--tools symbols`, and do not make them the default.**

- None of the three cases improved on its success criterion.
- `flow` became 11% faster and moved precision up at the median, but it lost recall at the tail and used 14% more input tokens.
- `diff` cost 80% more input tokens on average for the same perfect score.
- At n = 5, none of these differences is distinguishable from trial-to-trial noise. The `qa` arm measures that noise directly.

## Setup

| | baseline | treatment |
| --- | --- | --- |
| run | `bench-20261007-0450-cda0` | `bench-20261007-0450-6be3` |
| repository tools | `list_files`, `search_text`, `read_file` | the baseline's, plus `find_symbol`, `read_symbol` and `find_references` |

Everything else was the same in both arms:

- **Agent:** `deepseek` · `deepseek-v4-flash` · effort `high` · API transport.
- **Code:** codewiki `b3b2397`.
- **Prompt templates:** `3dc50b1112623946`.
- **Runtime policy:** the COD-205 defaults (24 tool rounds, 3 attempts per round, 64k output).
- **Cases:** manifest `03b2c69038eca995` · blessed set · scorer v1 · 5 trials per case.

The two arms ran at the same time on the same machine, so provider weather was shared.

`qa` is an **A/A control**. Ask injects its own wiki toolset (ADR-0052), which replaces the repository tools wholesale. The `qa` arms therefore differ in nothing but the run, and the size of their gap is the noise floor for every other row.

## Per case

Values are p50 [min..max] over 5 trials, with means where a distribution says too little.

### `qa-agent-capacity-pool` (A/A control): no change, by construction

| | baseline | symbols |
| --- | --- | --- |
| success | 2/5 | 1/5 |
| page recall | 1 [1..1] | 1 [1..1] |
| page precision | 0.5 [0.5..1] · mean 0.7 | 0.5 [0.5..1] · mean 0.7 |
| unverified quotes | 0 | 2 |
| rounds | 2 [2..5] | 2 [2..3] |
| tool calls (mean) | 3.0 | 2.4 |
| input tokens (mean) | 18.4k | 15.9k |
| latency (mean) | 13.1 s | 10.5 s |

The two arms are identical, yet the result moved 2/5 → 1/5. Every failure in both arms comes from the same two causes:

- an extra acceptable Page, which drops precision to 0.5;
- a quote that failed verbatim verification. Trial #4 of the symbols arm scored recall 1 and precision 1 and still failed on one unverified quote.

**A ±1/5 swing is noise at n = 5**, and so is a 20% difference in tokens or latency.

### `flow-agent-capacity-pool`: no change in success; quality mixed; cost mixed

| | baseline | symbols |
| --- | --- | --- |
| success (strict Reference set) | 0/5 | 0/5 |
| supporting-symbol recall | 0.83 [0.67..1] · mean 0.83 | 0.83 [0.5..0.83] · mean 0.73 |
| citation precision | 0.67 [0.63..1] · mean 0.75 | 0.83 [0.3..1] · mean 0.75 |
| F1 (mean) | 0.77 | 0.74 |
| rounds | 19 [17..25] | 22 [16..25] |
| tool calls (mean) | 43.0 | 46.6 |
| input tokens (mean) | 512k | 581k (+14%) |
| cached share of input | 92% | 94% |
| output tokens (mean) | 13.2k | 10.0k (−25%) |
| latency (mean) | 73.6 s | 65.4 s (−11%) |
| read-path R@5 | 1 in every trial | 1 in every trial |
| validation failures | 0 | 0 |

The Agent used the new tools in every trial: `find_symbol` 28 times, `find_references` 26 times, and `read_symbol` once.

They displaced the text tools rather than adding to them:

| tool | baseline calls | symbols calls |
| --- | --- | --- |
| `search_text` | 111 | 90 |
| `read_file` | 73 | 62 |
| `list_files` | 31 | 26 |

The trial that lost the most (#4: recall 0.5, precision 0.3) also had the most `list_files` calls. It ran into the round limit at 25 rounds.

**Effect on recall: none measurable.**

- No symbols trial reached recall 1. One baseline trial did.
- The read path found the gold file in the top three in every trial of both arms.
- The lost recall is therefore a citation choice, not a retrieval miss.
- The probe in COD-206 showed the same pattern: the gold symbol most often left out is `DEFAULT_GLOBAL_AGENT_CAPACITY`, a constant rather than a call target. `find_references` does not surface a constant any better than `search_text` does.

### `diff-coverage-map-parent`: no change in success; cost regressed

| | baseline | symbols |
| --- | --- | --- |
| success | 5/5 | 5/5 |
| flagged-page recall / false positives | 1 / 0 | 1 / 0 |
| rounds | 8 [1..12] | 10 [1..20] |
| tool calls (mean) | 7.0 | 15.2 |
| input tokens (mean) | 94.8k | 171k (+80%) |
| latency (mean) | 67.5 s | 75.3 s (+12%) |

Symbol tool use: `read_symbol` was called 10 times and `find_symbol` 8 times.

**Half of the `find_symbol` calls came back `not-found` (4 of 8).** A refresh asks about symbols the stale Page names. In a diff, those are exactly the symbols that were renamed or removed.

The two trials that used `read_symbol` most ran for 19 and 20 rounds and account for nearly all of the extra tokens. Their score did not change.

## Failure categories

Neither arm had a runtime or provider failure. There were no retries, no budget exhaustion and no validation failures. Every failed trial in both arms is a scored miss.

Tool problems:

| tool problem | baseline | symbols |
| --- | --- | --- |
| `search_text: rejected` | 9 | 5 |
| `read_file: rejected` | 1 | 0 |
| `find_symbol: not-found` | n/a | 5 |

## Recommendation, tool by tool

| tool | keep enabled? | why |
| --- | --- | --- |
| `find_references` | yes, opt-in | It is the most used new tool in `flow`, and median precision rose with it. It is the only signal pointing toward a gain, but it is inside the noise at n = 5. Worth re-testing with more trials and a second flow case. |
| `find_symbol` | yes, opt-in | It substitutes for `search_text` without changing quality. In `diff` it fails half the time on renamed or removed symbols, which only costs a round. |
| `read_symbol` | opt-in only; never the default | It went almost unused in `flow`. In `diff` it drove the two most expensive trials with no change in score. |

**Default:** keep the frozen COD-205 baseline set. No case improved on its success criterion. A default that raises input tokens by 14% to 80% needs a measured gain to pay for it.

## What this run cannot say

- **Per-symbol supporting recall.** The scorer records the recall fraction, not which gold symbol each trial missed. Naming the missed symbols takes `--transcripts`.
- **Small effects.** Five trials on one case per workflow cannot separate a five-point change from noise, and the A/A control shows a one-trial swing in success on its own.
- **Other repositories.** Every case documents this repository. Symbol tools may matter more where `search_text` is noisier.
