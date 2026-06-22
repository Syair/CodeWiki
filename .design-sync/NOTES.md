# design-sync notes — CodeWiki

Repo-specific gotchas for `/design-sync`. Read this before re-syncing.

## Shape & layout
- This repo is the **CodeWiki Next.js application**, not a standalone component library. There is no component-library `dist`/`exports` (package `main`/`module` point at the CLI). So this is the **package shape in synth-entry mode**.
- The converter is pointed at a **hand-written barrel**, `.design-sync/entry.tsx` (`cfg.entry`), which `export *`s only the scoped surface (`components/ui/*` + most of `components/mdx/*`). This keeps the IIFE bundle free of app/server code (`next/*`, zustand stores, web-tree-sitter, sigma, graphology). Do NOT let the converter synthesize an entry from all of `src/` — it would pull in unbundlable app code.
- Scope = `components/ui` (9 shadcn/base-ui primitives) + `components/mdx` content components. Pinned exactly via `cfg.componentSrcMap` (19 components). Sub-exports (CardHeader, DropdownMenuItem, TooltipProvider, …) are on `window.CodeWiki` via the barrel's `export *` but are not separate cards.
- Groups: `ui/` components land in group **general** (the `ui` dir name is generic and gets filtered); `mdx/` components land in group **mdx**.

## Styling — Tailwind v4 (important)
- Components are styled purely by Tailwind v4 utility classes; design tokens are oklch CSS vars in `:root`/`.dark` declared via `@theme inline` in `src/app/globals.css`. globals.css is *source* (`@import "tailwindcss"`) — it is NOT a usable stylesheet on its own.
- `cfg.buildCmd` compiles a real stylesheet: `npx -y @tailwindcss/cli@4.3.0 -i src/app/globals.css -o .design-sync/.cache/compiled.css --minify`. `cfg.cssEntry` points at that compiled file. **Re-run `buildCmd` before `package-build` whenever component/source classes change** (deterministic; re-running when nothing changed is a no-op).
- Tailwind v4 auto-detects content from the repo root, so it also scans `.design-sync/previews/*.tsx`. BUT preview authoring uses **inline styles for layout glue** (not new utility classes) precisely so previews don't depend on a CSS recompile — keep that convention so scoped `preview-rebuild` (which does NOT run buildCmd) stays correct.

## Post-build CSS transform — `--tw-*` cleanup (`postbuild-css.mjs`)
- **Why:** claude.ai/design's `check_design_system` token scanner flags every Tailwind v4 runtime variable (`--tw-*`) declared inside a style rule as an "unclassified token" — they're plumbing, not design tokens. On the first sync this reported ~36 unclassified + 12 enter/exit-animation + 16 ring-color findings.
- **What it does:** `.design-sync/postbuild-css.mjs` rewrites `ds-bundle/_ds_bundle.css` AFTER `package-build.mjs` and BEFORE validate/upload. It removes `--tw-*` plumbing that is provably inert in the design env (Chromium, which supports `@property`):
  - **dead vars** (declared, zero `var()` readers) → declaration + `@property` removed;
  - **redundant defaults** (value == the var's `@property` initial, incl. the bare `initial` keyword) → removed; this collapses the universal `*{--tw-*:initial}` fallback block (a non-`@property`-browser shim);
  - **inlined**: `scale-*`/`translate-*` folded into the `scale:`/`translate:` shorthands; `leading-*` rewritten to a direct `line-height` re-emitted at end-of-file (preserves the "leading wins over text-size" cascade without the var);
  - **always-transparent box-shadow layers** (`--tw-inset-shadow`, `--tw-inset-ring-shadow`, `--tw-ring-offset-shadow`, never set non-`0 0 #0000` here) dropped from the `box-shadow` composition.
- **Result:** 174 → 61 `--tw-*` declarations, 19 `@property` blocks dropped (90.3 KB → 84.7 KB). **Verified pixel-identical: all 19 component screenshots byte-for-byte unchanged** (oracle: `.design-sync/render-fingerprint.mjs` captures a computed-style fingerprint + screenshot per card; `.design-sync/render-fingerprint-diff.mjs` diffs two captures; cross-checked with PNG hash compare. Capture once before the transform and once after — they must match). The transform is idempotent.
- **What it deliberately does NOT touch (irreducible bundle-side):**
  - **Ring colors / shadows (`--tw-ring-color` ×24, `--tw-ring-shadow`, `--tw-shadow`)** — load-bearing composition. `--tw-ring-color` is set per color-utility and consumed by the ring geometry in a *different* width-utility rule; the components' own classes (e.g. Card's `ring-1 ring-foreground/10`, focus rings) depend on it, and so does any ring utility the design agent composes. Eliminating it breaks composition; baking needs per-combo selector generation (fragile for a component library).
  - **Enter/exit animations (`--tw-enter-*`/`--tw-exit-*`)** — the `@keyframes enter/exit` consume these *during* the open transition, which the static render-diff cannot capture, so a bake is **unverifiable** here. Left intact.
  - The honest fix for these two buckets is the upstream scanner excluding `--tw-*`, not a bundle-side rewrite.
- **RUN IT ON EVERY RE-SYNC** — there is no post-build hook in the skill driver, so after `package-build.mjs` (or the resync driver's build step) run `node .design-sync/postbuild-css.mjs ds-bundle/_ds_bundle.css` before validate/upload. The `_ds_sync.json` anchor stays valid (render hashes are pixel-based and unchanged).

## Mermaid excluded from the bundle
- `components/mdx/Mermaid.tsx` dynamic-imports the `mermaid` lib (pulls d3/dagre/cytoscape/katex). esbuild inlines it into the IIFE → ~7.7 MB, over the 5 MB upload limit. Mermaid is therefore **left out of the synced DS** (removed from `entry.tsx` and `componentSrcMap`). It remains in the app's MDX vocabulary; it is just not a synced design-system component.

## Providers
- None required. `Citation` and `CrossLink` read React contexts that default to `{}`, so they render fine standalone (no `cfg.provider`).

## Overlays
- `Tooltip` and `DropdownMenu` are portal-based overlays. Their previews render the OPEN state via `defaultOpen` + a base-ui `render={<Button .../>}` trigger, and use `cfg.overrides.<Name> = {cardMode:"single", viewport:"WxH"}` so the popup is framed inside the card. Both render and position correctly headless.

## Preview authoring convention
- `.design-sync/previews/<Name>.tsx`: PascalCase function-component named exports (each = one card cell, rendered with no props). Import components from `"@syair/codewiki"` (the story-imports plugin maps the bare package to `window.CodeWiki`). No `import React`. Inline styles for layout glue. Realistic CodeWiki-domain content.
- Tips learned authoring these (from the fan-out):
  - Design tokens are usable in inline styles as CSS vars, e.g. `color: "var(--muted-foreground)"`.
  - Vertical `Separator` needs a fixed-height flex container (`alignItems:"center"` + explicit `height`) so `self-stretch` has something to stretch against.
  - `CollapsibleTrigger`/`TooltipTrigger`/`DropdownMenuTrigger` take the base-ui `render={<Button …/>}` prop; add `defaultOpen` on the Collapsible/Tooltip/Menu root so the panel/popup shows in the static card.
  - `Input` `aria-invalid` (boolean attr) alone triggers the destructive red-border styling.
  - Compound/marker components must be composed inside their parent: `Step` inside `StepList`, `Tab` inside `Tabs`, `ScreenshotAnnotation` inside `Screenshot` (markers render `null` standalone).
  - `Screenshot` needs a real `src` (it renders blank without one) — use an inline SVG `data:` URI so it renders offline. Annotation **labels** only show on hover (not in static capture), but numbered markers + boxes render statically when each annotation has both `w` and `h`.

## Known render warns
- After `postbuild-css.mjs`, `package-validate.mjs` exits 0 with **one expected, non-blocking `[TOKENS_MISSING]` warning** listing 5 vars:
  - `--font-geist-mono` — **pre-existing** runtime font var (Next.js injects it; referenced, never defined in CSS — present before the transform too).
  - `--tw-translate-x`, `--tw-space-y-reverse`, `--tw-divide-x-reverse`, `--tw-content` — composition vars whose plain declarations were removed; they are now defined **only via `@property` initial-values**, which validate's heuristic doesn't count as a definition. Functionally correct in Chromium (render verified identical) — do NOT chase by re-adding `*{--tw-*}` declarations (that re-introduces the exact flags the transform removes).
  - render check stays 19/19 clean. A `[TOKENS_MISSING]` listing OTHER vars, or any other warn, is new — investigate it.

## Fidelity fixes applied this run
- `cfg.dtsPropsFor` is hand-written for all 19 components. Synth-entry mode could not resolve their prop types (base-ui `*.Props` intersections + cva `VariantProps`), so the auto-extracted `.d.ts` was an empty `[key: string]: unknown`. The hand-written bodies restore the real contracts (variant/size/type/required props) and enrich the synthesized `prompt.md`. **Keep these in sync if a component's prop API changes** — they are NOT auto-derived. The proper long-term fix is a real component-library build that emits `.d.ts`; until then, dtsPropsFor is the source of the API contract.

## Re-sync risks (watch-list for the next run)
- **Tailwind compile is a moving part.** A change to `globals.css`, the tailwind version, or the set of utility classes used in `src/` requires re-running `cfg.buildCmd` before the converter, or previews/components render with a stale/incomplete stylesheet. `@tailwindcss/cli@4.3.0` is pinned in buildCmd to match the repo's `tailwindcss@4.3.0` — bump both together.
- **Bundle size.** Adding components that pull heavy transitive deps (charting, syntax highlighting, diagram libs) can re-cross the 5 MB limit. Mermaid is the known offender and is intentionally excluded — re-including it needs code-splitting/externalization that the IIFE bundle can't do today.
- **Synth-entry barrel must stay in sync.** New ui/mdx components are NOT auto-discovered (componentSrcMap is explicit). To add one: add it to `componentSrcMap` AND to `.design-sync/entry.tsx`.
- Previews are CodeWiki-flavored compositions of real components — they don't embed upstream code, so they only go stale if a component's prop API changes.
- **The `--tw-*` cleanup transform must be re-run every sync** (`node .design-sync/postbuild-css.mjs ds-bundle/_ds_bundle.css` after build, before validate/upload) — it's not wired into the resync driver. Skipping it re-introduces the `check_design_system` unclassified-token findings. Re-confirm pixel-fidelity with `.design-sync/render-fingerprint.mjs` before/after if the Tailwind version or component classes changed materially.
