# Review v1 — stage 4: the explanation run's Agent configuration

Named 2026-10-28, before any explanation was run, as the pre-registration requires (`preregistration.md`, "Metrics"). It does not change any frozen rule there.

| Item | Value |
| --- | --- |
| Agent | `deepseek`, the DeepSeek API Agent on the native runtime (ADR-0066) |
| Model and effort | `deepseek-v4-flash`, `high`: the frozen DeepSeek configuration used by the COD-214 benchmark |
| Tool channel | `api`: the bounded repository tools with the symbol set (ADR-0042, COD-211), bound to the snapshot's `head` worktree |
| Runtime limits | the native runtime's frozen defaults (`DEFAULT_RUNTIME_POLICY`) |
| What is explained | each arm's top 3 candidates (`AUTO_EXPLAIN_COUNT`), once per (case, arm, candidate) |
| Prompt | `candidateBrief` + the explanation task in `src/lib/review/explain.ts` at the commit that adds this file |
| Command | `pnpm bench:review --explain deepseek/deepseek-v4-flash/high --out bench/experiments/review-v1/explain-run` |

## What this run can and cannot show

- On the development cases no counted gold location ranks in any arm's top 10 (`dev-run/results.json`), so the explanation hit rate is 0 in both arms by construction, before any explanation is read. The run measures cost, failures, unverified references and unlabelled claims only.
- "Explanation claims" counts explanations whose verdict is a concrete question. On these cases none of the explained candidates is a gold location, but that does not make a question wrong: nobody has labelled them.
- One configuration only. Another Agent or model is a separate run, never pooled with this one.
