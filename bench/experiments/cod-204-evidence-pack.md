# COD-204: EvidencePacks for code questions

**Verdict:** the EvidencePack works as a contract, and a pre-loaded 8k-token pack is the most promising `qa` configuration measured so far. It is **not proven better**, and it costs about 2.3× the input tokens. Keep it opt-in (`--evidence`) and do not make it Ask's default. Re-test it under COD-207 retrieval with more cases.

> **Correction after review: a re-run is pending.** At `fc88c2d`, Ask's quote check could not verify a quote copied across a paragraph break inside one pack passage (see [Failures](#failures-split-between-extra-pages-and-quotes)). The check is fixed now. The bug acts mainly on the three pack arms: the baselines had no pack, and a `search_wiki` passage is a single paragraph. No transcripts were kept, so nobody can tell how many of the pack arms' unverified quotes it caused. The fixed check is also a little looser in every arm (see [ADR-0052](../../docs/adr/0052-ask-is-a-grounded-synthesis-surface.md)'s amendment). Until all five arms are re-run with `--transcripts`, treat the **success** and **unverified-quote** rows as provisional. Citation precision is scored on the Page set alone, so the precision direction is not affected.

## The contract, verified in vivo

Each arm ran 10 trials, each in its own fresh worktree. Every trial in an arm selected a byte-identical pack:

- the 10 local traces of each pack arm hold one identical pack summary, so there is one `packId` per arm;
- every pack recorded revision `0d5ad65` (pack v1 abbreviated the sha) and wiki digest `25142d72a42855b0`.

The traces record ids, scores, forms, digests and reasons. They record no evidence text, no Page titles and no question text. That summary is committed as `evidence-pack.json` in each pack arm's directory, and the table below is read from it.

| budget | used | items | truncated | dropped (all over-budget) |
| --- | --- | --- | --- | --- |
| 2,000 | 1,976 | 3 | 1 | 45 |
| 4,000 | 3,999 | 7 | 1 | 41 |
| 8,000 | 7,996 | 19 | 1 | 29 |

The gold Page (`agent-capacity-pool`) ranked first at every budget. At 8k, all seven of its sections were included: the lead and its six H2 sections, so the whole Page. The acceptable Page (`agent-execution`) never entered a pack.

Every pack also carried Pages that are on topic only lexically. The first of these, `page-refresh-and-revalidation`, ranked third at every budget, which makes it the main way selection could mislead.

**These are pack v1.** Review changed two things, and the pack is now v2:

- `minPartialTokens` now bounds the size of the partial item that is included, not the budget left.
- Ask's revision is now the full commit sha.

Recomputed under v2 against the anchor's wiki (`askEvidencePack` alone, no Agent), all three packs select the same items, forms, text digests and drops. The smallest partial item, 65 tokens at 4k, still clears the 64-token floor. Only the version, the revision and therefore the `packId` change.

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

The committed artifacts are under [`cod-204/`](cod-204/). Each run has its `trials.jsonl`, `aggregate.json` and `report.md`. Each pack arm also has its `evidence-pack.json`. The full traces stayed local, and no transcripts were kept.

## Results

"Strict precision" means precision = 1: no Page outside the required and acceptable set was cited. A p50 is the median of the trials in `trials.jsonl`; with an even n, that is the mean of the two middle values. A run's `aggregate.json` takes the upper of the two middle values instead, so its p50 can differ slightly.

| | baseline (pooled, n=20) | pack 2k | pack 4k | pack 8k |
| --- | --- | --- | --- | --- |
| success (provisional) | 5/20 (0.25) | 4/10 | 3/10 | 5/10 |
| page recall | 1 in every trial | 1 | 1 | 1 |
| strict precision | 8/20 (0.40) | 5/10 | 5/10 | **8/10** |
| precision (mean) | 0.68 | 0.75 | 0.75 | 0.90 |
| trials with an unverified quote (provisional) | 7/20 | 1/10 | 3/10 | 3/10 |
| tool calls (mean) | 2.7 | 2.6 | 2.8 | 2.6 |
| rounds (mean) | 2.7 | 2.6 | 3.0 | 2.8 |
| input tokens (p50 / mean) | 11.8k / 18.5k | 15.5k / 21.7k | 36.3k / 30.4k | 26.9k / 38.9k |
| cached share of input | 65% | 72% | 77% | 82% |
| output tokens (p50) | 1.6k | 2.2k | 2.7k | 2.8k |
| latency (p50 / mean) | 10.2 s / 14.0 s | 15.2 s / 16.1 s | 17.4 s / 19.5 s | 13.7 s / 17.7 s |
| failure categories | none: every failure is a scored miss | none | none | none |

### The noise floor

The two baseline arms ran identical configurations, yet they finished **0/10 and 5/10**. A two-sided Fisher exact test on that pair gives p = 0.033.

So at n = 10 a naive α = 0.05 test reports a "significant" difference between two copies of the same treatment. Trials that run concurrently against one provider are evidently not independent enough for that test.

Success depends on quote verification, so this floor is provisional too. The pair's strict precision does not depend on it: 2/10 and 6/10 (p = 0.17).

Against this floor:

- pack-8k strict precision is 8/10 vs 8/20 (p = 0.058);
- pack-8k success is 5/10 vs 5/20 (p = 0.23);
- pack-2k unverified quotes are 1/10 vs 7/20 (p = 0.21).

None of these is a finding. They are directions. The last two rest on quote verification, so they wait on the re-run.

### Where selection helps

**Precision.** With the gold Page's sections in front of it, the model cited a Page outside the gold set less often. Strict precision rose with the budget: 0.40 → 0.50 → 0.50 → 0.80. At 8k, the pack holds the whole gold Page, all seven sections, and the model rarely went looking elsewhere.

### Where it removes or dilutes evidence

**Tool calls did not fall.** Every pack arm averaged 2.6 to 2.8 tool calls, against the baseline's 2.7:

- every trial called `get_page`, including every 8k trial, although the 8k pack already held the whole gold Page;
- every trial but one (8k trial 6) also ran `search_wiki`.

The trace records which tool was called, not which Page it read. The pack adds to the context rather than replacing the lookup, so its whole cost is extra input tokens. Because the pack sits in the user prompt, it is also resent every round; most of that is served from cache (65% → 82%).

#### Failures split between extra Pages and quotes

A trial passes only if it cites exactly the gold Page set and every quote verifies. Each arm's failures, from `trials.jsonl`:

| arm | failures | extra Page only | unverified quote only | both |
| --- | --- | --- | --- | --- |
| baseline (pooled) | 15 | 8 | 3 | 4 |
| pack 2k | 6 | 5 (trials 1, 4, 5, 8, 9) | 1 (trial 3) | 0 |
| pack 4k | 7 | 4 (trials 5, 6, 8, 9) | 2 (trials 0, 4) | 1 (trial 7) |
| pack 8k | 5 | 2 (trials 2, 7) | 3 (trials 0, 5, 8) | 0 |

Extra Pages cause most failures at 2k and 4k. Quotes are the larger share only at 8k, where the pack held the whole gold Page.

The quote counts are not reliable yet. A pack passage joins the paragraphs of one section, with the markup stripped the way `search_wiki` strips it. At `fc88c2d`, Ask's quote check looked for a quote in two places:

- the stripped prose, one paragraph at a time;
- the raw Page body, which still has its markup.

A quote copied verbatim from a pack passage across a paragraph break therefore failed both checks whenever the raw body had markup inside the quoted span. The check now reads each section's paragraphs as one passage. No transcripts were kept, so it is unknown how many of the pack arms' quote failures (1, 3 and 3 trials) were such copies.

The baselines had no pack to copy from, and each `search_wiki` passage is one paragraph. So the bug could fail a baseline quote only if the model joined two adjacent passages of one section, or stripped the markup itself. The fixed check now lets such a quote verify. It also lets a quote verify across code the stripped prose leaves out ([ADR-0052](../../docs/adr/0052-ask-is-a-grounded-synthesis-surface.md)'s amendment). That means the 7 baseline trials with an unverified quote can move as well, so the quote and success figures of every arm wait on the re-run.

**The acceptable Page was never selected.** `agent-execution` never entered a pack. Lexical selection at these budgets prefers more sections of the best Page, plus lexically similar Pages, over a structurally related one. COD-207's expanded retrieval targets this gap.

**The mid budget is worst on cost.** At 4k, the seventh item is a gold section truncated to its first 65 of 299 tokens. The 4k arm's p50 input is higher than the 8k arm's because more of its trials went past a second round: 6 of 10 at 4k, against 4 of 10 at 8k. It is the least efficient configuration measured.

## Recommendation

- **Default:** Ask stays as it is, with the EvidencePack off. Nothing here clears the noise floor, and the best arm costs about 2.3× the input tokens at p50.
- **Keep for experiments:** `--evidence 8000`. It is the strongest direction on citation precision, at an output and latency cost within noise.
- **Next:**
  - Re-run all five arms with `--transcripts` under the fixed quote check. Settle the success and quote rows before COD-207 builds on them.
  - Under COD-207, hold the 8k budget and vary only the retriever, comparing `lexical` with `expanded`, `hybrid` and `reranked`.
  - Add `qa` cases: one case cannot tell a selection effect from a case effect.
  - Consider an instruction variant that lets the pack replace the first lookup, since that is the only way the pack saves tool calls. It changes the prompt, so it is its own treatment.
