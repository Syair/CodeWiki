# Ask is a grounded synthesis surface over the shared read operations

> **Amended (2026-10-07, [ADR-0067](0067-evidence-packs-are-deterministic-explainable-selections.md)):** "verified verbatim against the cited Page body" uses two haystacks. One is the raw MDX body that `get_page` serves. The other is the markup-stripped prose that `search_wiki` and the EvidencePack serve. That prose haystack now reads each section's paragraphs as one passage, the way the EvidencePack shows them. The prose leaves out fenced code, charts and component markup. So a quote checked against it may verify across one of those, or across a paragraph break, as long as it stays inside one section. It never verifies across a heading.
>
> **Amended (2026-10-07) by [ADR-0069](0069-ask-routes-locate-questions-to-a-cheaper-configuration.md):** the user still picks Ask's Agent and model, but Ask routing may answer a turn with a configuration other than the one chosen. A locate question asked of `deepseek` · `deepseek-v4-flash` at effort `high`, or at the provider default, which is the same, may be answered by the same Agent and model with thinking off and an EvidencePack, and falls back once to the chosen configuration. The response names the configuration that answered. Any other choice, or `CODEWIKI_ASK_ROUTING=off`, runs exactly as chosen.
>
> **Amended (2026-09-22):** the API executor's `get_page` returns the same `freshness` as the Live endpoint's (ADR-0041 amendment), so both Ask transports read one verdict. That keeps the one-operation-set rule below true for the new field. Surfacing it on Ask's cited-Page chips is a later slice.
>
> **Relates to [ADR-0020](0020-live-agent-endpoint-is-a-stdio-mcp-server.md) (amends its external-caller framing: Ask makes CodeWiki its own caller), [ADR-0043](0043-task-scoped-repository-access-for-agent-invocations.md) (amends "CLI adapters are advisory": `claude` now offers the stable catalog-safe restriction flags that ADR's last rejection deferred until they existed), [ADR-0006](0006-local-cli-agents-instead-of-sdk.md) (the fixed-argv catalog gains one more catalog-controlled fragment), [ADR-0042](0042-api-backed-agents-use-bounded-repository-tools.md) (the API tool executor pattern Ask rebinds to wiki operations).**

Search recall was fixed lexically: body search serves passage-level hits over every Page body, server-side, in single-digit milliseconds. What remains unanswerable is the spanning question — "how does drift repair interact with Lag?" — where the answer crosses several Pages and no single Page is *the* answer. The obvious build is a chat that lets an Agent search however it likes; the failure modes of that obvious build are precise and were mocked before deciding: an Agent grepping raw MDX reconstructs page links from prose (hallucinated slugs), paraphrases instead of quoting (unverifiable), and re-does recall worse than the index we just shipped. And a chat Agent allowed into source produces its best answer exactly when the wiki is thin — which hides the gap Coverage exists to surface.

## Decision

**Ask is a read-only conversational overlay whose charter is strictly synthesis: answer questions no single Page answers, quoting Page bodies verbatim and landing every answer on validated Page links.** Recall is body search's job and stays there. Ask that cannot find wiki evidence says so and offers the miss to the Gap list — a thin answer is Coverage signal, not a prompt to go read code.

**One shared operation set, bound per transport — never each Agent's native tools.** The Ask Agent retrieves through the same read operations on every transport: `search_wiki` (new, backed by the body-search core), `get_page`, `find_related`, `get_routing_map`, `capability_search`. For CLI Agents these are the Live endpoint's MCP tools, attached by spawning with `--mcp-config` + `--strict-mcp-config` + `--allowedTools` naming exactly that read set — the first *hard-enforced* CLI restriction in CodeWiki, superseding ADR-0043's advisory-only posture for `claude` (codex remains advisory until an equivalent verified flag exists; its catalog entry says so). For API Agents the identical operations are bound as tool definitions in the executor, which enforces by construction: tools that are not built cannot be called. What a wiki question can ask is therefore Agent-independent; only enforcement strength varies, and the catalog records which.

**Wiki-only: `get_source` is not in Ask's allowlist, and neither is any write.** Answers cite Pages or admit a gap. Excluding `save_page`/`revalidate_page` by omission makes Ask structurally read-only — a chat Agent with wiki-dir reach must not be able to author Pages outside the stamped Direct-authoring flow.

**Grounding is a server-side check, not a promise the Agent keeps.** Every returned page link is validated against the Routing map (an unresolvable slug is dropped, never rendered); every quote is verified verbatim against the cited Page body before it renders with a verified badge. This is what makes the CLI transport safe for Ask despite its repository reach: an answer that wandered off the wiki fails validation instead of being trusted.

**Conversation state is a stateless resend.** CodeWiki keeps the transcript and prepends a bounded window (recent turns as question + answer + cited Page ids, tool traces dropped) to each fresh invocation. One code path across all three Agents; the same window is what the overlay renders. CLI session-resume was rejected as a third per-provider divergence with a persistable-and-losable session id.

**Ask is the fourth Agent feature profile.** It joins planning/generation/repair in the preferences model, so the user picks its Agent and model like any other feature.

## Consequences

- `search_wiki` joins the Live endpoint's read operations — the body-search core gains a second consumer beyond the palette, and external agents get passage-level wiki search for free.
- ADR-0020's framing widens: the Live endpoint's operations now serve an Agent CodeWiki itself spawned, not only external callers. The operations layer (`operations.ts`) is the shared surface; the stdio server is one binding of it.
- The catalog carries the MCP-attachment argv for `claude` as a fixed catalog-controlled fragment (ADR-0006 discipline unchanged: prompt over stdin, every argv element catalog-owned).
- Per-turn cost grows with the transcript window; the window bound is the control. Accepted — symmetric simplicity over per-provider session plumbing.
- A question whose answer shares no vocabulary with any Page retrieves nothing even though iterative retrieval is available; the slug + purpose catalog in the prompt is the mitigation, not source access.

## Considered and rejected

- **Single-round catalog router on a `scoped` API Agent (the original design).** Predicated on "CLI cannot be restricted," which `--allowedTools`/`--strict-mcp-config` falsified. It survives as the natural degraded form if an Agent someday has no usable tool channel — not as the product.
- **Native tools per Agent (CLI greps `.codewiki/`, API uses `read_file`).** Mocked side-by-side against the shared set: dead reconstructed slugs, unverifiable paraphrases, and grep fan-out re-doing recall. All three failures are downstream of handing the model raw MDX instead of resolved operations.
- **`get_source` in the allowlist.** Richer for exactly one turn; then half the answer cites code with no Page behind it — nothing clickable, nothing drift-tracked, and the wiki gap stays invisible. If the internals matter, the fix is a Page.
- **Ask as a wiki route/Page.** It is an overlay over every reader route; its output is conversational and evaporates by design. Durable knowledge goes through the existing growth flows, never a chat transcript. (The later `/wiki/ask` full-page mode does not reopen this: it is the same ephemeral conversation at reading width — a reserved route, not a Page; no id, no references, nothing stored.)
