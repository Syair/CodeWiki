# COD-204: EvidencePacks for code questions

**Verdict:** the EvidencePack works as a contract, and a pre-loaded 8k-token pack is the most promising `qa` configuration measured so far. It is **not proven better**, and it costs about 2.3× the input tokens. Keep it opt-in (`--evidence`) and do not make it Ask's default. Re-test it under COD-207 retrieval with more cases.

## The contract, verified in vivo

Each arm ran 10 trials, each in its own fresh worktree. Every trial in an arm selected a byte-identical pack:

- the trial traces show one `packId` per arm;
- every pack recorded revision `0d5ad65` and wiki digest `25142d72a42855b0`.

The traces record ids, scores, forms, digests and reasons. They record no evidence text, no Page titles and no question text.

| budget | used | items | truncated | dropped (all over-budget) |
| --- | --- | --- | --- | --- |
| 2,000 | 1,976 | 3 | 1 | 45 |
| 4,000 | 3,999 | 7 | 1 | 41 |
| 8,000 | 7,996 | 19 | 1 | 29 |

The gold Page (`agent-capacity-pool`) ranked first at every budget. At 8k, six of its sections were included. The acceptable Page (`agent-execution`) never entered a pack.

Every pack also carried Pages that are on topic only lexically. The first of these, `page-refresh-and-revalidation`, ranked third at every budget, which makes it the main way selection could mislead.

## Setup

Common to every arm:

- **Case:** `qa-agent-capacity-pool`, run with `pnpm bench --case qa-agent-capacity-pool --trials 10`.
- **Agent:** `deepseek` · `deepseek-v4-flash` · effort `high`.
- **Code:** codewiki `fc88c2d`.
- **Prompt templates:** the same digest in every arm.
- **Runtime policy:** the COD-205 defaults.
- **Tools:** Ask's toolset, available in every arm.

All five arms ran concurrently.

| arm | treatment | run |
| --- | --- | --- |
| baseline | none | `bench-20261007-0506-c3bf` |
| symbol tools | `--tools symbols` | `bench-20261007-0506-59a2` |
| pack 2k | `--evidence 2000` | `bench-20261007-0506-cb18` |
| pack 4k | `--evidence 4000` | `bench-20261007-0506-94c8` |
| pack 8k | `--evidence 8000` | `bench-20261007-0506-3ad5` |

Ask injects its own wiki toolset, so **the symbol-tool arm is a second baseline** (see COD-211). Below, the two are pooled as the n = 20 baseline. The gap between them is reported separately, because it is the measured noise floor.

The full artifacts are under [`cod-204/`](cod-204/).

## Results

"Strict precision" means precision = 1: no Page outside the required and acceptable set was cited.

| | baseline (pooled, n=20) | pack 2k | pack 4k | pack 8k |
| --- | --- | --- | --- | --- |
| success | 5/20 (0.25) | 4/10 | 3/10 | 5/10 |
| page recall | 1 in every trial | 1 | 1 | 1 |
| strict precision | 8/20 (0.40) | 5/10 | 5/10 | **8/10** |
| precision (mean) | 0.68 | 0.75 | 0.75 | 0.90 |
| trials with an unverified quote | 7/20 | 1/10 | 3/10 | 3/10 |
| tool calls (mean) | 2.7 | 2.6 | 2.8 | 2.6 |
| rounds (mean) | 2.7 | 2.6 | 3.0 | 2.8 |
| input tokens (p50 / mean) | 11.8k / 18.5k | 15.5k / 21.7k | 36.3k / 30.4k | 26.9k / 38.9k |
| cached share of input | 65% | 72% | 77% | 82% |
| output tokens (p50) | 1.7k | 2.2k | 2.7k | 2.8k |
| latency (p50 / mean) | 10.5 s / 14.1 s | 15.2 s / 16.1 s | 17.4 s / 19.5 s | 13.7 s / 17.7 s |
| failure categories | none: every failure is a scored miss | none | none | none |

### The noise floor

The two baseline arms ran identical configurations, yet they finished **0/10 and 5/10**. A two-sided Fisher exact test on that pair gives p = 0.033.

So at n = 10 a naive α = 0.05 test reports a "significant" difference between two copies of the same treatment. Trials that run concurrently against one provider are evidently not independent enough for that test.

Against this floor:

- pack-8k strict precision is 8/10 vs 8/20 (p = 0.058);
- pack-8k success is 5/10 vs 5/20 (p = 0.23);
- pack-2k unverified quotes are 1/10 vs 7/20 (p = 0.21).

None of these is a finding. They are directions.

### Where selection helps

**Precision.** With the gold Page's sections in front of it, the model cited a Page outside the gold set less often. Strict precision rose with the budget: 0.40 → 0.50 → 0.50 → 0.80. At 8k, the pack holds six of the gold Page's sections and the model rarely went looking elsewhere.

### Where it removes or dilutes evidence

**Tool calls did not fall.** In every arm the model still ran `search_wiki` and then `get_page` on the gold Page in about 2.6 calls. The pack adds to the context rather than replacing the lookup, so its whole cost is extra input tokens. Because the pack sits in the user prompt, it is also resent every round; most of that is served from cache (65% → 82%).

**Quote verification stayed the binding failure.** Every pack arm's remaining failures are either:

- an extra Page (pack 2k and 4k), or
- one quote that failed verbatim verification.

The quote failures cost 3 of the 8k arm's 5 failures. The pack's text is verbatim prose, so it does not cause them. It does not cure them either.

**The acceptable Page was never selected.** `agent-execution` never entered a pack. Lexical selection at these budgets prefers more sections of the best Page, plus lexically similar Pages, over a structurally related one. COD-207's expanded retrieval targets this gap.

**The mid budget is worst on cost.** At 4k, the truncated seventh item is a 65-token tail of a gold section. Its p50 input is higher than at 8k because more trials took a fourth round. It is the least efficient configuration measured.

## Recommendation

- **Default:** Ask stays as it is, with the EvidencePack off. Nothing here clears the noise floor, and the best arm costs about 2.3× the input tokens at p50.
- **Keep for experiments:** `--evidence 8000`. It is the strongest direction on citation precision, at an output and latency cost within noise.
- **Next:**
  - Under COD-207, hold the 8k budget and vary only the retriever, comparing `lexical` with `expanded`, `hybrid` and `reranked`.
  - Add `qa` cases: one case cannot tell a selection effect from a case effect.
  - Consider an instruction variant that lets the pack replace the first lookup, since that is the only way the pack saves tool calls. It changes the prompt, so it is its own treatment.
