# Pages are stored as MDX, not plain markdown

> **Amended by [ADR-0013](0013-hierarchical-identity-forest-and-routing-map.md).** Pages remain flat `.codewiki/<slug>.mdx` MDX files with the locked component vocabulary — that storage decision stands. They now carry extra frontmatter: an immutable **id**, an optional forest **parent** (a page id), and **provenance**; a derived **routing map** (`.codewiki/index.json`) indexes them. The forest is *logical* (derived from `parent` pointers), not on-disk nesting.

CodeWiki pages are stored as `.codewiki/<slug>.mdx` files. The body is mostly markdown prose, with a small, fixed set of typed React component primitives reserved for structurally visual content: `<AtAGlance>`, `<Citation>`, `<CrossLink>`, `<DataShape>`, `<Mermaid>`, `<Step>`/`<StepList>`, `<Screenshot>`, `<CodeEmbed>`, `<Note>`, `<Tabs>`, and `<WorkedExample>`. The comprehension primitives were added deliberately in ADR-0033; the vocabulary remains locked. The selected Agent generates MDX directly; the renderer is `@next/mdx` (or equivalent) plus our component map.

We chose MDX over plain markdown (with Mermaid and custom `<<symbol>>` / `[[page]]` syntax — the cheaper option) because the product's success criterion is "the human regains the mental model of the codebase". Several explanatory artifacts that matter for that goal do not survive translation to plain markdown: annotated screenshots with numbered callouts pointing at exact UI elements, code embeds with specific lines highlighted, tabs comparing before/after of a refactor, and decision trees with interactive expansion. Mermaid covers diagrams in either format, but the screenshot-annotation case alone is enough to motivate the choice — and it is exactly the explanatory primitive that step-by-step workflow documentation depends on.

We accept the costs:

- **On-disk format is no longer plain markdown.** Hand-editability of components (vs. prose) is degraded; the `.mdx` file does not render correctly outside our app, where in plain markdown it would have rendered passably on GitHub, in Obsidian, in Slack paste, etc.
- **Renderer is locked in.** The wiki is meaningful only inside CodeWiki's renderer. Migration to a different docs tool would require unwiring components.
- **Component vocabulary becomes product API.** Adding or changing a component affects every page ever generated. New components require ADR-level deliberation.

Mitigations: the bulk of each page is still markdown prose inside the MDX wrapper, so diffs on prose remain clean and the file is still substantially human-readable. The component set is intentionally capped at the list above; growing it requires an explicit decision, not an inline judgement call by Claude.

Plain HTML was also considered and rejected: worse LLM output quality for documentation, noisier git diffs, worse hand-editability, no portability win over MDX, and any "components" advantage of HTML is strictly weaker than MDX's typed React components.
