# Task-scoped repository access for Agent invocations

> **Amends [ADR-0042](0042-api-backed-agents-use-bounded-repository-tools.md)**: the bounded tracked-file universe becomes the *ceiling* an invocation may request, not the constant every invocation receives. Each `Agent.invoke` now carries a repository-access policy chosen by the task.

A DeepSeek Planning merge failed after consuming the entire 24-round repository-tool limit. The merge input — scout summaries — was already self-contained, yet the invocation still exposed repository tools, so the model kept exploring until the budget killed the run. The lesson generalizes: ADR-0042 bounded *how much* an Agent may read, but every task still received the same "everything tracked" universe, whether or not the task needed any of it. A logical Agent call was therefore not a bounded number of model turns, and token spend multiplied invisibly across the DeepSeek, Codex, and Claude adapters.

**So repository access becomes a per-invocation, task-chosen policy at the Agent port.** `AgentInvokeOptions.repositoryAccess` is one of:

- `none` — the prompt is self-contained. API adapters send no repository tools, no `tool_choice`, and no repository-reading system instruction; the tool executor is never constructed.
- `scoped` — repository reads are restricted to a caller-supplied allowlist of project-relative files or directory prefixes. Entries and requested paths are normalized the same way (backslashes, `.` segments, empty segments); traversal, absolute, drive-qualified, and NUL-bearing paths never survive normalization. An allowlist entry that fails normalization is *dropped*, so a malformed scope shrinks the universe — it fails closed rather than widening.
- `full` — ADR-0042 behavior: the whole tracked, extension-filtered universe behind the existing containment gates.

An omitted policy means `full`. That is the documented safe default: generation, refresh, survey, and consolidation intentionally keep unrestricted (still bounded) repository evidence, and narrowing them is an explicit caller decision, never an ambient change.

## Where the policy is enforced

Enforcement lives at the two places that already own the boundary:

- **Request construction** (DeepSeek adapter): under `none` the request body carries no `tools`/`tool_choice` and a neutral system instruction, so there is nothing for the model to call.
- **The repository-tool executor**: a `scoped` executor filters the tracked universe at construction, so `list_files`, `search_text`, and `read_file` all enforce the same membership check — a scoped invocation cannot list, search, or read outside its allowlist, and cannot discover that out-of-scope files exist.

## Tasks choose their policy

- **Planning merge** runs with `none`. Its input is scout summaries; it never touches the repository again.
- **Planning scouts** run with `scoped`: exactly the slice's seed gaps plus its planner-chosen context files.
- **Generation and every other existing caller** stays on the `full` default.
- The shared `generateValidatedJson` loop forwards the policy on every retry attempt, so a validation retry cannot silently regain repository access.

## Budget exhaustion ends in an answer, not always a failure

The DeepSeek loop previously failed unconditionally after 24 tool rounds — even when the accumulated evidence was sufficient. Now, after the budgeted rounds, one final round runs with `tool_choice: "none"` (tools stay declared because the transcript references them) plus an explicit "budget exhausted — answer from collected evidence" user turn. The invocation either returns a real completion or an explicit budget-exhausted failure; either way it never initiates another repository call.

## CLI adapters are advisory, and say so

The CLI transport cannot hard-enforce a policy: the spawned CLI owns its own filesystem tools, and the catalog's fixed-argv model (ADR-0006) has no allowlisted flag that restricts them. The strongest supported equivalent is a prompt preamble stating the policy (and the allowlist, when scoped), prepended by the CLI adapter. This is *advisory only* and is documented and tested as such at the port — CodeWiki does not claim hard isolation it cannot deliver. Callers that require hard isolation must select an API Agent.

## We accept these costs

- Two enforcement strengths coexist behind one port. The type documents the difference, but a caller who never reads it may believe a CLI merge is isolated when it is only instructed.
- The final no-tools round is one extra paid request on exhausted runs. It converts a guaranteed failure into a likely answer, which is the cheaper outcome overall.
- Scoped scouts cannot follow evidence outside their slice even when one hop away. That is deliberate — widening a slice is the planner's decision (a future traversal-strategy change), not the scout's.

## Considered and rejected

- **Bind the policy to the Agent instance at resolution time.** Planning uses one resolved Agent for scouts *and* merge inside one run; a per-instance policy would force resolving twice or threading two agents everywhere. The task, not the transport, knows the scope — so it travels per invocation.
- **Enforce `scoped` only in the system prompt for API Agents too.** Prompt instructions are exactly the mechanism that failed in the motivating incident; the executor filter is what makes the claim true.
- **Fail CLI invocations that request `none`/`scoped`.** Planning must keep working on Claude/Codex; a hard error would couple Planning's correctness to transport choice. Advisory enforcement plus honest documentation preserves both.
- **New CLI flags (e.g. sandbox or tool-restriction argv) per adapter.** Each CLI's restriction surface is different, drifts independently, and would need its own allowlist discipline; deferred until a concrete CLI offers a stable, catalog-safe flag.
