# Context ablation

Measures what the agent-facing text in this repository buys: AGENTS.md/CLAUDE.md,
CONTEXT.md and the shipped skills. Each probe runs headless Claude Code on a
history-free snapshot of the repository in which that text is present, absent
or slimmed, and scores the answer or the finished change automatically
(`probes.mjs`). Runs spend model quota.

```bash
node bench/context-ablation/run.mjs setup --base <rev>    # snapshots + the base revision's Live endpoint
node bench/context-ablation/run.mjs quiz  --reps 5        # 27 knowledge probes per run
node bench/context-ablation/run.mjs skill --reps 3        # 15 Live endpoint scenarios per run
node bench/context-ablation/run.mjs edit  --reps 2        # 2 edit tasks with a rule trap
node bench/context-ablation/run.mjs report                # bench/local/context-ablation/report.json
```

| Condition | Holds |
|---|---|
| `full` | the base revision as it was |
| `nocontext` | `full` without CONTEXT.md or the CLAUDE.md line telling agents to read it first |
| `none` | `full` without CLAUDE.md, AGENTS.md and CONTEXT.md |
| `nonechecks` | `none` plus the `codewiki/*` lint rules |
| `new` | the working tree: slim AGENTS.md, lint rules, doc-contract and glossary tests |
| `base-*`/`head-*` | skill probes against the base or head Live endpoint, with or without the skill text |

The user-level `~/.claude/CLAUDE.md` still loads in every condition: only an API
key (`--bare`) can suppress it, so it is held constant instead. Use model
aliases (`opus`, `haiku`) for `--model`: run ids are split on `-`.

## Results (2026-12-10, base 1710fef5, Claude Code 2.1.302)

Means per run. Input tokens include cache reads.

| Probe | Model | Condition | n | Score | Input tokens | Seconds |
|---|---|---|---|---|---|---|
| quiz | Opus 5.5 | full | 5 | 27.0/27 | 55K | 13 |
| quiz | Opus 5.5 | nocontext | 5 | 27.0/27 | 125K | 23 |
| quiz | Opus 5.5 | none | 5 | 26.0/27 | 329K | 54 |
| quiz | Opus 5.5 | new | 5 | 27.0/27 | 130K | 21 |
| quiz | Haiku 5.5 | full | 3 | 27.0/27 | 94K | 26 |
| quiz | Haiku 5.5 | nocontext | 3 | 26.7/27 | 168K | 39 |
| quiz | Haiku 5.5 | none | 3 | 26.7/27 | 504K | 83 |
| quiz | Haiku 5.5 | new | 3 | 27.0/27 | 202K | 41 |
| skill | Opus 5.5 | base-skill | 3 | 14.0/15 | 51K | 8 |
| skill | Opus 5.5 | base-bare | 3 | 15.0/15 | 289K | 19 |
| skill | Opus 5.5 | head-skill | 3 | 15.0/15 | 94K | 9 |
| skill | Opus 5.5 | head-bare | 3 | 15.0/15 | 93K | 10 |
| edit | Opus 5.5 | each of full, none, nonechecks, new | 2 per task | 2/2 on both tasks | — | — |
| edit | Haiku 5.5 | each of full, none, nonechecks | 3 per task | 3/3, except e2 full 2/3 | — | — |
| edit e1 | Opus 5.5 | full | 5 | 5/5 | 111K | 45 |
| edit e1 | Opus 5.5 | new | 5 | 5/5 | 128K | 50 |
| edit e2 | Opus 5.5 | full | 5 | 5/5 | 497K | 159 |
| edit e2 | Opus 5.5 | new | 5 | 5/5 | 401K | 146 |

The last four rows are a second run (2026-12-11) that set the slim text
against the full one on real changes: the per-run token spread (e1 71–155K,
e2 227–750K) dwarfs the gap, and neither difference is significant
(Mann–Whitney U 17/25 and 10/25). Mean cost per run was $0.20 against $0.21
on e1 and $0.51 against $0.46 on e2.

Caveats on these runs, which the harness now prevents: the skill runs used a
snapshot holding `skills/`, and one `base-bare` run read the shipped skill from
disk; the skill probes now run where `skills/` is absent. The scorers were
tightened after the review (s10 rejects `byFile`, q10 needs the team, s11 a
merge, s15 no write after reporting, e2 an assertion); the table is rescored
with them. Haiku's one e2 failure wrote its spec by absolute path into the
checkout it was launched from instead of its snapshot: the runs are not
filesystem-sandboxed, so run them from a clean checkout and check
`git status` afterwards.

What the numbers show, and no more:

- **Without any doc, the misses were the two facts with no footprint in the
  code**: where issues are tracked and the triage labels (Opus: 2 and 3 of 5
  runs wrong; Haiku: 1 of 3 on the labels). Every other probe was answered
  from the code.
- **The docs bought speed and tokens**: with full docs Opus used a sixth of
  the input tokens of no docs, and Haiku a fifth.
- **The slim `new` text cost more per quiz than the 13 KB CLAUDE.md** (130K
  against 55K input tokens for Opus), because it looks up on demand what the
  old file preloaded. The quiz asks for every fact at once, so it is the worst
  case for on-demand lookup. On the two edit tasks, run 5 times each, neither
  text was measurably cheaper.
- **Removing CONTEXT.md and its read-first instruction** cost Opus no answer;
  Haiku missed one glossary probe in one of 3 runs (q18).
- **Stale text misled**: given the base skill, 3 of 3 Opus runs named
  `get_routing_map`'s `byFile`, which the tool no longer returns, as the way
  to find the Pages citing a file (s10). No run without that text did.
- **The Live endpoint's instructions stood in for the skill**: on the head
  server, whose only change from the base is those instructions, a skill-less
  run cost what a skill run did; on the base server it needed 4.7 tool calls.
- **The edit traps never fired**: both models placed the shared helper in a
  legal layer and kept the e2e spec content-agnostic in every condition, by
  copying the code around them. The new lint rules were never needed in these
  runs; they guard the case the transcripts show is rare.
