# COD-204: EvidencePacks for code questions

**Verdict:** the EvidencePack works as a contract, but no budget is shown to improve Ask. The first run's lead for the 8k pack did not hold up in the re-run: its strict precision, a row the quote check does not touch, fell from 8/10 to 4/10, not distinguishable from the baseline's 5/20 (p = 0.43). In this run the 2k pack leads on strict precision, 9/10 against 5/20 (p = 0.001 within the run). It is also the only pack arm that used fewer input tokens than the baseline. But the same 2k configuration scored 5/10 in the first run, and almost every precision miss on this case is the same extra Page. So the 2k result is a direction, not a finding. Keep the pack opt-in (`--evidence`), do not make it Ask's default, and re-test it with more `qa` cases under COD-207.

Two facts about the quote check, both from the re-run's transcripts:

- **The fix changed no verdict in the re-run.** The fix let a quote cross a paragraph break inside a section. All 303 quotes get the same verdict from the old check as from the new one.
- **One sentence produced 11 of the 18 unverified quotes.** That sentence starts with a `<Citation>` component, which the prose leaves out. In 10 of the 11, the quote filled in the component with the symbol name in backticks. The eleventh changed a word.

## The contract, verified in vivo

Each arm ran 10 trials, each in its own fresh worktree. Every trial in an arm selected a byte-identical pack:

- the 10 local traces of each pack arm hold one identical pack summary, so there is one `packId` per arm;
- every pack is v2 and records revision `0d5ad65a326afbafcf31724425c3c0608f663ff4` (the full sha) and wiki digest `25142d72a42855b0`.

The traces record ids, scores, forms, digests and reasons. They record no evidence text, no Page titles and no question text. That summary is committed as `evidence-pack.json` in each pack arm's directory, and the table below is read from it.

| budget | used | items | truncated | dropped (all over-budget) |
| --- | --- | --- | --- | --- |
| 2,000 | 1,976 | 3 | 1 | 45 |
| 4,000 | 3,999 | 7 | 1 | 41 |
| 8,000 | 7,996 | 19 | 1 | 29 |

The gold Page (`agent-capacity-pool`) ranked first at every budget. At 8k, all seven of its sections were included: the lead and its six H2 sections, so the whole Page. At 4k, the seventh item is a gold section truncated to its first 65 of 299 tokens. The acceptable Page (`agent-execution`) never entered a pack.

Every pack also carried Pages that are on topic only lexically. The first of these, `page-refresh-and-revalidation`, ranked third at every budget.

These v2 packs select the same items, forms, text digests and drops as the first run's v1 packs. Only the version, the revision and therefore the `packId` differ, as the v2 recompute predicted.

## Setup

Common to every arm:

- **Case:** `qa-agent-capacity-pool`, run with `pnpm bench --case qa-agent-capacity-pool --trials 10 --transcripts`.
- **Agent:** `deepseek` · `deepseek-v4-flash` · effort `high`.
- **Code:** codewiki `1d06e70`.
- **Prompt templates:** `3dc50b1112623946` in every arm. Each arm's first prompt is byte-identical to the one it sent in the first run (same prompt digest).
- **Runtime policy:** the COD-205 defaults.
- **Tools:** Ask's toolset, available in every arm.

All five arms ran concurrently.

| arm | treatment | run |
| --- | --- | --- |
| baseline | none | `bench-20261007-1051-737b` |
| symbol tools | `--tools symbols` | `bench-20261007-1052-fa83` |
| pack 2k | `--evidence 2000` | `bench-20261007-1052-4b26` |
| pack 4k | `--evidence 4000` | `bench-20261007-1052-6d9b` |
| pack 8k | `--evidence 8000` | `bench-20261007-1052-b8fb` |

Ask injects its own wiki toolset, so **the symbol-tool arm is a second baseline** (see COD-211). Below, the two are pooled as the n = 20 baseline. The gap between them is reported separately, because it is the measured noise floor.

The committed artifacts are under [`cod-204/`](cod-204/), one directory per run. Each has its `trials.jsonl`, `aggregate.json` and `report.md`, and each pack arm also has its `evidence-pack.json`. The traces and transcripts stayed local. The transcripts were read only to classify the quotes and the extra Pages below.

## Results

Definitions:

- **Strict precision** means precision = 1: no Page outside the required and acceptable set was cited.
- **A p50** is the median of the trials in `trials.jsonl`; with an even n, that is the mean of the two middle values. A run's `aggregate.json` takes the upper of the two middle values instead, so its p50 can differ slightly.
- **A validation retry** is a second Ask invocation after the first response was rejected. Every retry here was for returning more than the 8 quotes allowed.

| | baseline (pooled, n=20) | pack 2k | pack 4k | pack 8k |
| --- | --- | --- | --- | --- |
| success | 4/20 (0.20) | 5/10 | 2/10 | 4/10 |
| page recall | 1 in every scored trial | 1 | 1 | 1 |
| strict precision | 5/20 (0.25) | **9/10** | 4/10 | 4/10 |
| precision (mean, scored trials) | 0.63 | 0.95 | 0.72 | 0.68 |
| trials with an unverified quote | 6/20 | 4/10 | 3/9 | 2/10 |
| unverified quotes / quotes checked | 7/122 | 4/54 | 5/62 | 2/65 |
| trials with a validation retry | 2/20 | 1/10 | 4/10 | 4/10 |
| tool calls (mean) | 3.1 | 2.3 | 3.1 | 2.9 |
| `get_page` calls (mean) | 1.75 | 1.1 | 1.7 | 2.0 |
| rounds (mean) | 2.9 | 2.2 | 3.2 | 3.2 |
| trials past two rounds | 10/20 | 1/10 | 6/10 | 6/10 |
| input tokens (p50 / mean) | 18.1k / 21.0k | 15.5k / 17.1k | 36.2k / 33.2k | 47.2k / 45.6k |
| cached share of input | 66% | 74% | 79% | 84% |
| output tokens (p50) | 1.8k | 1.8k | 2.8k | 3.9k |
| latency (p50 / mean) | 12.9 s / 15.0 s | 11.9 s / 13.6 s | 16.3 s / 17.4 s | 22.5 s / 20.8 s |
| failure categories | none: every failure is a scored miss | none | `output-unparseable` × 1 | none |

The 4k arm has one unscored trial (trial 0). Its first response had more than 8 quotes, and the retry was invalid JSON, with a raw line break inside a string. Its quality rows count 9 scored trials, and its strict-precision and success rows count it as a miss.

Input tokens move in steps with the number of rounds: about 11.8k for a two-round trial and 24.5k for a three-round one. The median therefore jumps between steps: the two identical baseline arms have p50s of 11.8k and 24.5k. Compare cost by the mean. At the mean, the 2k pack used 0.81× the baseline's input tokens, 4k 1.6× and 8k 2.2×.

### The noise floor

The two baseline arms ran identical configurations. This time they agreed:

| | baseline | symbol tools |
| --- | --- | --- |
| success | 2/10 | 2/10 |
| strict precision | 3/10 | 2/10 |
| trials with an unverified quote | 3/10 | 3/10 |

That agreement does not make n = 10 precise. In the first run, the same pair split 0/10 against 5/10 on success, where a two-sided Fisher exact test gives p = 0.033. That split was scored by the stricter quote check (see [the first run](#superseded-the-first-run)).

Strict precision gives a second check. The quote check never touches it, and each arm sent the same prompt in both runs. So for that row, the first run is a replicate of this one:

| strict precision | first run | re-run | Fisher p |
| --- | --- | --- | --- |
| baseline | 2/10 | 3/10 | 1.0 |
| symbol tools | 6/10 | 2/10 | 0.17 |
| pack 2k | 5/10 | 9/10 | 0.14 |
| pack 4k | 5/10 | 4/10 | 1.0 |
| pack 8k | 8/10 | 4/10 | 0.17 |

Three of the five configurations moved by 4 in 10 between runs, although nothing that affects this row changed. Trials that run concurrently against one provider are evidently not independent enough for a Fisher test to be read at face value.

Against this floor:

- pack-2k strict precision is 9/10 vs 5/20 (p = 0.001). Across both runs it is 14/20 vs 13/40 (p = 0.012). That is below the p = 0.033 the identical pair reached by chance. But this report tests three budgets on several rows, and these p-values understate run-to-run noise, so it does not clear the floor.
- pack-2k success is 5/10 vs 4/20 (p = 0.12).
- pack-8k strict precision is 4/10 vs 5/20 (p = 0.43). Across both runs it is 12/20 vs 13/40 (p = 0.055).
- validation retries at 4k and 8k together are 8/20 vs 2/20 (p = 0.065). The first run's local traces show a similar split, 7/20 against 3/20, though they do not record the reason.

None of these is a finding. The 2k precision gap is the largest direction measured, and it is the one to re-test.

### What n = 10 cannot show

- A rate difference smaller than about 4 in 10. Unchanged configurations moved that much between runs.
- A trend with budget. Across both runs, strict precision is 14/20 at 2k, 9/20 at 4k and 12/20 at 8k, which is not monotone.
- Whether any effect belongs to selection or to this case. On this case, strict precision mostly measures one decision (see below).

### Where selection helps

**Precision, at 2k only.** Almost every precision miss is the same Page. `scout-ahead-speculation` was cited in 25 of the 27 trials that cited a Page outside the gold set. It describes a caller of the capacity pool, and it is in no pack.

| arm | trials citing `scout-ahead-speculation` | other extra Pages |
| --- | --- | --- |
| baseline (pooled) | 15/20 | none |
| pack 2k | 1/10 | none |
| pack 4k | 4/9 | `batchprogressview-2` (1) |
| pack 8k | 5/10 | `agent-and-generation-controls` (1), `per-page-generation-lifecycle` (1) |

The 2k arm also read fewer Pages: 9 of its 10 trials called `get_page` once, against 10 of 20 baseline trials. The traces record which tool was called, not which Page it read, so they cannot say why the 2k trials looked elsewhere less.

### Where it removes or dilutes evidence

**The pack adds to the lookup; it does not replace it.** Every trial in every arm called `get_page`. At 8k, three trials skipped `search_wiki`, but the arm made more `get_page` calls (2.0 per trial) than the baseline did (1.75).

Quotes show the same thing. Most verified quotes match only the raw Page body that `get_page` serves: they carry markup such as backticks or bold, or text the prose omits. So they were copied from `get_page`, not from the pack or `search_wiki`:

| | baseline (pooled) | 2k | 4k | 8k |
| --- | --- | --- | --- | --- |
| verified quotes that match only the raw body | 101/115 | 45/50 | 57/57 | 44/63 |

**Larger packs cost more without measured gain.** At 4k and 8k, 6 of 10 trials went past two rounds, and 4 of 10 were re-asked for returning more than 8 quotes. A retry is a second Ask invocation, and it resends the whole prompt, pack included. Because the pack sits in the user prompt, it is also resent every round; most of that is served from cache (66% → 84%). At 2k, 9 of 10 trials finished in two rounds (vs 10/20 baseline, p = 0.049).

**The acceptable Page was never selected.** `agent-execution` never entered a pack. Lexical selection at these budgets prefers more sections of the best Page, plus lexically similar Pages, over a structurally related one. COD-207's expanded retrieval targets this gap.

#### Failures split between extra Pages and quotes

A trial passes only if it cites exactly the gold Page set and every quote verifies. Each arm's failures, from `trials.jsonl`:

| arm | failures | extra Page only | unverified quote only | both | unparseable |
| --- | --- | --- | --- | --- | --- |
| baseline (pooled) | 16 | 10 | 1 | 5 | 0 |
| pack 2k | 5 | 1 (trial 5) | 4 (trials 1, 3, 4, 6) | 0 | 0 |
| pack 4k | 8 | 4 (trials 3, 4, 6, 8) | 2 (trials 2, 9) | 1 (trial 1) | 1 (trial 0) |
| pack 8k | 6 | 4 (trials 0, 2, 3, 8) | 0 | 2 (trials 1, 7) | 0 |

Extra Pages cause most failures in the baseline, at 4k and at 8k. At 2k, where extra Pages almost vanished, unverified quotes cause most of its failures.

#### Why the quotes failed

The transcripts hold each final response. The quotes were re-checked against the anchor's wiki (`0d5ad65`), and the result reproduces every trial's recorded count.

| arm | quotes checked | unverified | `<Citation>` filled in | inline markup changed | a word changed | wrong Page |
| --- | --- | --- | --- | --- | --- | --- |
| baseline (pooled) | 122 | 7 | 6 | 0 | 0 | 1 |
| pack 2k | 54 | 4 | 2 | 2 | 0 | 0 |
| pack 4k | 62 | 5 | 2 | 1 | 2 | 0 |
| pack 8k | 65 | 2 | 0 | 1 | 1 | 0 |
| total | 303 | 18 | 10 | 4 | 3 | 1 |

Each unverified quote is counted once, under its most salient defect. Two of them have a second defect, noted below.

What each column means:

- **`<Citation>` filled in (10):** all ten are one sentence on the gold Page. In the raw body, a `<Citation … symbol="configuredAgentCapacity" />` component starts it. The prose leaves the component out. Each of these quotes put `` `configuredAgentCapacity` `` in its place. This is the only way an unverified quote crossed content the prose omits. Neither haystack contains the result, so it cannot verify: ADR-0052's amendment lets a quote skip omitted content, not supply it. Each quote also keeps other backticks, which the prose strips, so only the raw body could ever match it. With the component replaced by `` `configuredAgentCapacity` `` in the raw body, all ten verify. With it replaced by the plain name, in either haystack, none do. On its own, this sentence failed three trials that cited the right Pages: baseline trial 5 and 2k trials 1 and 4.
- **Inline markup changed (4):** backticks or bold were dropped from part of a quote and kept elsewhere, or bold was turned into code.
- **A word changed (3):** "Calls" became "Call"; that quote also dropped the backticks around `release()`. "reads" became "readers"; that quote is the eleventh from the `<Citation>` sentence, and it left the component out. In the third, "pool key" became "Pool key", copied from a component attribute.
- **Wrong Page (1):** text from a component attribute on `scout-ahead-speculation`, attributed to the gold Page. It also changed "any" to "Any", so it would not verify on its own Page either.

No unverified quote crossed a paragraph break or fenced code. No quote in the re-run depended on the fix: the old check, which reads one paragraph at a time, gives all 303 quotes the same verdict.

## Recommendation

- **Default:** Ask stays as it is, with the EvidencePack off. Nothing here clears the noise floor.
- **Budget to carry forward:** `--evidence 2000`. In this run it was the cheapest arm and had the largest precision lead: 9/10 strict precision, against 4/10 at 4k and at 8k and 5/20 for the baseline. Across both runs its strict precision is not distinguishable from 8k's (14/20 vs 12/20, p = 0.74), and in this run it used 37% of 8k's mean input tokens.
- **Next:**
  - Under COD-207, hold the budget and vary only the retriever, comparing `lexical` with `expanded`, `hybrid` and `reranked`. Only three items fit at 2k, which leaves an expanded retriever little room to add a structurally related Page. So run 2k and 8k, and drop 4k.
  - Add `qa` cases. On this case, strict precision mostly measures whether the answer also cites `scout-ahead-speculation`. One case cannot tell a selection effect from a case effect.
  - Run each configuration in more than one run, at different times. A single concurrent run of 10 can move by 4 in 10.
  - Decide under ADR-0052 whether the raw-body haystack, the one `get_page` serves, should render a self-closing `<Citation … symbol="X" />` as `` `X` ``, or whether the check should compare without markup. Filling in that component caused 10 of the 18 unverified quotes, in four of five arms, and it is independent of the pack. The first option verifies all 10. The second verifies them only if the prose also renders the component as its name. Rendering it into the prose haystack alone verifies none, because each quote keeps other backticks that the prose strips.
  - Consider an instruction variant that lets the pack replace the first lookup, since that is the only way the pack saves tool calls. It changes the prompt, so it is its own treatment.

## Superseded: the first run

The first run is `bench-20261007-0506-c3bf` (baseline), `-59a2` (symbol tools), `-cb18` (2k), `-94c8` (4k) and `-3ad5` (8k), at codewiki `fc88c2d`, with pack v1. It is superseded because its success and unverified-quote rows were scored by the earlier, stricter quote check. That check read Page prose one paragraph at a time, so a quote copied across a paragraph break inside one pack passage had to match the raw body instead. It could fail to verify when the raw body had markup inside the quoted span. `b8a5a16` and `1d06e70` changed the check, and [ADR-0052](../../docs/adr/0052-ask-is-a-grounded-synthesis-surface.md) was amended to match.

The first run kept no transcripts, so nobody can tell how many of its quote verdicts the stricter check changed. In the re-run the change moved none of them. The first run's artifacts stay under [`cod-204/`](cod-204/). [The noise floor](#the-noise-floor) still uses three things from it:

- its strict-precision row, as a replicate;
- its baseline pair's success split, 0/10 against 5/10, as the yardstick for chance;
- its validation-retry counts, 7/20 at 4k and 8k against 3/20 for the baseline pair, read from its local traces.

Of the three, only the success split depends on the quote check. It was scored by the stricter one, which the re-run suggests changes few verdicts or none.
