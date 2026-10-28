# Review v1 — stage 4: the explanation run's Agent configuration

Named 2026-10-28, before any explanation was run, as the pre-registration requires (`preregistration.md`, "Metrics"). It does not change any frozen rule there.

| Item | Value |
| --- | --- |
| Agent | `deepseek`, the DeepSeek API Agent on the native runtime (ADR-0066) |
| Model and effort | `deepseek-v4-flash`, `high`: the frozen DeepSeek configuration used by the COD-214 benchmark |
| Tool channel | `api`: the bounded repository tools with the symbol set (ADR-0042, COD-211), bound to the snapshot's `head` worktree |
| Runtime limits | the native runtime's frozen defaults (`DEFAULT_RUNTIME_POLICY`) |
| What is explained | each arm's top 3 candidates (`AUTO_EXPLAIN_COUNT`), once per (case, arm, candidate) |
| Prompt | `candidateBrief` + the explanation task in `src/lib/review/explain.ts`, as of the commit that adds the "Change before the run" note below |
| Command | `pnpm bench:review --explain deepseek/deepseek-v4-flash/high --out bench/experiments/review-v1/explain-run` |

## Change before the run

A pipeline smoke on R04 alone (6 calls, `bench/local/`, not kept as a result) failed one explanation. The cause was the response schema, not the answer: it capped `against` at 6 references, and the Agent listed more twice. The schema now accepts any number. The workbench shows the first 6 of each list and records the rest as an unknown ("N more … not shown"). The prompt text did not change. This file was amended before the full run, and the smoke's outcomes are not reported as results.

## What this run can and cannot show

- On the development cases no counted gold location ranks in any arm's top 10 (`dev-run/results.json`), so the explanation hit rate is 0 in both arms by construction, before any explanation is read. The run measures cost, failures, unverified references and unlabelled claims only.
- "Explanation claims" counts explanations whose verdict is a concrete question. On these cases none of the explained candidates is a gold location, but that does not make a question wrong: nobody has labelled them.
- One configuration only. Another Agent or model is a separate run, never pooled with this one.
