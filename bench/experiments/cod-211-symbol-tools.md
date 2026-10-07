# COD-211: symbol-aware repository tools

**Verdict: keep the tools behind `--tools symbols`, and do not make them the default.**

- None of the three cases improved on its success criterion.
- `flow` moved precision up at the median, but it lost recall at the tail and used 14% more input tokens. It looked 11% faster with 25% fewer output tokens, but that gap comes from two baseline trials that needed a validation retry. Without those retries, latency is level and output tokens are 9% lower (see the `flow` section).
- `diff` cost 80% more input tokens on average for the same perfect score.
- At n = 5, none of these differences is distinguishable from trial-to-trial noise. The `qa` arm measures that noise directly.

> **Correction from code review: the per-tool findings are withdrawn until a re-run.** The `find_symbol` and `find_references` this run measured had a scan defect. The fix is on this branch, and a re-run of both arms on the fixed tools is pending.
>
> - **The 400-file cap hid all of `src/lib/`.** Each call scanned at most the first 400 files of the sorted file universe, and the cap was counted before any filtering. Docs and wiki Pages sort ahead of `src/`.
>   - At the `flow` anchor `0d5ad65` the universe is 857 files. The first file under `src/lib/` is #502, and the gold file `src/lib/agents/capacity.ts` is #505.
>   - At the `diff` checkout (sources `728f9e7`, wiki `68e4c3f`) the universe is 782 files. The first file under `src/lib/` is #461, and `src/lib/wiki/coverage-map.ts` is #603.
>   - So a call without `path_prefix` could not parse any file under `src/lib/` in either case.
> - **A scan the cap stopped answered `not-found`.** When it found nothing, the tool said "No declaration with that name", and the trace outcome was `not-found` either way. Only the result's `scanComplete` field told a stopped scan from a real absence.
> - **What the run's local traces show** (`bench/traces/`, not committed):
>   - **Every `not-found` was a stopped scan.** A trace keeps each result's size (`resultChars`, the length of its JSON). The `not-found` error is 101 characters with `scanComplete: false` and 100 with `true`. All 5 `not-found` answers in the symbols run (4 in `diff`, 1 in `flow`) are 101 characters, so all 5 came from scans that reported `scanComplete: false`. None of them established an absence.
>   - 7 of the 28 `flow` `find_symbol` calls came back `ok` with zero declarations from a truncated scan.
>   - All 26 `find_references` calls report `truncated`, as every call without a prefix did.
>   - The traces record no tool arguments, so calls with and without a prefix cannot be separated.
>
> The fixed tools read every candidate (up to 5,000 files) and parse only the files that contain the name, grammar-supported files first. A file over the 1 MiB parse limit is streamed for its matching lines, never loaded. When a bound or an unreadable file stops a scan, they answer `incomplete` instead of `not-found`.
>
> The verdict above changes no default, so it stands. The reasons given for `find_symbol` and `find_references` below do not.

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
| validation retries | 2/5 | 0/5 |

**Most of the latency and output-token gap is the baseline's validation retries.**

- Baseline trials #1 and #5 failed validation on the first attempt and passed the single ADR-0007 retry (`notes.validationAttempt: 2` in `trials.jsonl`). No symbols trial needed the retry.
- Each retry is a second invocation, and its rounds, tokens and latency are counted in that trial's totals above.
- According to the run's local traces, the two retries together added 5 rounds, 6 tool calls, 31.3k input tokens, 11.4k output tokens and about 42 s.
- With those second invocations removed, the baseline means are about 506k input tokens, 10.9k output tokens and 65.1 s. Against them the symbols arm is +15% input, −9% output, and level on latency (65.4 s).
- The retry gap may itself be an effect of the tools, but 2/5 against 0/5 cannot be told from noise at n = 5.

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
- The probe in COD-206 showed the same pattern: the gold symbol most often left out is `DEFAULT_GLOBAL_AGENT_CAPACITY`, a constant rather than a call target.
- This run cannot say whether `find_references` surfaces that constant better than `search_text`. Without narrowing, neither tool could reach its file: `src/lib/agents/capacity.ts` sorts #505 of 857, past both the symbol tools' 400-file cap and `search_text`'s 500-file cap.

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

**Half of the `find_symbol` calls came back `not-found` (4 of 8), and none of them established an absence.**

- Renamed or removed symbols do not explain it. The case's manifest note records that no cited symbol was deleted between `68e4c3f` and `728f9e7`: `communityView` was rewritten, and `buildCoverageMapView` only lost a parameter.
- All 4 came from scans that reported `scanComplete: false`. In the run's local traces each of these results is 101 characters, the length of the `not-found` error with `scanComplete: false` (with `true` it is 100).
- As run, that flag was false only when the 400-file cap stopped the scan, a file could not be read, or a file containing the name was too large to parse. No tracked file at `68e4c3f` or `728f9e7` is over the 1 MiB parse limit.
- At this checkout every file under `src/lib/` sorts past #400 (`src/lib/wiki/coverage-map.ts` is #603 of 782), so a call without a prefix could not find any `src/lib/` declaration.

The two trials that used `read_symbol` most ran for 19 and 20 rounds and account for nearly all of the extra tokens. Their score did not change.

## Failure categories

Neither arm had a runtime or provider failure, a transient retry, or budget exhaustion. Two baseline `flow` trials failed validation once and passed the retry (see above); no symbols trial did. Every failed trial in both arms is a scored miss.

Tool problems, from the run's local traces:

| tool problem | baseline | symbols |
| --- | --- | --- |
| `search_text: rejected` | 9 | 5 |
| `read_file: rejected` | 1 | 0 |
| `find_symbol: not-found` | n/a | 5 |

All 5 `not-found` answers came from scans that reported `scanComplete: false` (each result is 101 characters; see the `diff` section), so none of them established an absence. The fixed tools report such a scan as `incomplete`.

## Recommendation, tool by tool

The reasons for `find_references` and `find_symbol` are provisional until the re-run on the fixed tools.

| tool | keep enabled? | why |
| --- | --- | --- |
| `find_references` | yes, opt-in | Used in every `flow` trial (26 calls, against 28 for `find_symbol`). Median precision rose with it, but inside the noise at n = 5. As run, it could not parse `src/lib/` without a `path_prefix`, so its effect is unmeasured. Re-test it on the fixed tools, with more trials and a second flow case. |
| `find_symbol` | yes, opt-in | It substituted for `search_text` without changing quality. Without a prefix it could not reach `src/lib/`, and every `not-found` it answered came from a scan that reported `scanComplete: false`. Re-test it on the fixed tools. |
| `read_symbol` | opt-in only; never the default | It went almost unused in `flow`. In `diff` it drove the two most expensive trials with no change in score. |

**Default:** keep the frozen COD-205 baseline set. No case improved on its success criterion. A default that raises input tokens by 14% to 80% needs a measured gain to pay for it.

## What this run cannot say

- **What `find_symbol` and `find_references` are worth.** As run, a call without `path_prefix` covered only the first 400 of 782–857 files, none of them under `src/lib/`, and reported a stopped scan as `not-found`. A re-run of both arms on the fixed tools is pending.
- **Per-symbol supporting recall.** The scorer records the recall fraction, not which gold symbol each trial missed. Naming the missed symbols takes `--transcripts`.
- **Small effects.** Five trials on one case per workflow cannot separate a five-point change from noise, and the A/A control shows a one-trial swing in success on its own.
- **Other repositories.** Every case documents this repository. Symbol tools may matter more where `search_text` is noisier.
