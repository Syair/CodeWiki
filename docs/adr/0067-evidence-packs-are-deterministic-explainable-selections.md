# ADR-0067: EvidencePacks are deterministic, explainable selections

Status: Accepted (2026-10-07)

> **Amended (2026-10-07, COD-214):** the pack stays opt-in for Ask. A pre-registered re-test found no quality gain, and the pack costs more for a question asked once. See the last amendment below.

> **Builds on** [ADR-0066](0066-a-provider-neutral-native-agent-runtime.md): an EvidencePack changes what goes into a prompt, not the runtime that sends it. **Amends** [ADR-0052](0052-ask-is-a-grounded-synthesis-surface.md)**'s quote check** so that it accepts what the pack shows (see Ask below). Ask still answers from Pages through its read-only toolset.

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

  A partial item below `minPartialTokens` is not worth including. The floor applies to the truncated or summarized item as included, not to the budget left. A smaller candidate further down may still take the space a larger one could not use. A summary has to clear the same floor. A `wiki-lexical` summary is the Page title, the section heading and the Page's purpose, and many of them estimate under the default of 64 tokens, so they are dropped. A caller that chooses `summary` may want a lower floor.
- **Exclusions** are recorded with one reason each: `duplicate`, `empty`, `below-min-score`, `max-items` or `over-budget`.
- **Identity**: `packId` is a sha256 over the whole pack. Each item carries a digest of its included text. The revision is the source commit's full sha plus a content digest of the wiki, so the same wiki checked out twice gives the same pack. It is never an abbreviated sha, whose length depends on the clone, and never file mtimes.
- **Privacy**: `evidencePackSummary` is what a benchmark trace records. It keeps ids, scores, forms, digests and reasons. It drops the evidence text, Page titles and headings, and it reduces the query to a digest.
- **Retrieval is a seam.** A retriever turns a task into candidates and states its own strategy, how many units it scanned, and its cap. The first retriever, `wiki-lexical` (`wiki-candidates.ts`), scores Page sections by IDF-weighted term coverage. COD-207's strategies replace the retriever and leave selection alone.
- **Ask** takes it as an option (`runAskTurn({ evidence })`), off by default. With the option off, the prompt is the baseline's, byte for byte.
  - The rendered section lists each Page section's prose under its slug, with the markup stripped as `search_wiki` serves it. A section's paragraphs stay together in one passage.
  - Ask's quote check reads a section's paragraphs as one passage too, so a quote copied from the pack verifies even across a paragraph break. It never verifies across sections.
  - The stripped prose leaves out fenced code, charts and component markup without marking where they were. A quote can therefore verify across one of them inside a section, exactly as the pack shows that section. That makes ADR-0052's "verbatim" looser for quotes from the stripped prose, and its amendment records this.
  - The tools stay available. In the degraded form, which has no tool channel, the section instead tells the model to answer from the pack and the retrieved passages.

## Considered and rejected

- **Replacing Ask's tools with the pack.** That would make the experiment measure two variables at once, and it would take away the escape hatch when the pack misses.
- **A provider tokenizer.** It makes the budget depend on the Agent, and the benchmark compares Agents.
- **Source windows for Ask.** ADR-0052 keeps Ask wiki-only. File and symbol windows are kinds in the contract, for the workflows that read source.

## Amendment 2026-10-07: retrieval strategies (COD-207)

The retrieval seam now carries four strategies: `lexical`, `expanded`, `hybrid` and `reranked` (`src/lib/evidence/retrieval.ts`). They share one versioned interface.

- **Pack v2.** It adds the `semantic` and `rerank` signals, with recorded weights. The retrieval record now also carries the strategy's version, any derived index (model, model version, content digest) and any fallback.
- **Pack v3.** COD-204's review fixes had also called their change v2: the partial-item bound and the full revision sha. The two lines were built in parallel, so the version that has both is 3. The COD-207 study ran COD-207's v2, and the COD-204 re-run ran COD-204's.
- **Cache warmth stays out of the pack.** Whether an index was built or reused is reported beside the pack, never in it.
- **Default.** `hybrid` is the default (`DEFAULT_RETRIEVAL_STRATEGY`), and it falls back to `lexical` automatically. Its embedder, `hashed-subword@1`, is dependency-free code. Its index is in memory, keyed by the wiki's content digest and the embedder version, so it cannot be stale.
- **Evidence.** `bench/DECISIONS.md` (COD-207; full report in git at `f13988f`) holds the study behind the default, and `pnpm bench:retrieval` reproduces its offline half.

## Amendment 2026-10-07: the pack stays opt-in for Ask (COD-214)

COD-208's study found the frozen configuration with the hybrid 8k pack to be its best arm, at 80% against 64%, and cheaper per question. COD-214 re-tested it under a pre-registered rule, with 30 held-out questions beside COD-208's 15 at 5 trials each (`bench/DECISIONS.md` (COD-214; full report in git at `f13988f`)). The pack stays an option, `runAskTurn({ evidence })`. It does not become Ask's default.

- **No quality gain.** The pack scored −1.8 points against no pack (95% CI [−8.9, +4.9], question-clustered). On COD-208's own questions it scored −1.3. COD-208's lift was the best of four arms at 3 trials, a winner's curse.
- **It costs more for a question asked once.**
  - **The artifact.** The benchmark sends each question's prompt once per trial, and concurrent arms send the same pack. So almost every pack token after the first was a provider cache hit. Measured that way, the pack looked 6% cheaper and passed the pre-registered 1.10× cost bound.
  - **Priced as a first ask,** with first-round cache hits beyond the shared prompt prefix counted as misses, it costs 1.49× no pack, and 1.19× on each question's first trial.
  - **Where COD-208's figure came from.** Its "cheaper" was the same artifact.
- **This departs from the letter of the pre-registered rule.** Every gate passed as measured. But the cost gate's measurement did not bound what it was declared to bound. With no quality gain to weigh against the cost, the default is declined, and Ask stays as it was.
- **ADR-0069 still reads the pack for its routed attempt.** COD-214's re-check found its floor holds on held-out questions, but its lift and saving come from the 4 questions its thresholds were calibrated on. COD-215 re-measured it on 43 held-out questions priced cold: it failed the floor and saved nothing, so ADR-0069 is withdrawn and routing is deleted.
- **Benchmarks that claim cost need cold trials.** A cost figure from repeated trials of one prompt, or from concurrent arms that share a prompt, overstates cache hits. COD-214's `coldTrialCost` estimated what a question costs the first time it is asked (in git at `f13988f`).

## Consequences

- `pnpm bench --evidence TOKENS` is a recorded treatment, and the trace carries one `evidence-pack` event per trial.
- Making the quote check strict again needs an omission marker in the pack's text and a matching break in the check, changed together. The marker changes item text and token counts, so it is a new pack version. The COD-204 re-run measured the pack as it stands, and the looser check changed no verdict there: all 303 of its quotes get the same verdict under the old check. So nothing yet calls for the marker; it stays a later, versioned change.
- The existing per-workflow evidence assemblers keep working. Moving one of them onto the pack is a later decision, made one at a time and backed by a benchmark.
