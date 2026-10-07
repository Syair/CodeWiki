# COD-207: retrieval and reranking strategies

**Verdict:** make `hybrid` the EvidencePack's default retrieval strategy, with `lexical` as its automatic fallback.

- It was the best strategy in the offline study (MRR 0.829 vs 0.798).
- It was the best arm end to end (7/10 vs 5/10 for lexical), though that gap is inside the noise floor.
- It costs about 4.5 ms more per query and about 150 ms to build an index once per wiki revision. It needs no dependency, no storage and no provider spend.

Use `expanded` only for questions that name a code symbol. Do not use `reranked`.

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
| `reranked` (`wiki-reranked`) | 1 | the top 96 lexical sections re-scored by BM25 (k1 1.2, b 0.75) plus adjacent query-term pairs. Adds a `rerank` signal. |

**Dependencies and index lifecycle.** None of the strategies adds a dependency.

- The embedder is versioned code (`hashed-subword@1`), which pins it.
- Its index lives in memory. It is keyed by the wiki's content digest plus the embedder version, and at most 4 indexes are kept.
- A changed Page changes the digest, so a stale index cannot be read.
- An embedder that throws, or that returns all-zero similarity, falls back to `lexical`, and the pack records it as `fallback: semantic-failed` or `semantic-empty`.
- Whether an index was built or reused is reported beside the pack, never inside it. The first end-to-end run caught this: `built` was part of the pack's identity and split one selection into two `packId`s. That was fixed before this report.

## Offline study: 451 known-answer queries, no Agent

The study ran `pnpm bench:retrieval` at anchor `0d5ad65` against 1,098 sections, using the selection described above. The output is [`cod-207/retrieval-study-8000.txt`](cod-207/retrieval-study-8000.txt) and the misses are in [`cod-207/retrieval-0d5ad65-8000.json`](cod-207/retrieval-0d5ad65-8000.json).

| strategy | R@1 | R@3 | R@10 | MRR | pack recall | p50 / p95 ms |
| --- | --- | --- | --- | --- | --- | --- |
| lexical | 0.718 | 0.863 | 0.922 | 0.798 | 0.929 | 2.5 / 5.8 |
| expanded | 0.734 | 0.876 | 0.929 | 0.812 | **0.967** | 5.1 / 11.8 |
| **hybrid** | **0.758** | **0.878** | **0.942** | **0.829** | 0.947 | 7.0 / 13.5 |
| reranked | 0.734 | 0.874 | 0.938 | 0.811 | 0.945 | 14.4 / 20.9 |

The same results broken down by query type, showing MRR and pack recall for each:

| strategy | purpose (150) | capability (150) | symbol (150) |
| --- | --- | --- | --- |
| lexical | 0.948 · 1.000 | 0.690 · 0.947 | 0.754 · 0.840 |
| expanded | 0.949 · 1.000 | 0.695 · 0.933 | 0.790 · **0.967** |
| hybrid | **0.970** · 1.000 | **0.720** · 0.953 | **0.795** · 0.887 |
| reranked | 0.959 · 1.000 | 0.687 · 0.967 | 0.784 · 0.867 |

Every strategy ranks the manifest question's gold Page first.

**Where semantic retrieval wins.** `hybrid` fixed 10 lexical misses and broke 1.

Most of the fixes are code-shaped:

- symbol queries for compound identifiers such as `CategorizationResult`, `DriftSweepResult` and `StartBatchOptions`, whose Pages discuss "categorization result" or "drift sweep" in prose. The trigrams bridge the casing, and lexical folding cannot;
- capability prose that paraphrases the Page.

**Where it fails on code.** The one regression is `DELETE`: a generic word that the vector space spreads across every Page that mentions deleting.

**Where expansion wins.** For symbol queries, `expanded` raises the chance that the gold Page enters the pack from 0.84 to 0.97. Its identifier seeding finds Pages that *cite* the symbol but never name it in prose, which no text-based strategy can see.

It also breaks 3 queries (1 purpose, 2 capability), where a neighbor outranks the answer.

**Where reranking adds nothing.** `reranked` matches `hybrid` on pack recall and trails it on ranking, at twice the latency.

**Caveat on the query set.** These types are proxies derived from the wiki itself. A Page's purpose was written by the same author as its body, so `purpose` is easier than a stranger's question. The ordering between strategies is what carries over; the absolute values are optimistic.

## End to end: `qa-agent-capacity-pool`, 8k pack, 10 trials per strategy

All four arms ran concurrently at `314ab81`. Each arm selected one byte-identical pack in every trial; `hybrid` did so after the identity fix above, checked by comparing items. The artifacts are under [`cod-207/`](cod-207/).

| | lexical | expanded | hybrid | reranked |
| --- | --- | --- | --- | --- |
| success | 5/10 | 3/10 | **7/10** | 4/10 |
| strict citation precision | 6/10 | 6/10 | **7/10** | 4/10 |
| trials with an unverified quote | 2 | 5 | **1** | 2 |
| precision (mean) | 0.80 | 0.80 | 0.85 | 0.70 |
| page recall | 1 in every trial | 1 | 1 | 1 |
| rounds (mean) | 3.1 | 3.1 | **2.6** | 2.8 |
| tool calls (mean) | 2.7 | 3.1 | 2.6 | 2.8 |
| input tokens (p50 / mean) | 39.8k / 42.4k | 36.5k / 42.9k | **26.7k / 36.1k** | 26.6k / 38.5k |
| latency (p50 / mean) | 18.0 s / 17.8 s | 14.7 s / 19.1 s | 13.2 s / 16.8 s | 13.8 s / 15.4 s |
| gold Page share of the pack | 0.26 | 0.15 | 0.15 | 0.15 |
| failures (runtime or provider) | none | none | none | none |

**Replication.** `lexical` at 8k scored 5/10 here and 5/10 in COD-204. The selection was identical; only the pack version changed.

**Noise floor.** COD-204's A/A control split 0/10 against 5/10. Against that floor, hybrid vs lexical at 7/10 vs 5/10 is a direction, not a result.

**Agreement.** The direction matches the offline study. `hybrid` ranked first in both, and it also used the fewest rounds and the least input.

**Why `expanded` hurts here.** It was the worst arm on this natural-language question: 3/10, with 5 trials containing an unverified quote. Its neighbors (`direct-authoring-write-path`, `outline-pipeline-plan-phase`, `scout-result-caching`) took the space that lexical gave to more sections of the gold Page. The model then quoted from a neighbor and got the wording wrong. Expansion helps when the question names code, and dilutes the pack when it does not.

## Recommendation

| question | answer |
| --- | --- |
| default strategy | `hybrid` |
| fallback | `lexical`. This is automatic on embedder failure or empty similarity, and recorded in the pack. |
| task boundary | A question naming a code symbol (backticks, camelCase, snake_case) should add `expanded`'s identifier seeding, which raised symbol pack recall to 0.97. Folding that seeding into `hybrid` is the next experiment, not a change made here. |
| `reranked` | Not worth its latency on this corpus. |
| a neural embedder | Not justified yet. The subword space already bridges the casing and morphology this wiki needs. A model would add a pinned weight file, storage and invalidation on every digest change. The `Embedder` interface accepts one when a corpus shows synonym failures the trigrams cannot bridge. |

These results are not enough to change Ask's default (COD-204 kept the pack opt-in), so `--evidence` stays opt-in. With `--evidence`, `--retrieval hybrid` is the configuration to carry forward, including into COD-208.
