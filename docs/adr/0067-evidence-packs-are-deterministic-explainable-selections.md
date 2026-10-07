# ADR-0067: EvidencePacks are deterministic, explainable selections

Status: Accepted (2026-10-07)

> **Builds on** [ADR-0066](0066-a-provider-neutral-native-agent-runtime.md): an EvidencePack changes what goes into a prompt, not the runtime that sends it. **Leaves** [ADR-0052](0052-ask-is-a-grounded-synthesis-surface.md) **unchanged**: Ask still answers from Pages through its read-only toolset.

Several of CodeWiki's workflows assemble context for a model in their own way: the planning slices, the generation evidence and the refresh evidence. Each one has its own character caps, and none of them records what it left out or why. COD-204 asks whether choosing evidence *before* the model runs helps, and by how much at which budget. That question can only be answered if the choice can be seen, repeated and compared.

## Decision

**An EvidencePack is a pure function of (task, revision, candidates, configuration), and it records everything that function decided.**

- `selectEvidencePack` (`src/lib/evidence/pack.ts`) does no I/O. Each candidate carries named signals in [0, 1]:
  - `query`, `page` and `title` relevance;
  - `symbol` identity;
  - Reference `proximity`;
  - `test`;
  - `change`.

  The score is their weighted sum. The weights are part of the configuration, and the configuration is part of the pack.
- **Order** is score descending, then kind specificity (symbol window, file window, Page section, Page), then id in code-unit order. This is a total order, so the result never depends on the input order or the locale. Scores are rounded to six decimals, so floating-point summation noise cannot reorder a pack.
- **Budget**: the pack is filled greedily in that order, and selected text never estimates above `budgetTokens`. Tokens are estimated at a fixed 4 characters per token, the same rate Planning uses, because provider tokenizers differ between Agents.

  A candidate that does not fit whole goes through the explicit overflow policy:
  - `truncate`: a verbatim prefix, cut at a line or word;
  - `summary`: the candidate's own stand-in;
  - `drop`.

  A partial item below `minPartialTokens` is not worth including. A smaller candidate further down may still take the space a larger one could not use.
- **Exclusions** are recorded with one reason each: `duplicate`, `empty`, `below-min-score`, `max-items` or `over-budget`.
- **Identity**: `packId` is a sha256 over the whole pack. Each item carries a digest of its included text. The revision is the source commit plus a content digest of the wiki, never file mtimes, so the same wiki checked out twice gives the same pack.
- **Privacy**: `evidencePackSummary` is what a benchmark trace records. It keeps ids, scores, forms, digests and reasons. It drops the evidence text, Page titles and headings, and it reduces the query to a digest.
- **Retrieval is a seam.** A retriever turns a task into candidates and states its own strategy, how many units it scanned, and its cap. The first retriever, `wiki-lexical` (`wiki-candidates.ts`), scores Page sections by IDF-weighted term coverage. COD-207's strategies replace the retriever and leave selection alone.
- **Ask** takes it as an option (`runAskTurn({ evidence })`), off by default. The rendered section lists verbatim Page prose under each slug, which the existing quote verification already accepts. The tools stay available. With the option off, the prompt is the baseline's, byte for byte.

## Considered and rejected

- **Replacing Ask's tools with the pack.** That would make the experiment measure two variables at once, and it would take away the escape hatch when the pack misses.
- **A provider tokenizer.** It makes the budget depend on the Agent, and the benchmark compares Agents.
- **Source windows for Ask.** ADR-0052 keeps Ask wiki-only. File and symbol windows are kinds in the contract, for the workflows that read source.

## Amendment 2026-10-07: retrieval strategies (COD-207)

The retrieval seam now carries four strategies: `lexical`, `expanded`, `hybrid` and `reranked` (`src/lib/evidence/retrieval.ts`). They share one versioned interface.

- **Pack v2.** It adds the `semantic` and `rerank` signals, with recorded weights. The retrieval record now also carries the strategy's version, any derived index (model, model version, content digest) and any fallback.
- **Cache warmth stays out of the pack.** Whether an index was built or reused is reported beside the pack, never in it.
- **Default.** `hybrid` is the default (`DEFAULT_RETRIEVAL_STRATEGY`), and it falls back to `lexical` automatically. Its embedder, `hashed-subword@1`, is dependency-free code. Its index is in memory, keyed by the wiki's content digest and the embedder version, so it cannot be stale.
- **Evidence.** `bench/experiments/cod-207-retrieval.md` holds the study behind the default, and `pnpm bench:retrieval` reproduces its offline half.

## Consequences

- `pnpm bench --evidence TOKENS` is a recorded treatment, and the trace carries one `evidence-pack` event per trial.
- The existing per-workflow evidence assemblers keep working. Moving one of them onto the pack is a later decision, made one at a time and backed by a benchmark.
