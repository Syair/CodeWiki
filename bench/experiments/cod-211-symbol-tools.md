# COD-211: symbol-aware repository tools

**Verdict: keep the tools behind `--tools symbols`, and do not make them the default.**

- None of the three cases improved on its success criterion. `flow` failed all 5 trials in both arms and `diff` passed all 5 in both. `qa`, the A/A control, went from 2/5 to 0/5 with nothing changed.
- The fixed tools behaved as specified. All 53 symbol-tool calls answered `ok`, and none answered `not-found` or `incomplete`. The Agent called `find_references` in every `flow` trial.
- In `flow` the symbols arm traded precision for recall. Two of its trials reached supporting-symbol recall 1, which no baseline trial did. Its median citation precision fell from 1 to 0.6, and mean F1 fell from 0.87 to 0.73. The A/A control moved mean precision by as much (0.90 → 0.57), so at n = 5 this cannot be told from noise.
- Cost has no consistent direction.
  - Over whole trials the symbols arm used 8% fewer input tokens in `flow` and 19% fewer in `diff`.
  - Both gaps come from retries that the baseline arm happened to need more of: all of the `flow` gap, and most of the `diff` gap (see each section).
  - On first attempts alone, `flow` used 16% more input tokens by the mean and 16% fewer by the median.

## Superseded run

An earlier pair at codewiki `b3b2397` measured `find_symbol` and `find_references` with a scan defect. The pair was `bench-20261007-0450-cda0` (baseline) and `bench-20261007-0450-6be3` (symbols).

- **The 400-file cap hid all of `src/lib/`.** Each call scanned at most the first 400 files of the sorted file list, and the cap was counted before any filtering. Docs and wiki Pages sort ahead of `src/`.
  - At the `flow` anchor the first file under `src/lib/` is #502 of 857.
  - At the `diff` checkout it is #461 of 782.
  - So a call without `path_prefix` could not reach `src/lib/` in either case.
- **A scan the cap stopped answered `not-found`.** All 5 `not-found` answers in `6be3` came from such scans.

**The fix** is in `7f98d73` and `df34799`:

- The tools read every candidate, up to 5,000 files.
- They parse only the files that contain the name, and grammar-supported files go first.
- A file over the 1 MiB parse limit is streamed for its matching lines and never loaded.
- When a bound or an unreadable file stops a scan, the tools answer `incomplete`, never `not-found`.

None of that pair's numbers are used below, its baseline arm's included, so every comparison is between arms that ran at the same time on the same code. Its results stay committed under `bench/results/`.

## Setup

| | baseline | treatment |
| --- | --- | --- |
| run | `bench-20261007-1040-fbb2` | `bench-20261007-1041-df25` |
| repository tools | `list_files`, `search_text`, `read_file` | the baseline's, plus `find_symbol`, `read_symbol` and `find_references` |

Everything else was the same in both arms:

- **Agent:** `deepseek` · `deepseek-v4-flash` · effort `high` · API transport.
- **Code:** codewiki `df34799`.
- **Prompt templates:** `3dc50b1112623946`.
- **Runtime policy:** the COD-205 defaults (24 tool rounds, 3 attempts per round, 64k output).
- **Cases:** manifest `03b2c69038eca995` · blessed set · scorer v1 · 5 trials per case.

The two arms ran at the same time on the same machine, so provider weather was shared.

Declaring the three symbol tools adds 486 input tokens to every provider round. The identical first round reads 9,079 tokens in the baseline arm and 9,565 in the symbols arm in `flow`, and 16,829 against 17,315 in `diff`.

`qa` is an **A/A control**. Ask injects its own wiki toolset (ADR-0052), which replaces the repository tools wholesale. The `qa` prompt digest is the same in both arms, and so is its first round (3,947 input tokens). The `qa` arms therefore differ in nothing but the run, and the size of their gap is the noise floor for every other row.

Sources and conventions:

- Trial numbers are 1-based, as in the trace file names.
- Tool counts, invocations and tool outcomes come from the runs' local traces (`bench/traces/`, not committed).
- Everything else is in the committed `trials.jsonl` and `aggregate.json`.

## Per case

Values are p50 [min..max] over 5 trials, with means where a distribution says too little.

### `qa-agent-capacity-pool` (A/A control): no change, by construction

| | baseline | symbols |
| --- | --- | --- |
| success | 2/5 | 0/5 |
| page recall | 1 [1..1] | 1 [1..1] |
| page precision | 1 [0.5..1] · mean 0.90 | 0.5 [0.33..1] · mean 0.57 |
| unverified quotes (total) | 2 | 3 |
| rounds | 2 [2..2] | 2 [2..3] |
| tool calls (mean) | 2.0 | 2.2 |
| input tokens (mean) | 11.6k | 14.3k |
| latency (mean) | 10.6 s | 12.3 s |

The two arms are identical, yet success moved from 2/5 to 0/5 and mean precision from 0.90 to 0.57. Every failure in either arm has one or both of two causes:

- **Pages outside the gold set.** One or two extra Pages drop precision to 0.5 or 0.33. This happened in baseline #5 and in symbols #1, #2, #4 and #5.
- **An unverified quote.** A quote failed verbatim verification in baseline #3 and #4 and in symbols #2 and #3. Baseline #3 and #4 and symbols #3 scored precision 1 and failed on the quote alone.

**At n = 5, a two-trial swing in success is noise.** So is a 0.33 swing in mean precision, and so is a 15–25% difference in tokens or latency.

### `flow-agent-capacity-pool`: no change in success; recall traded for precision; cost without direction

| | baseline | symbols |
| --- | --- | --- |
| success (strict Reference set) | 0/5 | 0/5 |
| supporting-symbol recall | 0.83 [0.83..0.83] | 0.83 [0.67..1] · mean 0.87 |
| citation precision | 1 [0.71..1] · mean 0.91 | 0.6 [0.45..1] · mean 0.68 |
| F1 (mean) | 0.87 | 0.73 |
| rounds | 20 [13..42] | 16 [14..28] |
| tool calls (mean) | 45.0 | 38.0 |
| distinct files read (mean) | 13.0 | 12.8 |
| input tokens (mean) | 572k | 526k (−8%) |
| cached share of input | 92% | 91% |
| output tokens (mean) | 11.2k | 10.8k (−4%) |
| latency | 68.1 s [47.7..136.6] · mean 77.5 s | 63.5 s [56.6..112.5] · mean 71.5 s (−8%) |
| read-path R@5 | 1 in every trial | 1 in every trial |
| validation retries | 2/5 | 1/5 |

**Quality: recall rose at the tail, and precision fell at the median.**

- Every baseline trial cited 5 of the 6 required supporting symbols. In the symbols arm, #3 and #5 cited all 6, and #1 cited 4.
- Both trials that reached recall 1 also cited References outside the gold set, at precision 0.6 and 0.5, so neither matched the strict set.
- The read path did not change. In every trial of both arms the first file read was the gold file (reciprocal rank 1), and both arms read about 13 distinct files per trial.
- One reading is that `find_references` surfaced more use sites and the Agent cited some of them. The run cannot show it, because the traces record no tool arguments and the scorer records no per-symbol result.
- The A/A control moved mean precision by 0.33 and success by two trials. A 0.23 drop in mean precision and two recall-1 trials sit inside that.

**Cost: no consistent direction. Retries and the round limit decide the means.**

- Baseline #1 and #4 failed validation on the first attempt and passed the single ADR-0007 retry. Symbols #2 did the same.
- Each retry is a second invocation, and its usage is counted in that trial's totals above.
- Baseline #1's retry itself ran to the round limit, at 25 rounds and 605k input tokens.
- The two baseline retries together cost 609k input tokens, 18.0k output tokens and 99.6 s of invocation time. The one symbols retry cost 16k, 4.9k and 17.8 s.

On first attempts alone the means reverse:

| first attempt only | baseline | symbols |
| --- | --- | --- |
| rounds | 17 [12..21] | 16 [14..25] |
| input tokens | 430k [231k..710k] · mean 450k | 361k [307k..840k] · mean 523k (+16%) |
| output tokens (mean) | 7.6k | 9.8k (+29%) |
| invocation time (mean) | 49.6 s | 61.5 s (+24%) |

**The symbols arm's first attempts split in two.**

- Three finished in 14–16 rounds, with 21–22 text-tool calls each and 307k–361k input tokens.
- Two (#2 and #5) ran to the round limit: 24 tool rounds, then a final answer round. They made 36 and 43 text-tool calls and used 793k–840k input tokens.
- Every first attempt made 7–10 symbol-tool calls, whichever group it fell in.
- No baseline first attempt reached the limit. Those attempts made 23–42 text-tool calls in 12–21 rounds.
- The two symbols trials at the round limit also had the arm's two lowest precisions (0.45 and 0.5). At n = 5 that is an observation, not an effect.

**Tool mix: the symbol tools replaced text-tool calls about one for one.**

| tool | baseline: all / first attempts | symbols: all / first attempts |
| --- | --- | --- |
| `search_text` | 112 / 85 | 51 / 51 |
| `read_file` | 80 / 67 | 77 / 75 |
| `list_files` | 33 / 29 | 19 / 18 |
| `find_references` | n/a | 26 / 26 |
| `find_symbol` | n/a | 13 / 13 |
| `read_symbol` | n/a | 4 / 4 |
| total | 225 / 181 | 190 / 187 |

On first attempts:

- `search_text` fell by 34 calls and `list_files` by 11.
- `read_file` rose by 8.
- The 43 symbol-tool calls brought the total to within 6 of the baseline.

### `diff-coverage-map-parent`: no change in success; cost without direction

| | baseline | symbols |
| --- | --- | --- |
| success | 5/5 | 5/5 |
| flagged-page recall / false positives | 1 / 0 | 1 / 0 |
| Agent invocations per trial | 3 in every trial | 3, 3, 1, 3, 1 |
| rounds | 9 [5..19] | 8 [1..15] |
| tool calls (mean) | 14.8 | 12.0 |
| input tokens | 111k [62k..432k] · mean 181k | 151k [17k..251k] · mean 145k |
| output tokens (mean) | 19.4k | 15.5k |
| latency | 83.1 s [69.1..105.0] · mean 85.2 s | 63.8 s [36.5..105.8] · mean 67.7 s |

The mean and the median disagree on direction: input tokens are 19% lower by the mean and 37% higher by the median.

**The cost follows the refresh's retries, not the tools.**

- **How the invocations arise.** Each trial refreshes the same two Stale Pages. Invocation 1 is the grouped refresh of both. A Page whose grouped proposal does not pass gets one localized retry (ADR-0039), and those retries are invocations 2 and 3.
- **How many retries ran.** Every baseline trial needed both retries: 10 retry invocations and 498k input tokens in all. Three symbols trials needed them: 6 retry invocations and 394k.
- **The rest of the gap is one grouped refresh.** Baseline #3's grouped refresh explored for 11 rounds and 338k input tokens. The longest symbols one, #3, took 8 rounds and 222k.
- **Retries do not follow tool use.**
  - Four baseline grouped refreshes and three symbols ones answered in one round without calling any tool.
  - Of those seven, symbols #5 then needed no retry, and every other one needed two.
  - Symbols #5 is the cheapest trial in either arm, at 17k input tokens, and it made no tool call at all.
- **The retry prompts were identical.** Both retry prompts carry the same digest in every trial of both arms.
  - A retry prompt embeds the rejected response, so the rejected text was the same every time.
  - That fits the fixed note that the grouped response held no separable proposal for the Page. A proposal the Agent wrote would differ from trial to trial.
  - So the grouped response split cleanly for both Pages or for neither. That is a property of the grouped refresh, not of the repository tools.
- **Per retry, the symbols arm spent more:** a mean of 66k input tokens, against 50k.

The symbols arm called `find_symbol` 6 times in `diff`, in trials #1, #3 and #4. It called `read_symbol` 4 times, all in one retry of #4. Every call answered `ok`.

## Symbol tool use

These figures come from the symbols run's local traces.

| tool | calls (`flow` / `diff`) | trials using it | outcomes | result | latency p50 [max] |
| --- | --- | --- | --- | --- | --- |
| `find_references` | 26 / 0 | 5 of 5 `flow` | 26 `ok` | 3–50 references, p50 18 | 292 ms [678 ms] |
| `find_symbol` | 13 / 6 | 4 of 5 `flow`, 3 of 5 `diff` | 19 `ok` | one declaration every time | 241 ms [1.3 s] |
| `read_symbol` | 4 / 4 | 3 of 5 `flow`, 1 of 5 `diff` | 8 `ok` | 7–255 lines | 2 ms [3 ms] |

- **No call answered anything but `ok`.** That rules out `not-found`, `incomplete`, `unsupported` and `invalid-arguments`.
- **One `find_references` call was marked `truncated`.** It returned 50 references, its default result limit. A truncated answer can also mean an incomplete scan, and the trace does not separate the two causes.
- **Tool time is small next to the provider rounds.** The 26 `find_references` calls took 8.3 s in total, across five first attempts that ran 50–75 s each.

## Failure categories

Neither arm had any of the following:

- a runtime or provider failure;
- a transient retry;
- an exhausted tool budget.

Three invocations ran to the round limit and still completed: baseline #1's `flow` retry, and the first attempts of symbols `flow` #2 and #5. Baseline `flow` #1 and #4 and symbols `flow` #2 failed validation once and passed the retry. Every failed trial in both arms is a scored miss.

Tool problems, from the local traces:

| tool problem | baseline | symbols |
| --- | --- | --- |
| `search_text: rejected` (path outside the invocation's files) | 4 | 0 |
| any symbol-tool outcome other than `ok` | n/a | 0 |

## Recommendation, tool by tool

| tool | keep enabled? | why |
| --- | --- | --- |
| `find_references` | yes, opt-in | The most used of the new tools: 26 calls, in every `flow` trial, and every answer was complete. Because every `flow` trial used it, its effect cannot be separated from the arm's: the recall-1 trials and the precision loss belong to the arm as a whole. Re-test it with more trials, a second `flow` case and `--transcripts`. |
| `find_symbol` | yes, opt-in | 19 calls, each answered with one declaration. It took over part of `search_text`'s work with no measured change in quality or cost. |
| `read_symbol` | yes, opt-in | 8 calls in 10 trials, which is too rare to measure. |

**Default:** keep the frozen COD-205 baseline set.

- No case improved on its success criterion.
- The one quality shift, recall for precision in `flow`, is inside the A/A noise.
- A default change needs a measured gain, and this run has none.

**What would change the verdict:** a `flow` success gain larger than the A/A swing, measured on more trials and on at least a second `flow` case.

## What this run cannot say

- **Why `flow` precision fell and recall rose.** The scorer records the recall and precision fractions, not which gold symbols were missed or which extra References were cited. The traces record no tool arguments. Naming them takes `--transcripts`.
- **Whether the tools change refresh quality.** In this `diff` case, both Stale Pages count as flagged whatever refresh did with them: updated them, asked for Revalidation, or gave up (`needs-full-repair`). The case's Reference conditions are also empty. So its success does not depend on what the Agent proposed, and `diff` measures only cost here.
- **Whether a trustworthy `not-found` helps.** The `diff` case deletes no cited symbol, and no call in this run answered `not-found`.
- **Small effects.** Five trials on one case per workflow cannot separate a five-point change from noise. The A/A control shows a two-trial swing in success on its own.
- **Other repositories.** Every case documents this repository. Symbol tools may matter more where `search_text` is noisier.
