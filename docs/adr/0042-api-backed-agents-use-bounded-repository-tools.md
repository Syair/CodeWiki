# API-backed Agents use bounded repository tools

> **Supersedes the CLI-only boundary in [ADR-0006](0006-local-cli-agents-instead-of-sdk.md)** and amends [ADR-0007](0007-generation-flow.md): an Agent may now be a local coding-agent CLI or a CodeWiki-owned API adapter with equivalent repository-reading agency. The first API Agent is DeepSeek-V4-Flash.
>
> **Amended by [ADR-0043](0043-task-scoped-repository-access-for-agent-invocations.md)**: the tracked-file universe described here is now the *ceiling*, not the constant. Each invocation carries a repository-access policy (`none` / `scoped` / `full`) that can narrow it per task, and the 24-round cap ends in a final no-tools completion attempt instead of an unconditional failure.
>
> **Refined by [ADR-0066](0066-a-provider-neutral-native-agent-runtime.md)**: the tool loop now lives in a provider-neutral native runtime with an explicit policy; the DeepSeek adapter only translates the wire format.

CodeWiki's generation pipelines require more than text completion. Survey, Planning, Page writing, and Maintenance prompts tell the Agent to inspect the current codebase, verify paths and symbols, and cite only evidence it actually read. A provider API cannot satisfy that contract merely because it accepts the same prompt: without repository tools it will either invent evidence or operate only on whatever CodeWiki pre-pastes into one request.

**So API models enter CodeWiki as Agents, not as catalog-only model names.** The `Agent` port remains the single generation seam. A CLI adapter implements it with a subprocess in the project `cwd`; an API adapter implements it with a bounded provider conversation and CodeWiki-owned repository tools. Both return the same terminal stdout/stderr/code contract, stream only product output to existing consumers, honor cancellation, and pass through the existing extraction, schema, MDX, citation, retry, and write gates.

The catalog distinguishes two transports:

- `cli` Agents are discovered on `PATH` and retain their fixed, allowlisted argv model and effort fragments.
- `api` Agents are available only when their named server-side credential exists. Their model and effort values use the same fixed allowlist for request validation, but never enter process argv.

The distinction is an adapter concern, not a branching concern in Planning or generation. Existing feature profiles — Planning & survey, Page writing, and Maintenance — continue selecting an `agentId`, model, and effort, and active runs still snapshot that selection.

## Repository agency and containment

The API Agent receives exactly three read-only functions: list tracked files, search literal text, and read a bounded file window. The tool executor is rooted at the registered project's resolved source root and applies all of these gates before returning content:

- paths must come from git's tracked, non-ignored file list;
- only CodeWiki's existing source/text extension allowlist participates;
- absolute paths, traversal, NUL bytes, and realpath escapes through symlinks or Windows junctions are rejected;
- reads retain the Source window's byte and line caps;
- list, search, per-tool output, total tool output, and conversation rounds have hard bounds;
- no shell, write, environment, git-history, network, MCP, or arbitrary filesystem tool is exposed.

The model chooses which allowed evidence to request, but it cannot widen the boundary. Intermediate reasoning and tool scaffolding never enter the generation stdout consumed by CodeWiki's parsers.

## DeepSeek first slice

DeepSeek uses its documented OpenAI-compatible Chat Completions API at `https://api.deepseek.com/chat/completions`. The initial allowlist contains only `deepseek-v4-flash`: the economical first integration slice. `deepseek-v4-pro` is documented for this endpoint too, but it does not enter the product catalog until the first adapter has been exercised with real workloads and the quality/cost choice is intentional.

The adapter uses the provider's stateless function-call protocol: every round resends the accumulated messages plus CodeWiki's function outputs. In thinking mode, the full assistant tool-call message, including `reasoning_content`, is replayed as DeepSeek requires. It caps the loop at 24 rounds, caps one requested output at 64,000 tokens, forwards documented High/Max reasoning effort when pinned, and otherwise leaves effort at the provider default. HTTP 429, 500, and 503 receive two bounded backoff retries; authentication, balance, format, and parameter failures do not retry. An abort cancels the active request and maps to the same cancellation result as a terminated CLI child.

DeepSeek credentials have two server-side sources. `DEEPSEEK_API_KEY` remains authoritative when present. Otherwise Model Setup may save a key in the machine-local `~/.codewiki/secrets.json`, separate from project content and the browser-persisted feature profiles. Synchronous Agent detection reads a valid legacy `~/secrets.json` as a fallback without writing; the locked save/remove mutations copy a valid legacy file into the owned path before applying their change. Unrelated or malformed legacy JSON is never touched. The atomic staging file and final secret file are created with owner-only POSIX modes where supported; CodeWiki does not alter permissions on the user's home directory. Windows keeps the file under the current user's profile ACL. A malformed or unreadable secret file fails closed as unconfigured.

A UI-entered key exists transiently in the password field and one same-origin `PUT` request, then the field is cleared. It is never written to localStorage, returned by `/api/agents` or the mutation route, logged, placed in argv, or copied into the documented repository. The global loopback/same-origin API proxy protects save and remove operations. Public status contains only `configured` and `credentialSource`; environment-managed keys cannot be shadowed, replaced, or removed in the UI. Stored-key changes invalidate Agent detection and the page rescans immediately, so no restart is required.

**Selecting an API Agent is also a data-boundary decision.** Only source windows requested through the bounded tools leave the machine, but those windows do leave it. Model Setup discloses that behavior beside the API configuration. CodeWiki does not claim that an API Agent is offline or subscription-backed.

API responses may report exact input, output, cached-input, and reasoning token counts. The Agent result carries that optional usage. Run metering uses provider counts when present and preserves the existing text estimate for CLI calls; mixed runs remain distinguishable from fully provider-measured runs. Dollar cost is not persisted because provider pricing is mutable and the returned token counts are the durable fact.

## We accept these costs

- ADR-0006's strongest privacy property is no longer universal. A user who selects DeepSeek authorizes bounded source excerpts to cross the machine boundary.
- CodeWiki now owns a small tool-use loop and provider error taxonomy instead of delegating both entirely to a coding CLI.
- API model catalogs can drift independently of installed CLI catalogs. The first slice stays deliberately static and narrow; live discovery is deferred until a provider exposes a stable, useful capability response.
- A tracked file may still contain sensitive material. Extension, git-ignore, containment, and budget gates reduce accidental exposure but cannot classify the meaning of every tracked line.
- A UI-saved provider key is plaintext at rest in the current user's machine-local configuration. Restrictive filesystem permissions and the local API boundary limit access, but this is not an OS keychain or hardware-backed secret store.
- Stateless tool rounds resend context. DeepSeek's provider-managed prefix cache may reduce billed input, but CodeWiki treats cache hits as an optimization, never a correctness dependency.

## Considered and rejected

- **Add `deepseek-v4-flash` to the Codex model row.** This confuses model with provider, depends on shared Codex configuration, hides provider availability and usage from CodeWiki, and cannot select the provider independently per feature profile.
- **Use Codex or Claude Code as the DeepSeek carrier.** Useful as a quality spike, but it is configuration of another Agent rather than CodeWiki's first native API Agent.
- **One raw completion with the existing prompt.** It has no local repository access and violates the citation contract.
- **Pre-upload a repository bundle.** Predictable but needlessly broad, expensive, and less capable than demand-driven bounded reads.
- **Store the API key in localStorage or send it from the browser on each generation run.** Makes an application secret persistently script-readable and duplicates credentials across browser profiles. Model Setup sends it once to the local server for machine-local storage instead.
- **Give the API Agent a shell or unrestricted read tool.** Broader than wiki generation requires and incompatible with a truthful disclosure of what may leave the machine.
