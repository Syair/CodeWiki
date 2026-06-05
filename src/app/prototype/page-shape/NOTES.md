# Page-shape prototype — verdict

**Decided 2026-05-25.** MDX won over plain markdown.

## What was tested

Two formats for how a generated wiki page is stored on disk and rendered. Same conceptual content (Stripe checkout flow) in both.

- **MD** — Markdown + Mermaid fenced blocks + custom `<<path#symbol>>` and `[[Page]]` syntax. Most portable; renders as plain text everywhere.
- **MDX** (winner) — Markdown body with typed React component primitives for structurally visual content.

## Why MDX

The decisive case was **annotated screenshots**. For step-by-step workflow documentation — which the user explicitly called out as a need — markdown can only produce a bare image with caption. MDX produces a screenshot with numbered callout pins, hover popovers, and optional bounding boxes overlaid on the image, so the reader sees instantly which UI element corresponds to which step in the prose.

Beyond screenshots, MDX also wins on:
- **Tabs** for before/after refactor comparisons on one footprint
- **Code-line highlighting** to emphasize specific lines in an embed
- **Live source resolution** — `<CodeEmbed path symbol />` can fetch current source at view time, so the embed itself never goes stale
- **Decision-tree interactivity** beyond what static Mermaid renders

For diagrams (sequence, state, flowchart) Mermaid covers both formats equally well, so that's not where the choice was decided.

## What MDX costs

- Pages no longer render correctly outside our app (GitHub renders the prose but not the components)
- Component vocabulary is now product API — adding/changing one affects every page
- Claude must produce well-formed JSX, not just markdown
- Hand-editing JSX is harder than editing prose

Mitigations: keep the component set small and stable (Citation, CrossLink, Mermaid, Step, Screenshot, CodeEmbed, Note, Tabs); cap new components at ADR-level decisions; rely on Claude's solid track record with JSX syntax.

## Status

VariantMDX is a hand-written React component mirroring what `@next/mdx` would compile a real .mdx file to. The actual MDX compilation pipeline is **not yet wired** — that's a follow-up task before the prototype becomes the real renderer.

Files retained:
- `variants/VariantMDX.tsx` — the rendered target
- `_components/` — the typed component primitives that will be passed to the MDX renderer's component map

Files removed:
- `variants/VariantMD.tsx`
- `_content/stripe-checkout-md.ts`
- The switcher in `src/components/prototype-switcher.tsx`
