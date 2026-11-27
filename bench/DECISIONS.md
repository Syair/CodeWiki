# Benchmark decisions

One entry per study: what it asked, what it found, and what was decided. Newest first.

The full reports, manifests, annotations and run records were removed to keep `bench/` small. Every one of them is in git at commit `f13988f`. Each entry names its paths there; `git show f13988f:<path>` reads one.

## COD-265: an Agent reader with the Feature map against the wiki alone (2026-11-27)

**Decision: the first-version baseline. It sets no target and changes no default.**

- **Question.** Does an Agent answer questions about how CodeWiki behaves for its users better, faster or with better evidence when the Feature map and its State charts sit beside the wiki?
- **Method.** 5 questions with gold facts and gold source files, written before the first trial (`bench/reader-cases.yaml`). Two of the questions have a State chart; three have none. Each ran 3 trials in each of two conditions, on the same anchor (`7b2dcc71`) and with the same reader (DeepSeek `deepseek-v4-flash`, effort high, exact usage):
  - `wiki`: the Feature map file removed and the 3 State charts cut out of their Pages;
  - `map`: the worktree as `main` holds it.

  A Claude `sonnet` judge, which reads no file, marked each fact stated or not.
- **Result.** There were no failed trials.

  | measure | wiki | map |
  | --- | --- | --- |
  | accuracy | 0.93 (0.67–1.00) | 0.94 (0.67–1.00) |
  | evidence recall | 0.82 (0.50–1.00) | 0.91 (0.67–1.00) |
  | mean time | 58 s | 54 s |
  | input tokens per trial (about 88% cached) | 923k | 934k |
  | output tokens per trial | 8.5k | 7.8k |

  - **The map was read and cited.** 13 of the 15 `map` trials read `feature-map.json`, and each answer cited 0.7 State charts on average.
  - **The source did most of the work in both conditions.** It accounted for about 11 files read and 15–18 citations per answer.
  - **Recall rose where a chart's evidence names the files.** "refresh-stale-page" went from 0.67 to 1.00. Accuracy did not move: the code holds the same facts the chart does.
- **Update cost.** This is the report's last section, read from real runs.
  - **Bringing COD-264's 9 Stale Features to Fresh:**
    - 17 Feature update calls, about 46k input tokens (estimated);
    - 0 calls for 5 References added by repair;
    - 2 Discovery calls, about 66k tokens.
  - **The 27 Pages that cite the same files:**
    - 25 are not Fresh, and 18 of those are Broken;
    - refreshing the 3 a Refresh takes would cost about 142k input tokens at COD-210's measured 47.4k per Page.
- **What it does not show.**
  - **An Agent reader is not a person.** COD-266 is the person comparison, and it has not been done.
  - **The sample is small.** It is 5 questions and 3 trials each, so a difference of 0.01 in accuracy is noise.
  - **There is one reader model.**
  - **The gold is not independent.** It was written by the Agent that built the features, and not seeded by other Agents as `bench/ANNOTATING.md` does for `qa` cases.
  - **The update-cost rows are not comparable.** They used different Agents and different token counts.
- **Record.** `bench/results/reader-20261127T1409-a102/` holds `report.md`, `summary.json` and `trials.jsonl`. The answers stay in `bench/transcripts/`, which is not committed.

## COD-215: Ask routing on held-out questions, priced cold (2026-11-14)

**Decision: Ask routing deleted and its decision withdrawn.**

- **Question.** Does routing locate questions to `deepseek-v4-flash` with thinking off and an 8k EvidencePack still earn its place, once it is measured on questions its thresholds were not tuned on, with cost priced as a first ask?
- **Method.** Pre-registered. 43 held-out questions the policy routes, 5 trials each, routed against always-fallback.
- **Result.**
  - **Success.** 38.1% against 47.0%, below the 42.0% floor. The difference is −8.8 points, 95% CI [−20.9, +3.7].
  - **Cost.** The same priced cold (1.00×). The measured 0.57× came from the provider's cache.
  - **Speed and quotes.** Faster (p50 4.3 s against 9.4 s), with fewer unverified quotes (2.3% against 16.3%).
  - **Why it failed.** Routed answers nearly always cited the right Page, but they also cited Pages outside the gold.
- **Record.** `bench/experiments/cod-215-routing-held-out.md` and `bench/experiments/cod-215/`. Runs `bench-20261114-1227-ce38` (fallback) and `bench-20261114-1227-41f5` (routing).

## Dependency naming with an Agent (2026-11-12)

**Decision: fail. The detector, the naming Agent and their bench were deleted.**

- **Question.** Can an Agent naming packages and hosts list a repository's external dependencies at precision ≥ 0.9 and recall ≥ 0.7?
- **Result.** On three unseen repositories with 61 gold dependencies, precision was 0.83 to 0.87 and recall 0.54 to 0.59 over three runs.
- **Why recall stalled.** Twelve of the misses have no URL in the source at all, because the user or the operator supplies it.
- **Record.** `bench/experiments/dependency-naming/` (`report.md`, `preregistration.md`).

## External-dependency detection from manifests and imports (2026-11)

**Decision: fail. Superseded by the naming trial above, and deleted with it.**

- **Question.** Can deterministic code tell external dependencies from ordinary libraries?
- **Result.** Over three repositories and 46 gold dependencies, precision was 0.90 and recall 0.41. Even a complete package table would have reached only 0.65 recall.
- **Record.** `bench/experiments/dependency-detector.md`.

## COD-214: the hybrid 8k EvidencePack as Ask's default (2026-10-07)

**Decision: the pack stays opt-in (`--evidence`). It is not Ask's default.**

- **Question.** Should the frozen configuration read an 8k EvidencePack by default?
- **Result.**
  - **No quality gain.** On 45 questions it scored 1.8 points below no pack, 95% CI [−8.9, +4.9]. COD-208's 80% against 64% did not replicate.
  - **Dearer.** Priced cold it costs 1.49× as much; the measured 0.94× came from the provider's cache.
- **Also shipped.** A fix for JSON answers that quote a fenced code block.
- **Lesson.** A benchmark that claims cost must price trials cold.
- **Record.** `bench/experiments/cod-214-ask-pack-default.md` and `bench/experiments/cod-214/`. Runs `bench-20261007-1852-*`.

## COD-211: symbol-aware repository tools (2026-10-07)

**Decision: kept behind `--tools symbols`, never the default. Later deleted (2026-11-14).**

- **Result.** No case improved on its success criterion. In `flow`, recall rose and precision fell, which at 5 trials cannot be told from noise.
- **Record.** `bench/experiments/cod-211-symbol-tools.md`. Runs `bench-20261007-1040-fbb2` and `bench-20261007-1041-df25`.

## COD-210: semantic impact expansion for diff refresh (2026-10-07)

**Decision: diff refresh plans with `expanded`, depth 1, `closure` propagation, and dependents listed for review.**

- **Result.** It selects the same 36 Pages as `symbol` over 21 commits. In a real-Agent run it surfaced every affected Page in 32 of 32 trials, against 30 of 32 for the drift check, at about the same cost.
- **Not adopted.** Noise revalidation would save the most Agent calls, but it stays off: only a person attests.
- **Record.** `bench/experiments/cod-210-impact.md` and `bench/experiments/cod-210/`. The cases live on in `bench/impact-cases.yaml`.

## COD-208: routing one Ask task class to a cheaper configuration (2026-10-07)

**Decision at the time: route locate questions. Reversed by COD-215.**

- **Result.** Routing held the floor on 15 questions: 79% against 71%, and −46% cost on routed turns.
- **Why it did not hold up.** The routed questions were the 4 the thresholds were calibrated on, and the cost was measured cache-warm.
- **Record.** `bench/experiments/cod-208-routing.md` and `bench/experiments/cod-208/`. Runs `bench-20261007-1039-*` to `1051-*`.

## COD-207: retrieval and reranking strategies (2026-10)

**Decision: `hybrid` is the EvidencePack's default retrieval strategy, with `lexical` as its automatic fallback. Do not use `reranked`.**

- **Offline.** `hybrid` was best: MRR 0.829 against 0.798 for `lexical`, over 451 known-answer queries.
- **End to end.** It led 7/10 against 5/10, with every gap inside the noise floor.
- **Cost.** About 5 ms per query, plus a 156 ms index build per wiki revision.
- **Record.** `bench/experiments/cod-207-retrieval.md` and `bench/experiments/cod-207/`.

## COD-204: EvidencePacks for code questions (2026-10)

**Decision: the EvidencePack works as a contract, but no budget is shown to improve Ask. It stays opt-in.**

- **Result.** The first run's 8k lead did not survive a re-run. The 2k pack's lead in the re-run is a direction, not a finding.
- **Record.** `bench/experiments/cod-204-evidence-pack.md` and `bench/experiments/cod-204/`.

## COD-205: the baseline (2026-09)

The frozen configuration is `deepseek` · `deepseek-v4-flash` · effort `high` · API transport.

- **The 5-trial baseline at `0d5ad65`.** `qa-agent-capacity-pool` succeeded in 2 of 5 trials and `flow-agent-capacity-pool` in 1 of 5.
- **The 1-trial runs at `bc93cb6`.** They added the two `diff` cases.
- **Record.** Runs `bench-20260906-0537-89e2`, `bench-20260907-2301-b5ab` and `bench-20260907-2308-f628`, under `bench/results/`.
