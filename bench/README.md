# Agent benchmark (COD-205)

Measures a frozen Agent configuration against hand-annotated gold evidence, so
that a later experiment's improvement is attributable to CodeWiki's engineering
rather than to drift in the environment.

```bash
pnpm bench --set smoke                    # harness check, local output only
pnpm bench --set blessed                  # the baseline run, committed results
pnpm bench --set blessed --agent claude    # a reference config
```

Defaults reproduce the frozen baseline treatment: `deepseek` /
`deepseek-v4-flash` / effort `high` / 5 trials.

## Baseline vs reference config

There is exactly **one baseline** — the frozen DeepSeek configuration. It is the
denominator of every "improved X to Y" claim, because CodeWiki's engineering
acts on its own native runtime and nothing else.

Claude Code and Codex are **reference configs**: measured on the same cases with
the same scorers, reported alongside, never used as a denominator. Their
orchestration is external to CodeWiki (ADR-0006), so there is nothing in them to
improve. A future `gpt-api` arrives as another reference config, not a second
baseline.

Useful second-order number: *gap closure*. If the baseline scores 0.40, Claude
Code scores 0.90, and the baseline later reaches 0.70, the work closed 60% of
the gap — a stronger claim than "0.40 → 0.70", and the one the project set out
to answer.

## The anchor

`anchor` in `manifest.yaml` is a commit. The runner checks it out into a
throwaway `git worktree`, which pins `src/` **and** `.codewiki/` together and
consistently: the wiki at that sha is the wiki those sources actually had.

Do not maintain a separate wiki fixture. The skew between a hand-kept fixture
and the sources it describes is exactly what the worktree removes.

`anchor` is distinct from `codewikiSha`, which is the CodeWiki *doing* the
measuring. An experiment like COD-211 moves `codewikiSha` and leaves the anchor
alone — that is what makes it controlled.

### Re-anchoring

Moving the anchor means re-verifying every gold annotation, and it **severs the
result history**: runs either side of the move are not comparable and must not
be drawn on one trend line. The fingerprint enforces this — `manifestDigest`
changes, and `compareFingerprints` returns `comparable: false`.

A `qa` case's annotation (`kind`, `difficulty`, the adjudicator's `reason`) is
outside the digest: labelling a question does not change it. A study manifest
under `bench/experiments/` may `include:` another manifest at the same anchor
and scorer, rather than copy its cases; the digest covers the resolved cases.
The analysis scripts read runs from `bench/results`, `bench/local` and a
study's archived runs in `bench/experiments/<study>/`.

## Case sets

- `smoke` — one case per workflow. Measures *variance*, not coverage. Output
  goes to the gitignored `bench/local/`. **This is not a baseline**, and the
  report says so.
- `blessed` — the full case set. Output goes to `bench/results/`, committed.

The split also keeps "I am debugging the harness" separate from "I am
measuring", which is a common way for eval work to lose track of itself.

## Gold annotation

Gold is authored by hand and lives at HEAD, never inside the anchored worktree.

The agreed method is the **union of Claude Code and Codex runs, human-pruned,
with DeepSeek deliberately excluded** — the Agent under test does not get to set
its own exam. Two reasons:

- A single-agent seed **under-specifies recall**. Reviewing its output, you
  delete what is wrong because it is on screen; you cannot see what is missing.
  Under-specified gold inflates recall permanently, for every agent, forever.
- Seeding from the agent under test gives it home-field advantage on its own
  blind spots.

Gold Pages are annotated by immutable frontmatter **id**, not slug — Pages get
renamed. The runner verifies every gold id still resolves at the anchor before
spending a token, and stops with the case and id named. A gold Page that
silently scores zero reads as "the Agent got worse", which is the most expensive
failure mode a benchmark has.

**Diff gold must be annotated by hand.** Deriving it from CodeWiki's own
Reference matching would be circular: that matcher is the system under test.
`bench:seed` refuses `diff` cases for this reason.

### The procedure

```bash
pnpm bench:seed --case flow-agent-capacity-pool \
  --agent claude --model opus --effort max --runs 3
pnpm bench:seed --case flow-agent-capacity-pool \
  --agent codex --model gpt-5.6 --effort max --runs 3
```

Each invocation drives the case through the **same driver the benchmark uses** —
seeding down a different path would produce gold describing something other than
what is scored — and merges what the Agent cited into
`bench/seeds/<caseId>/<agent>__<model>__<effort>.json` — one file per seeder
configuration, so the two commands above can run concurrently and still build
one union. `--agent deepseek` is refused: the Agent under test does not set its own
exam.

The seed files are committed. They are the gold's provenance: months later, "why is
this symbol `required`?" is answerable only if what the seeding Agents actually
produced is still on record.

The command then prints a triage block, ordered by how many runs cited each
candidate:

```
  - { path: src/lib/agents/capacity.ts, symbol: poolFor }   # claude 3/3, codex 3/3
  - { path: src/lib/agents/agent.ts, symbol: Agent }        # codex 1/3
```

Your job is the part no tool can do — decide each candidate's tier and paste it
into `manifest.yaml`. **[ANNOTATING.md](ANNOTATING.md) is the step-by-step
instruction for that**, including the omission pass and a worked example on this
repository's own capacity-pool case. In short:

- **`required`** — a reader who did not get this was misled. Strictly scored.
- **`acceptable`** — defensible to cite, defensible to omit. Neither earns credit
  nor counts against precision.
- **drop** — wrong or irrelevant.

A high count is weak evidence for `required` and a count of 1 is weak evidence
for `acceptable`, but neither is the decision. **The candidate list cannot
contain what every seeding Agent missed**, and those omissions are the ones that
permanently inflate recall. So finish by reading the code and asking what is
absent — that step is the entire reason this is not automated.

## Running one case

`pnpm bench --case <id>` runs only the named cases, from any set, and may be
repeated. The run writes under `bench/local/` whatever `--set` says, and its
fingerprint carries `caseIds`, so it never lines up with a full run.

## Treatments

An experiment changes one treatment variable, and the fingerprint records it.
A run without the flag carries no field, so its fingerprint matches the
baseline's.

- `--tools symbols` (COD-211) declares `find_symbol`, `read_symbol` and
  `find_references` next to the baseline repository tools. It reaches only
  workflows that use repository tools: Ask injects its own wiki toolset
  (ADR-0052), so a `qa` case under `--tools symbols` runs exactly as the
  baseline and works as an A/A control.
- `--evidence TOKENS` (COD-204) pre-selects an EvidencePack of at most `TOKENS`
  into each `qa` prompt (`src/lib/evidence/`). The Ask tools stay available. The
  treatment records the pack's configuration: version, retriever, weights,
  limits and overflow policy. Each trace records the pack the trial selected,
  as an `evidence-pack` event that has ids, scores, forms, digests and reasons
  but no evidence text. `flow` and `diff` are unaffected. COD-214 found no
  quality gain from the 8k pack, so it stays opt-in for Ask (ADR-0067).
  `pnpm bench:analyze-ask-default` prints that
  study's pre-registered gates and, from local traces, a cold-cache cost per
  question. Repeated trials of one prompt, and concurrent arms that share one,
  read most of a pack from the provider's cache, so the measured cost
  understates what a question costs the first time it is asked. See
  `bench/experiments/cod-214-ask-pack-default.md`.
- `--retrieval lexical|expanded|hybrid|reranked` (COD-207, with `--evidence`)
  picks the strategy that proposes the pack's candidates. The default is
  `hybrid`. `pnpm bench:retrieval [--budget N]` is the offline half of the
  study. It derives known-answer queries from the anchored wiki and reports
  Recall@K, MRR, pack recall, evidence precision and latency per strategy and
  query type, with no Agent call. See `bench/experiments/cod-207-retrieval.md`.
- `--impact default|file|symbol|symbol-revalidate|expanded|expanded-closure|expanded-closure-2|closure-review|closure-2-review`
  (COD-210, the presets in `src/lib/bench/impact-eval.ts`) makes each `diff` case refresh the Pages an impact plan selects
  (ADR-0068), not those the drift check calls stale. It also flags the Pages
  the plan lists for review, as a `needs-full-repair` refusal is flagged. The
  treatment records the resolved policy. Each trace records the plan as an
  `impact-plan` event, which names Pages by id and carries each Page's reason,
  confidence and evidence-chain digest.
- `--routing` (COD-208) routes each `qa` trial under the Ask routing policy
  (ADR-0069): a locate question goes to `deepseek-v4-flash` with thinking off
  and an 8k EvidencePack, and falls back once to the run's Agent. It needs the
  frozen Agent (the default; `--effort high` or unset), and refuses any other,
  on which nothing would route. The routed Agent is built with the run's own
  options, `--tools` included. The treatment records the policy and the routed
  Agent's runtime overrides. Each trace records an `ask-routing` event with the
  decision, its features, the pack id (null when no pack was built) and every
  attempt, but no question text. Both attempts' usage counts toward the trial.
  `pnpm bench:analyze-routing` compares arms
  by question kind (each case's `kind` in the study manifest) and, with `--compare`, a routed run against always-fallback,
  checking the declared quality floor. See `bench/experiments/cod-208-routing.md`.

### External-dependency detection

`pnpm bench:dependencies` scores `bench/dependency-cases.yaml` with no Agent
call: each case is a public repository at a pinned commit, with a person's list
of the services, cloud products, databases and queues it depends on. The
script detects from manifests and imports and reports precision and recall,
pooled and by kind. It refuses to score until the cases file registers its pass
criteria. `--repo PATH` detects in one checkout without gold or a score. See
`bench/experiments/dependency-detector.md`.

### Impact replay (COD-210)

`pnpm bench:impact` replays `bench/impact-cases.yaml` with no Agent call. For
each case it checks out `after`, puts the wiki from `before` over it, plans
under every policy, and scores the plans against gold:

- refresh recall, and the false negatives behind it;
- surfaced recall, which also counts the review list;
- precision and false positives, plus unlabeled Pages;
- Pages selected for refresh, revalidated and listed for review;
- estimated Agent calls (selected Pages a Refresh would not turn away);
- estimated tokens and time, which scale with the estimated Agent calls at
  the mean cost per Page of one measured diff case.

`--repeat N` plans each case N times and fails if the plan's identity moves.
`--case ID` runs one case. Gold provenance is in the YAML header and in
`bench/experiments/cod-210/gold.json`. The same cases, as Agent-run diff cases,
are in `bench/experiments/cod-210/impact-manifest.yaml`. See
`bench/experiments/cod-210-impact.md`.

## Results

| artifact | location | committed | free text |
| --- | --- | --- | --- |
| aggregate JSON + Markdown report | `bench/results/<runId>/` | blessed only | no |
| per-trial JSONL | `bench/results/<runId>/` | blessed only | no |
| per-trial traces | `bench/traces/<runId>/` | never | no (repository paths) |
| full transcripts (`--transcripts`, seeding) | `bench/transcripts/<runId>/` | never | yes, redacted |

The privacy boundary is the *file*, not a per-field redaction pass — a field
added later inherits the wrong default under redaction, and the right one under
location. CodeWiki can be pointed at any repository through `CODEWIKI_TARGET`, so
a record that is only safe because "we measure ourselves" is not safe.

### Traces (COD-209)

Every trial writes one JSONL trace (`src/lib/bench/trace.ts`, schema version 1):
the case and treatment, then per Agent invocation its provider rounds (latency,
finish, usage), transient retries (cause only), and tool calls (tool, bounded
outcome, result size, latency, and for `read_file` and `read_symbol` the file
and line window the tool resolved), then validation attempts and the trial's
result. A prompt appears only as a digest and a length. No prompt, tool
argument, search query, tool result, source text, reasoning, or provider prose
is ever recorded.

The trace is also where read-path `Recall@3`/`Recall@5`/reciprocal rank come
from, scored against the unique files of a `flow` case's required gold. They
are `unavailable`, never zero, for `qa` (Ask reads Pages), for any CLI
invocation (its reads happen where no tool event sees them), and for a trace
capped at 2,000 events.

```bash
pnpm bench:trace                 # traced runs, newest first
pnpm bench:trace <runId>         # one block per trial
pnpm bench:trace <runA> <runB>   # two runs, case by case
```

The reader tolerates a crashed run's partial file and skips event kinds a newer
CodeWiki added; a different schema version is refused rather than misread.

Transcripts are opt-in for `pnpm bench` (`--transcripts`) and always on for
`pnpm bench:seed`. Both redact every configured API credential (environment and
Model Setup) plus `sk-…` and bearer-token shapes. Traces and transcripts each
keep the newest 20 runs.

## Known gaps

- **One blessed diff case.** The impact replay and its manifest (COD-210)
  add 21 and 16 more, outside the blessed set. The `diff` driver (COD-212) checks out `shaAfter`,
  restores `.codewiki/` from `shaBefore`, and commits that on the temporary
  worktree, so the old wiki sits over the new code in a clean tree. It points
  a private tracking ref (`refs/remotes/codewiki-bench-<hex>/<trunk>`, deleted
  on release) at that commit and names it in `CODEWIKI_TRUNK_REMOTE`, because
  refresh stamps only from the trunk's first-parent line (ADR-0040) and a gold
  `shaAfter` is usually a branch commit. It then refreshes the Pages the drift
  check calls stale or broken. The one annotated case covers neither a deleted
  symbol nor a Page the matcher misses; see its note in `manifest.yaml`.
- **Read-path retrieval needs the API transport.** A CLI Agent's reads are
  internal to its process, so reference configs report `toolRetrieval:
  unavailable`. COD-207 and COD-211 move the read path; compare their runs
  against the DeepSeek baseline with `pnpm bench:trace`.
- **`qa` is wiki-scoped.** Ask reads Pages and never source (ADR-0052), so its
  gold is Pages. COD-205's wording asks for "supporting files and symbols";
  `flow` and `diff` are where repository evidence is actually measured. A
  source-grounded QA case type can be added later without disturbing this one.
- **Reference resolvability is not independently checked.** `flow` infers it
  from validation, because generation refuses to publish an unresolvable
  Reference. Re-resolving against the anchored sources would be the honest
  check.
