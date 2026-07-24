# Agent-authored page comprehension and completeness

> **Expands [ADR-0004](0004-pages-stored-as-mdx.md)** and the output discipline in [ADR-0007](0007-generation-flow.md).

> **Amended by [ADR-0039](0039-incremental-page-refresh-and-explicit-revalidation.md).** A private Page-refresh response need not contain a complete MDX document, but its materialized result must pass the same complete-Page validation and compile gates before any write.

Agent-authored pages vary legitimately by topic and by the selected Agent. We keep that editorial freedom, but widen the locked MDX vocabulary with three structural primitives that answer recurring reader questions plain prose and Mermaid do not answer well:

- `<AtAGlance>` states a substantial page's purpose, inputs, outputs, guarantees, and boundary.
- `<WorkedExample>` walks concrete input through decisions to an output using ordinary Markdown children.
- `<DataShape>` frames a named contract whose fields are normally presented as a GFM table.

These components are a permanent page-format API. They are static server components: no client state, no new hydration boundary, and no browser-only dependency in the import-free component-name vocabulary used by the headless MCP server. Existing pages remain valid. `<Mermaid>` also gains optional `title` and `caption` props without changing its existing `chart` contract.

The shared authoring contract teaches when to choose each primitive. Choice remains prompt-driven, not a page-type validator: a diagram or card that repeats nearby prose is worse than no component. Category pages remain deliberately thin and use none of these by requirement.

Render validity is not content completeness. A raw Agent response can start with valid frontmatter, stop mid-page, and still compile. Spawned page generation and reformatting therefore end with an exact transport-only `CODEWIKI_PAGE_COMPLETE` line after the MDX fence. Extraction strips it before validation and storage. Generation prompts require a four-backtick outer MDX fence so ordinary triple-backtick examples remain nested; extraction also treats the first labeled MDX opener and final closing fence as the document envelope, preserving complete legacy responses that used a triple-backtick outer fence around inner code examples. A missing or misplaced marker is a validation failure and gets the same single retry as invalid MDX. When extraction recovered MDX, that retry receives the rejected document and repairs only the incomplete or invalid part; only an unextractable response regenerates from the original contract. A second failure preserves the partial source for inspection and writes nothing.

Direct `save_page` calls do not carry the marker because an MCP tool invocation is already structurally atomic. Both write paths do share conservative semantic-shape checks: no terminal heading, no empty section, and no final substantive sentence ending in a colon. These checks reject only clear promises of missing content; they do not attempt LLM-based editorial scoring or require components by page type.

We rejected a larger first vocabulary (`DecisionTable`, `FileTree`) until real pages demonstrate a gap that Markdown tables and existing navigation cannot cover. We also rejected a second reviewing Agent: it would add latency, cost, and a new nondeterministic gate before the cheaper prompt plus structural safeguards have been measured.
