# COD-207: retrieval and reranking strategies

**Verdict:** make `hybrid` the EvidencePack's default retrieval strategy, with `lexical` as its automatic fallback.

- It was the best strategy in the offline study (MRR 0.829 vs 0.798).
- It was the best arm end to end: 7/10, against 5/10 for `lexical`, 4/10 for `reranked` and 3/10 for `expanded`. Every one of those gaps is inside the noise floor.
- It costs about 5 ms more per query (p50 7.8 ms vs 3.0 ms) and 156 ms to build an index once per wiki revision. It needs no dependency, no storage and no provider spend.

Do not use `reranked`. Offline it trails `hybrid` on ranking at 1.8 times the latency. End to end it scored 4/10, one trial below `lexical`, with the same sections of the gold Page in its pack. `expanded` may help questions that name a code symbol, but this study cannot show it, because its symbol score is true by construction (see "Where expansion seems to win").

## What was compared

Every strategy implements one versioned candidate interface (`src/lib/evidence/retrieval.ts`) and feeds the same EvidencePack selection (pack v2). The following were held constant across all strategies:

- the same weights;
- an 8k-token budget;
- a 48-candidate ceiling;
- the same model, prompts and runtime policy.

| strategy | version | what it adds over lexical |
| --- | --- | --- |
| `lexical` (`wiki-lexical`) | 1 | none (IDF-weighted term coverage, as in COD-204) |
| `expanded` (`wiki-expanded`) | 1 | Pages citing a symbol the question names, and one-hop forest, CrossLink and cited-file neighbors of the top 5 lexical Pages. Proximity is the strength of that edge. |
| `hybrid` (`wiki-hybrid`) | 1 | a hashed-subword TF-IDF vector space (words plus character trigrams, 1,024 buckets), fused with lexical by reciprocal rank (k = 60). Adds a `semantic` signal. |
| `reranked` (`wiki-reranked`) | 2 | the top 96 lexical sections re-scored by BM25 (k1 1.2, b 0.75) plus the share of the question's adjacent term pairs that are adjacent in the section too, with only stop words removed on both sides. Adds a `rerank` signal. |

**`reranked` v1 and v2.** Before reading adjacency, v1 dropped every non-query term from the section and every repeated term from the question, so two query terms counted as adjacent however much other content stood between them. Review fixed that as v2. The offline study and the end-to-end `reranked` column below are both v2. The first end-to-end arm ran v1 and selected a different pack; it is kept only as a superseded note under the end-to-end table.

**Dependencies and index lifecycle.** None of the strategies adds a dependency.

- The embedder is versioned code (`hashed-subword@1`), which pins it.
- Its index lives in memory. It is keyed by the wiki's content digest plus the embedder version, and at most 4 indexes are kept.
- A changed Page changes the digest, so a stale index cannot be read.
- An embedder that throws, or that returns all-zero similarity, falls back to `lexical`, and the pack records it as `fallback: semantic-failed` or `semantic-empty`.
- Whether an index was built or reused is reported beside the pack, never inside it. The first end-to-end run caught this: `built` was part of the pack's identity and split one selection into two `packId`s. That was fixed before this report.

## Offline study: 451 known-answer queries, no Agent

The study ran `pnpm bench:retrieval` at anchor `0d5ad65` against 1,098 sections, using the selection described above. The output is [`cod-207/retrieval-study-8000.txt`](cod-207/retrieval-study-8000.txt). The per-type metrics and the misses are in [`cod-207/retrieval-0d5ad65-8000.json`](cod-207/retrieval-0d5ad65-8000.json). Every number in this section comes from those two files.

The latencies come from that one run on one machine. The ordering of the strategies carries over to other machines; the exact milliseconds do not. The index is built once and timed on its own (156 ms). Every query then reads it from the cache. Before any query is timed, an untimed pass of each strategy fills the per-section term caches. So no strategy's first query pays for the index or the caches.

| strategy | R@1 | R@3 | R@10 | MRR | pack recall | p50 / p95 ms |
| --- | --- | --- | --- | --- | --- | --- |
| lexical | 0.718 | 0.863 | 0.922 | 0.798 | 0.929 | 3.0 / 6.6 |
| expanded | 0.734 | 0.876 | 0.929 | 0.812 | 0.967† | 6.2 / 12.5 |
| **hybrid** | **0.758** | **0.878** | **0.942** | **0.829** | 0.947 | 7.8 / 14.2 |
| reranked | 0.741 | 0.876 | 0.938 | 0.815 | 0.945 | 14.0 / 21.9 |

The same results broken down by query type, showing MRR and pack recall for each:

| strategy | purpose (150) | capability (150) | symbol (150) |
| --- | --- | --- | --- |
| lexical | 0.948 · 1.000 | 0.690 · 0.947 | 0.754 · 0.840 |
| expanded | 0.949 · 1.000 | 0.695 · 0.933 | 0.790† · 0.967† |
| hybrid | **0.970** · 1.000 | **0.720** · 0.953 | **0.795** · 0.887 |
| reranked | 0.958 · 1.000 | 0.702 · 0.967 | 0.784 · 0.867 |

† True by construction for `expanded`, so not evidence of retrieval quality. See "Where expansion seems to win".

Every strategy ranks the manifest question's gold Page first.

**Where semantic retrieval wins.** `hybrid` fixed 10 lexical misses and broke 1.

Most of the fixes are code-shaped:

- symbol queries for compound identifiers such as `CategorizationResult`, `DriftSweepResult` and `StartBatchOptions`, whose Pages discuss "categorization result" or "drift sweep" in prose. The trigrams bridge the casing, and lexical folding cannot;
- capability prose that paraphrases the Page.

**Where it fails on code.** The one regression is `DELETE`: a generic word that the vector space spreads across every Page that mentions deleting.

**Where expansion seems to win, and why the study cannot tell.** For symbol queries, `expanded` raises the chance that the gold Page enters the pack from 0.84 to 0.97. That number is circular:

- A symbol query's gold is every Page whose References cite the symbol.
- `expanded` seeds from exactly those Pages, so every gold Page enters its candidates by construction.
- The 0.97 therefore shows that the seeding works as built. It does not show that the citing Pages answer the question; that needs symbol gold written by a person.
- The same References also feed the shared `symbol` signal for every strategy, but only for sections that strategy retrieved on its own.

Without the symbol queries, `expanded` has the lowest pack recall of the four: 0.967, against 0.973 for `lexical`, 0.977 for `hybrid` and 0.983 for `reranked`. These figures are recomputed from the manifest, purpose and capability rows, weighted by their query counts (301 queries).

It also breaks 3 queries (1 purpose, 2 capability), where a neighbor outranks the answer.

**Where reranking adds nothing.** `reranked` nearly matches `hybrid` on pack recall (0.945 vs 0.947). It trails `hybrid` on ranking (MRR 0.815 vs 0.829), and it takes 1.8 times as long.

**Caveat on the query set.** These types are proxies derived from the wiki itself. A Page's purpose was written by the same author as its body, so `purpose` is easier than a stranger's question. The ordering between strategies is what carries over; the absolute values are optimistic.

## End to end: `qa-agent-capacity-pool`, 8k pack, 10 trials per strategy

The `lexical`, `expanded` and `hybrid` arms ran concurrently at `314ab81`. The `reranked` arm ([`bench-20261007-1052-9d08`](cod-207/bench-20261007-1052-9d08/)) ran alone at `f0467be`, after the v2 fix, about five and a half hours later.

- Between those two commits, the only change that reaches a `reranked` trial is the v2 adjacency fix.
- Apart from the commit and the strategy, the run fingerprint is identical to the other arms': manifest, prompt templates, scorer, model and effort, repository access, budgets and pack configuration. The traces record the same wiki revision (`0d5ad65`, wiki `25142d72a42855b0`).
- Because it ran at a different time, provider load may have differed. That matters most for its latency row.
- All four arms were scored by the quote check as it stood before `b8a5a16`, COD-204's review fix that lets a verified quote cross a paragraph break inside one section. `1d06e70` later documented that rule and extended its wording to omitted code and markup, without changing the check. Neither commit is on this branch. The four arms' unverified-quote counts compare with each other, not with runs scored after `b8a5a16`.

Each arm selected one byte-identical pack in every trial; `hybrid` did so after the identity fix above, checked by comparing items. Every `reranked` trace records `wiki-reranked` version 2 in its pack. The artifacts are under [`cod-207/`](cod-207/). The p50s below are the median of the ten trials in `trials.jsonl`. Each run's `aggregate.json` reports the upper of the two middle trials instead, so its p50s can differ.

| | lexical | expanded | hybrid | reranked (v2) |
| --- | --- | --- | --- | --- |
| success | 5/10 | 3/10 | **7/10** | 4/10 |
| strict citation precision | 6/10 | 6/10 | **7/10** | 4/10 |
| trials with an unverified quote | 2 | 5 | **1** | **1** |
| precision (mean) | 0.80 | 0.80 | 0.85 | 0.70 |
| page recall | 1 in every trial | 1 | 1 | 1 |
| rounds (mean) | 3.1 | 3.1 | **2.6** | 2.7 |
| tool calls (mean) | 2.7 | 3.1 | 2.6 | 2.6 |
| input tokens (p50 / mean) | 39.8k / 42.4k | 36.5k / 42.9k | **26.7k / 36.1k** | 37.5k / 38.3k |
| latency (p50 / mean) | 18.0 s / 17.8 s | 14.7 s / 19.1 s | 13.2 s / 16.8 s | 15.9 s / 17.4 s |
| gold Page share of the pack | 0.26 | 0.15 | 0.15 | 0.26 |
| failures (runtime or provider) | none | none | none | none |

**Superseded: `wiki-reranked@1`.** The first `reranked` arm, [`bench-20261007-0522-0825`](cod-207/bench-20261007-0522-0825/), ran v1 at `314ab81` alongside the other three. Its pack held 3 of the gold Page's 7 sections (0.15 of the pack; v2 holds all 7, 0.26). It scored 4/10 success, 4/10 strict citation precision and 2 trials with an unverified quote. Its artifacts stay as the record of v1. No conclusion in this report rests on it.

**Replication.** `lexical` at 8k scored 5/10 here and 5/10 in COD-204. The selection was identical; only the pack version changed.

**Noise floor.** COD-204's A/A control split 0/10 against 5/10. Against that floor, every gap in the success row is a direction, not a result. Fisher's exact test puts `hybrid`'s 7/10 at p = 0.65 against `lexical`'s 5/10, and at p = 0.37 against `reranked`'s 4/10. For the same test to tell a 0.7 success rate from 0.4 with 80% power at p < 0.05 takes about 50 trials per arm, not 10.

**Agreement.** The top of the order matches the offline study: `hybrid` ranked first in both, and it also used the fewest rounds and the least input. Below it the two disagree. Offline, `reranked` and `expanded` both beat `lexical` on MRR; end to end, both scored below it. At n=10, neither the agreement nor the disagreement is evidence on its own.

**Why `reranked` adds nothing here.** v2 put all seven sections of the gold Page in the pack, the same 2,114 tokens as `lexical`, and only one of its trials had an unverified quote. Each of its six failures cited a Page outside the gold set (precision 0.5 with recall 1); the traces do not record which. Its pack differs from `lexical`'s only in order and in about 1.25k of the other 5.9k tokens. The remaining 4,631 tokens are the same text in both packs: eight sections whole, plus the 232-token prefix of `deepseek-agent-adapter#4` that `lexical` kept when it truncated that section. The difference:

- v2 adds 1,255 tokens: `deepseek-agent-adapter#2`, the 104 tokens of `#4` that `lexical` cut, `project-agent-telemetry-sink`, `lag`, and two truncated sections, `scout-result-caching` (226 of 574 tokens) and `server-discovery-record` (70 of 256);
- `lexical` has 1,251 tokens instead: `bottom-up-expansion-the-shared-expand-path`, `per-page-generation-lifecycle` and `agent-model-selection-controls`, all whole.

Reranking did not raise citation precision on this question. The one-trial gap to `lexical` says nothing either way at n=10.

**Gold share does not track success here.** `hybrid` scored 7/10 with the gold Page at 0.15 of its pack; `lexical` and `reranked` v2 scored 5/10 and 4/10 at 0.26. `reranked` v1 and v2 both scored 4/10 at 0.15 and 0.26. Ten trials per arm on one question cannot tell whether this is real or noise.

**Why `expanded` hurts here.** It was the worst arm on this natural-language question: 3/10, with 5 trials containing an unverified quote. Its neighbors (`direct-authoring-write-path`, `outline-pipeline-plan-phase`, `scout-result-caching`) took the space that lexical gave to more sections of the gold Page. The model then quoted from a neighbor and got the wording wrong. Expansion dilutes the pack when the question does not name code. Whether it helps when the question does name code is still unmeasured (see "Where expansion seems to win").

## Recommendation

| question | answer |
| --- | --- |
| default strategy | `hybrid` |
| fallback | `lexical`. This is automatic on embedder failure or empty similarity, and recorded in the pack. |
| task boundary | A question naming a code symbol (backticks, camelCase, snake_case) is the candidate for `expanded`'s identifier seeding. This study cannot measure it: the 0.97 symbol pack recall is the seeding rule scoring itself. The next experiment folds the seeding into `hybrid` and measures it against symbol gold written by a person. It is not a change made here. |
| `reranked` | Not worth its latency on this corpus. Offline (v2) it trails `hybrid` on ranking at 1.8 times the latency. End to end (v2) it scored 4/10, against 7/10 for `hybrid` and 5/10 for `lexical`, with the same gold sections in its pack as `lexical`. |
| a neural embedder | Not justified yet. The subword space already bridges the casing and morphology this wiki needs. A model would add a pinned weight file, storage and invalidation on every digest change. The `Embedder` interface accepts one when a corpus shows synonym failures the trigrams cannot bridge. |

These results are not enough to change Ask's default (COD-204 kept the pack opt-in), so `--evidence` stays opt-in. With `--evidence`, `--retrieval hybrid` is the configuration to carry forward, including into COD-208.
