# ADR-0066: A provider-neutral native Agent runtime

Status: Accepted (2026-10-07)

> **Refines [ADR-0042](0042-api-backed-agents-use-bounded-repository-tools.md).** The bounded tool loop it describes is unchanged. What changes is where it lives: in a CodeWiki-owned runtime rather than inside the DeepSeek adapter.

ADR-0042 brought API models in as Agents. The first one, DeepSeek, carried its whole tool loop inside its adapter: the conversation state, tool dispatch, the 24-round budget and its final no-tools round, transient retries, cancellation and the trace. The project P-COD-18 holds that model constant and changes CodeWiki's engineering one variable at a time, such as a new tool, an evidence budget or a retry policy. With the loop and the wire format in one function, each of those experiments would have edited the provider adapter. A second provider would have copied the loop.

## Decision

**The native runtime owns every CodeWiki decision. A model adapter owns only provider facts.**

- `createNativeAgent` (`src/lib/agents/runtime/native-agent.ts`) is an `Agent`. It owns:
  - the conversation;
  - which tools are declared, under the repository-access policy and toolset injection (ADR-0043, ADR-0052);
  - tool dispatch and the bounded terminal reasons;
  - streaming of the final answer;
  - the trace (COD-209);
  - the retry of a transient turn (COD-213).
- A `ModelAdapter` (`runtime/contract.ts`) makes **one request per turn** and classifies it:
  - a response, carrying text, tool calls, a finish reason, usage, and opaque `providerState`;
  - a transient cause;
  - a final failure;
  - a cancellation.

  It owns authentication, the wire format and provider parameters. For DeepSeek those are thinking mode, `reasoning_effort` and the replay of `reasoning_content`. Nothing provider-shaped reaches the runtime except `providerState`, which the runtime stores and hands back without reading.
- The limits are one explicit value, `NativeRuntimePolicy`: tool rounds, attempts per round, retry backoff and the output-token ceiling. The frozen COD-205 baseline is `DEFAULT_RUNTIME_POLICY`. A native Agent exposes `runtimePolicy`, and the benchmark records it in every trace's `trial-start` and in the treatment's budgets. An experiment that changes a limit therefore shows up as a different treatment, not as noise.
- `createDeepSeekAgent` composes the two and keeps its signature, its error text and its behavior.

  The one difference is in the trace. A turn the provider answers with an error object, or without a choice, is still recorded as a round. A transient turn is now recorded only as a retry, which COD-213 had already made it.
- `createScriptedModel` drives the runtime deterministically for tests. It covers completion, several tools in one turn, retries, a malformed call, budget exhaustion and cancellation.

## Considered and rejected

- **Retries in the adapter.** Retrying is a policy a benchmark varies. Under COD-213, both retry layers also had to agree on one vocabulary of causes, which is a runtime concern.
- **A generic agent framework or an SDK.** The project's non-goals rule it out. The runtime serves CodeWiki's own workflows through the existing Agent port, and nothing else.
- **A runtime-neutral tool-definition type.** Tool definitions keep the OpenAI-style function shape the Agent port already uses (`AgentToolDefinition`, ADR-0052). It is a de facto standard rather than a DeepSeek type, and changing it would have touched every toolset for no experimental gain.

## Consequences

- COD-211 (symbol tools), COD-204 (EvidencePack) and COD-208 (routing) change the runtime's inputs, and never the adapter.
- A second API provider is a new `ModelAdapter`. Its terminal reasons, budgets and trace come from the runtime, so a cross-provider comparison measures the model rather than two different loops.
