# ADR-0070: CLI Agents enforce a JSON pass's schema natively

Status: Accepted (2026-11-07)

> **Amends** [ADR-0006](0006-local-cli-agents-instead-of-sdk.md) and [ADR-0007](0007-generation-flow.md). Both held that output discipline "has to be enforced at the prompt level and post-validated", because CLI stdout carries no structured protocol. Both CLIs now offer one for JSON answers. The prompt contract, the post-validation and the one validation retry all stay. **Keeps** the argv discipline of ADR-0006 and ADR-0052: the one new spliced value is CodeWiki's own, validated at the spawn boundary, and never passed through a shell.

Every JSON pass runs through `generateValidatedJson`: Outline, Scouts, Merge, the Frontier alias check, Area naming, Category roll-up, the Consolidation judge and Ask. Each states its answer's shape twice. The prompt asks for a fenced JSON block shaped like an example, and a Zod schema validates what comes back. A malformed or mis-shaped answer costs a second paid invocation, with the errors fed back.

Both CLIs CodeWiki drives can now hold the model to a JSON Schema themselves:

- `claude -p --json-schema <json>` (Claude Code 2.1.319);
- `codex exec --output-schema <file>` (Codex 0.167.0).

## Decision

**The answer's Zod schema also reaches the CLI, through the CLI's own flag. Zod stays the authority.**

- **The port.** `AgentInvokeOptions.outputSchema` carries the schema as draft-07 JSON Schema, derived from the Zod schema's input side (`answerSchemaOf`, `src/lib/agents/structured-output.ts`). `generateValidatedJson` sets it on every attempt. An adapter that can enforce it does. Any other ignores it: the DeepSeek API Agent does today.
- **The catalog.** Each CLI entry declares a `structuredOutput` config:
  - the flag and where it is spliced;
  - the carrier: `inline` (the schema's JSON is the argv value) or `file` (a private temporary file's absolute path);
  - the dialect its validator accepts;
  - a help probe.

  Detection runs the probe (`claude --help`, `codex exec --help`) beside the version probe. Only a CLI whose help lists the flag gets the config on its status. An older CLI keeps the prompt contract.
- **Dialects.** Each CLI refuses a schema it does not understand instead of ignoring the parts it does not know, so each gets its own form:
  - `portable` (Claude Code). It checks the schema twice: locally with strict draft-07 Ajv, which refuses draft 2020-12's `$schema` and `prefixItems` and any unknown keyword; then at the API as a tool's input schema, which must be valid draft 2020-12 and so refuses draft-07's tuple form. Only keywords both drafts read alike are kept. A tuple is written as one item schema plus its length.
  - `openai-strict` (Codex). Codex sends the file verbatim as a strict Responses `json_schema` format, so it must be OpenAI's strict subset. Every object is closed and requires every property. An optional property becomes nullable, and the adapter decodes that `null` back to "absent" before the caller parses. A schema the subset cannot express (a record, a free-form value, an intersection, a root union, nesting past 10 levels) is not sent.
- **The wire schema may be looser than Zod's, never stricter.** Constraints a dialect cannot be trusted with are dropped: lengths, bounds and item counts for `openai-strict`, and `format` and `pattern` for both. Zod still checks them when the answer comes back. A dropped keyword can cost a validation retry, never a valid answer.
- **Every "no" is the old invocation.** The adapter falls back to the prompt contract alone in each of these cases:
  - the CLI lacks the flag;
  - the schema has no form in its dialect;
  - the serialized schema is over its bound (16 KiB inline, 256 KiB in a file);
  - the temporary file cannot be written;
  - the spawn goes through cmd.exe with a value cmd.exe would change. An npm `.cmd` shim concatenates argv verbatim, so an inline JSON schema never takes that path, and a file path does only when it has no spaces or shell metacharacters.
  - `CODEWIKI_STRUCTURED_OUTPUT=off` is set. This is the kill switch for a CLI release that changes the flag before its catalog entry catches up.
- **The spawn boundary validates the value.** `invoke.ts` refuses the value before spawning if the status has no config, if an inline value is not a JSON object or would pass through a shell, or if a file value is not absolute or not shell-safe on a shell path.
- **Telemetry.** An invocation given a schema reports `invocation.structuredOutput`: `native` when the CLI enforced it, `prompt` when the adapter fell back. A CLI still reports nothing it cannot observe (COD-106).
- **Prompts are unchanged.** They stay agent-neutral (ADR-0007) and still ask for a fenced block. Under native enforcement both CLIs print the bare JSON document anyway, and `extractJson` reads bare JSON as it stands. The same prompt therefore serves an Agent without the flag, an older CLI and the kill switch.

## Evidence

Each claim below was checked against the installed CLI while this ADR was written. Codex 0.167.0 ran against a local mock of the Responses API, the harness Codex's own tests use. The mock captured the request and returned a scripted answer.

- **Claude Code, carrier.** `--json-schema` takes inline JSON only. A path fails with `--json-schema is not valid JSON`.
- **Claude Code, local check.** A schema with Zod's default `$schema` (draft 2020-12) fails with `no schema with key or ref "https://json-schema.org/draft/2020-12/schema"`. `prefixItems` fails with `strict mode: unknown keyword: "prefixItems"`.
- **Claude Code, API check.** A draft-07 tuple without `$schema` reaches the API and fails there with `400 tools.12.custom.input_schema: JSON schema is invalid. It must match JSON Schema draft 2020-12`. That is why `portable` writes no tuple form at all.
- **Claude Code, success.** With the `portable` form, the Outline and Scout schemas both produced valid answers on the first attempt, as bare JSON on stdout, through `generateValidatedJson` and the real detection path. The prompt asked for a fenced block. The flag also works under `--strict-mcp-config` with an `--allowedTools` allowlist, which is how Ask attaches its toolset (ADR-0052).
- **Codex, request.** `exec --output-schema` sends `{"type": "json_schema", "strict": true, "name": "codex_output_schema", "schema": …}` with the file's schema verbatim. Codex's source (`core/src/session/turn.rs`) sets `strict` for every session except a guardian's basic one.
- **Codex, output.** Stdout carries only the final message. A strict Outline answer with `"candidate_references": null` decoded to the field's absence, and Zod applied its default.
- **Not verified:** a live OpenAI account accepting the `openai-strict` schemas. The conversion follows the Structured Outputs guide's subset. `structured-output.test.ts` checks that subset's invariants on every exported JSON pass schema. The schema Codex sent upstream in the mock run passed the same check.

## Considered and rejected

- **Drop the prompt contract once a schema is enforced.** It would fork every prompt by transport, against ADR-0007's agent-neutral prompts. And a CLI without the flag, an older CLI, or the kill switch would then have no contract at all.
- **`--output-format json` or `stream-json`, reading `structured_output` from the envelope.** Text mode already prints the bare answer, so the envelope adds a second parser for nothing.
- **Version thresholds instead of a help probe.** A threshold needs the exact release each flag arrived in, for each CLI, kept current by hand. A probe asks the installed binary itself, and it is cheap: both answered `--help` in about 0.1 s, well under the 3 s probe bound.
- **One shared dialect.** No form passes both validators. Claude Code needs both draft-07 and 2020-12 readings, and OpenAI's strict mode needs closed objects and required properties, which would make Claude's schema stricter than Zod's for no gain.
- **A schema file for Claude Code too.** It refuses a path.
- **Sending a schema through cmd.exe after quoting it.** cmd.exe's quoting rules for `"`, `^` and `%` differ from the C runtime's argv parser, and getting them wrong turns schema text into shell syntax. The native Windows `claude.exe` takes the inline path without a shell. An npm shim keeps the prompt contract.
- **Native JSON modes for the DeepSeek API Agent.** DeepSeek offers `json_object` but no schema, and it is outside this decision's scope. The port already carries the schema for when an API adapter can use it.

## Consequences

- A JSON pass on a current `claude` or `codex` should need fewer validation retries. The retry is still there, because Zod's constraints and each pass's domain checks are not all in the wire schema. No benchmark backs a retry or cost figure yet: the bench's API Agent ignores the schema.
- Adding a CLI with such a flag means a catalog entry, plus a dialect only if its validator differs from both existing ones.
- A new Zod construct in a JSON pass's schema may have no `openai-strict` form. That pass then quietly keeps the prompt contract on Codex. The exported pass schemas are pinned in `structured-output.test.ts`, so such a change shows up as a test failure, not as a silent fallback.
- Page writing and Page refresh answer in MDX and grouped sections, not JSON, so they are unchanged.
