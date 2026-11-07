# Dependency audit — 2026-11-06

Base: `c14b2f8`, branch: `codex/dependency-audit`. Local work only; no push or branch merge.

## Install reduction

Removed four direct dependencies, five unused transitive roots/version copies, and the packages made unreachable by those removals. **74,634,886 fewer bytes (71.18 MiB, 8.45%)** of installed package-file payload on this Windows x64 checkout.

| Measurement | Before | After |
| --- | ---: | ---: |
| Direct dependency declarations | 50 | 46 |
| Lockfile package versions | 1,109 | 908 |
| Lockfile dependency snapshots | 1,111 | 908 |
| Top-level installed package directories | 911 | 762 |
| Installed regular package files, including nested packages | 52,397 | 47,324 |
| Installed package-file bytes | 883,307,416 | 808,672,530 |

The same recursive file-size measurement ran before any change and after the final install. It sums logical file lengths within installed package directories, including nested dependencies, and excludes hidden package-manager metadata, shared caches/stores, browser downloads and generated app output. This is a source-development install measurement, not compressed download size, physical disk allocation, or published tarball savings. Sharp was already excluded from the published distribution.

All **201 removed package versions** are listed in [the machine-readable audit](2026-11-06-dependencies.json). No retained package version was upgraded or newly introduced. All 908 remaining snapshots are reachable, with no missing graph references. The frozen offline install succeeds.

## Scope and evidence

Checked all **50 direct declarations** (one production, 49 development), scripts, CI, CSS imports, compiler aliases/types, subprocess commands, filesystem-loaded WASM, and the transitive lock graph. All 1,111 original lock snapshots were reachable; there were no orphaned lock entries or entirely unused direct dependencies to delete without changing code. A source-import-only scan would incorrectly flag the grammar packages, types, compiler, PostCSS plugin, and `tsx`.

Discovery used tracked-file package-name searches, followed by inspection of consumers, configuration, installed package manifests, and relevant implementation paths. Search hits in comments/fixtures were not treated as executable usage. Temporary evidence and logs are under ignored `.bench/dependencies/`.

## Removed or replaced

| Dependency | Evidence and final replacement |
| --- | --- |
| `shadcn` | The only executable use was `src/app/globals.css` importing `shadcn/tailwind.css`. Its only used definitions were the tooltip's `data-open`/`data-closed` variants; no CLI invocation exists in scripts or CI. `components.json` is editor/generator configuration, not a runtime dependency. Local CSS first compiled identically; the final tooltip stylesheet directly handles the same states. |
| `class-variance-authority` | Its only import was `src/components/ui/button.tsx`, with two string-valued variant tables and no compound variants. Two local selection functions retain the class tables, omitted defaults, explicit-null suppression, and class ordering. Before removal, 312 exact class-string comparisons matched the old implementation. |
| `clsx` | Its original sole caller was `src/lib/utils.ts`; the only `cn` consumers are Button and TooltipContent, passing optional strings. Use the already installed `tailwind-merge`: `twJoin` for button helper output and `twMerge` for the component override boundary. Types accept its nested class lists/falsy values. No caller uses clsx object maps or nonzero numbers; these internal helpers do not promise the entire clsx API. |
| `tw-animate-css` | Its animation utilities were used only by `src/components/ui/tooltip.tsx`. Native tooltip CSS preserves 150ms/ease, fade, 95% scale, directional eight-pixel entry, non-sliding exit, and legacy/boolean state attributes. Before removal, 90 Chromium samples matched the old animation's opacity, transform, filter, duration, and easing exactly. |

Replacement implementation sizes: **27 lines** for the two button selectors and their option types (existing class tables reused), **20 lines** for native tooltip CSS including its comment, and a **3-line** `cn` wrapper delegating joining/conflict resolution to the retained library. These counts exclude tests. Button and Tooltip retain the old behavior of ignoring Base UI callback-valued `className`; the build exposed that broader prop type, and an explicit filter plus regression test now preserves it.

## Unused transitive branches

The following branches were traced into installed packages as well as application code. Removals use version-scoped pnpm overrides so a future upstream version does not silently inherit an assumption about its implementation. [pnpm documents dependency removal with `-` overrides](https://github.com/pnpm/pnpm/blob/main/docs/settings/dependency-resolution.md).

| Branch | Evidence |
| --- | --- |
| Next → `sharp` | `next.config.ts` already sets `images.unoptimized: true`; the packaging suite pins it. Next's `next-server.js` returns 404 for the optimizer route before calling optimization when this setting is true. `image-optimizer.js` requires Sharp lazily inside `getSharp`. The app uses a public SVG URL and authored screenshot URLs, not imported raster assets needing metadata. The distribution already explicitly pruned Sharp and its native binaries. |
| Vitest mocker → `msw` | This was retained as an optional peer after removing shadcn's CLI. Its only remaining parent is `@vitest/mocker`; `dist/browser.js` dynamically imports it inside `ModuleMockerMSWInterceptor.init`. `vitest.config.ts` defines only Node and JSDOM projects; browser journeys use Playwright separately. No app/test/CI code imports MSW or enables Vitest Browser Mode. |
| Six grammar packages → `node-addon-api`, `node-gyp-build` | Grammar install scripts are already disabled in `allowBuilds`. The former is required by their `binding.gyp`; the latter loads native bindings from `bindings/node/index.js`. CodeWiki never loads these entry points: `treesitter.ts` imports `web-tree-sitter`, locates `.wasm` files, and calls `Language.load(path)`. `node-bundle.mjs` already ships grammar manifests/WASM without native helpers. Real symbol-index tests cover TS, TSX, JS, Python, Go, Rust and Java. |
| TypeScript grammar → `tree-sitter-javascript@0.23.1` | The older copy is required by `common/define-grammar.js` to build the TypeScript grammar. CodeWiki loads the supplied TS/TSX WASM and does not build grammars. The directly used `tree-sitter-javascript@0.25.0` and every language's WASM remain. This removes an unused duplicate version, not a language. |

## Every direct dependency reviewed

“Keep” means a concrete current consumer exists and replacing it is not a small equivalent implementation. Development classification does not imply runtime deadness: this repo publishes a prebuilt standalone app and bundles/vendor-copies its CLI and MCP dependencies.

| Dependency | Decision | Current consumer / reason |
| --- | --- | --- |
| `dompurify` | Keep | `wiki/page/renderability.ts` binds the same singleton Mermaid imports to a private JSDOM window; security-sensitive sanitization. |
| `@axe-core/playwright` | Keep | `e2e/axe.spec.ts`, decision setup and review accessibility scans. |
| `@base-ui/react` | Keep | `ui/button.tsx`, `ui/tooltip.tsx`: focus, keyboard, disabled state, portal positioning and tooltip lifecycle. |
| `@modelcontextprotocol/sdk` | Keep | `lib/mcp/main.ts` stdio transport and `server.ts` tool protocol. |
| `@playwright/test` | Keep | `playwright.config.ts`, browser journeys, CI browser job. |
| `@sigma/node-border` | Keep | `graph-canvas.tsx` creates the WebGL border program for graph state rings; not a CSS border. |
| `@tailwindcss/postcss` | Keep | Named PostCSS plugin in `postcss.config.mjs`. |
| `@testing-library/jest-dom` | Keep | `src/test/setup-dom.ts` DOM assertions. |
| `@testing-library/react` | Keep | DOM component tests and cleanup in the shared setup. |
| `@testing-library/user-event` | Keep | Component tests simulate keyboard/pointer interactions. |
| `@types/node` | Keep | Explicit `types: ["node"]` in `tsconfig.json`; Node APIs throughout server/tooling. |
| `@types/react` | Keep | JSX and React type contracts throughout components. |
| `@types/react-dom` | Keep | Server rendering tests and Testing Library's React DOM type peer. |
| `@typescript/native` | Keep | Alias to TypeScript 7.0.2, owns `tsc`; `typecheck` and CI use it. |
| `class-variance-authority` | Replace | Two button class selectors, detailed above. |
| `clsx` | Consolidate | Class joining moves to existing `tailwind-merge`, detailed above. |
| `esbuild` | Keep | `scripts/node-bundle.mjs`, `build-bench.mjs`, CLI/MCP/benchmark bundles. |
| `eslint` | Keep | `lint` script and `eslint.config.mjs`. |
| `eslint-config-next` | Keep | Framework/TypeScript rules imported by the ESLint config. |
| `geist` | Keep | `app/layout.tsx` loads local sans/mono fonts; avoids network font fetching during builds. |
| `graphology` | Keep | Graph data structure shared by `code/graph/cluster.ts` and the browser graph canvas. |
| `graphology-communities-louvain` | Keep | Community detection for code partitioning and graph hulls. |
| `graphology-layout-forceatlas2` | Keep | Worker layout and synchronous fallback in `graph-canvas.tsx`. |
| `jsdom` | Keep | Vitest DOM project plus the production Mermaid validation adapter. |
| `lucide-react` | Keep | Icons throughout navigation, review, dialogs, and graph controls. |
| `mermaid` | Keep | Browser diagram rendering and server diagram-grammar validation. |
| `next` | Keep | App Router, server routes, bundling, standalone distribution and dev server. |
| `next-mdx-remote` | Keep | `wiki/page/compile-core.tsx` compiles typed MDX component vocabulary and validates authored content. |
| `react` | Keep | UI, JSX runtime, MDX trees and server validation materialization. |
| `react-dom` | Keep | Next client rendering/hydration, Testing Library, and static-render tests. |
| `react-markdown` | Keep | `plan/SurveyView.tsx` safely renders plain Markdown in the client while a survey streams. |
| `remark-gfm` | Keep | Shared GFM plugin for both SurveyView and the MDX compiler. |
| `shadcn` | Replace | Only tooltip CSS state helpers were used. |
| `shiki` | Keep | `lib/source/highlight.ts` loads languages lazily and produces per-line dual-theme tokens. |
| `sigma` | Keep | Interactive WebGL graph renderer; graphology supplies data, not rendering. |
| `tailwind-merge` | Keep | Resolves conflicting utility classes supplied by component callers; now also provides joining. |
| `tailwindcss` | Keep | App CSS compilation and utility/theme generation. |
| `tree-sitter-go` | Keep | `code/grammars.mjs` loads the Go WASM through `treesitter.ts`; vendored into distribution. |
| `tree-sitter-java` | Keep | Same runtime/packaging path for Java. |
| `tree-sitter-javascript` | Keep | Same runtime/packaging path for JavaScript. |
| `tree-sitter-python` | Keep | Same runtime/packaging path for Python. |
| `tree-sitter-rust` | Keep | Same runtime/packaging path for Rust. |
| `tree-sitter-typescript` | Keep | TypeScript and TSX WASM; supports citation and import extraction. |
| `tsx` | Keep | `cross-process-lock.test.ts` launches real TypeScript subprocesses; `planning-decision-eval.ts` documents a live evaluation command using it. |
| `tw-animate-css` | Replace | Only tooltip motion uses its utilities. |
| `typescript` | Keep | Alias to TypeScript 6 compatibility wrapper, owns `tsc6`; editor/Next/ESLint compiler API and CI compatibility gate. |
| `vitest` | Keep | Node and DOM test projects, test/watch scripts and CI. |
| `web-tree-sitter` | Keep | Parser runtime for all six language grammar packages. |
| `yaml` | Keep | Frontmatter and benchmark manifests; YAML parsing is not equivalent to JSON parsing. |
| `zod` | Keep | Runtime schemas for pages, plans, persistence, CLI output and MCP tools. |

## Similar jobs with meaningful differences

- MDX and Markdown are intentionally separate: authored wiki pages can invoke the restricted component vocabulary; streamed survey text is plain Markdown. Moving the latter to MDX would change content interpretation and the client/server boundary.
- TypeScript 6 and native TypeScript 7 are separately exercised in CI. Their API compatibility and diagnostics are not interchangeable; the TypeScript 6 wrapper also installs its implementation as `@typescript/old`.
- Sigma, Graphology, ForceAtlas2 and Louvain provide rendering, graph storage, layout and clustering respectively. Mermaid renders authored diagrams; it does not replace the interactive knowledge graph.
- Shiki's TextMate highlighting is distinct from Tree-sitter's semantic node traversal/citation ranges. Only the unused upstream grammar-build copy of JavaScript was removed; the active JavaScript WASM stays.
- Transitive multiple-major packages (for example AJV, D3, PostCSS and AST types) belong to upstream dependency contracts. They were not forcibly aliased across incompatible ranges. Package-manager resolution removed newly unreachable packages without upgrading retained package versions.
- Platform-specific compiler, CSS, resolver and watcher packages remain in the lockfile for supported hosts. `unrs-resolver`'s `napi-postinstall` was also retained: despite its name and disabled install script, `index.js` calls its fallback at runtime in WebContainers. Absence from the Windows execution path does not prove it is globally unused.

## Large dependencies left for a product/tooling decision

These are used, not proven dead. Sizes are individual installed package trees from the baseline, not exclusive subtree savings.

| Candidate | Baseline bytes | Why retained / decision needed |
| --- | ---: | --- |
| Next + Windows SWC | 291,856,541 | Core framework/compiler. A framework migration is outside a dependency cleanup. |
| Mermaid | 76,342,428 | Diagram rendering and validation. Narrowing supported diagram types might reduce payload, but could reject existing/user-authored pages. |
| Tree-sitter TypeScript | 44,582,357 | Required TS/TSX parsers. Source-development install includes native/parser sources; distribution already vendors WASM only. A different WASM distribution needs provenance/version/grammar validation. |
| Lucide React | 30,159,327 | Many icons are used. A curated SVG set would require a larger asset/licensing/accessibility maintenance change. |
| TypeScript native binary + old compiler | 52,711,854 | Both validation paths are intentional. Removing one means changing the compiler compatibility policy. |
| JSDOM | 9,770,958 | Both tests and production sanitization use its DOM. A smaller DOM implementation needs behavioral and sanitization compatibility work. |

No decision on these candidates was assumed.

## Validation

Each completed dependency change was followed by the full Vitest suite and `pnpm build:dist` (Next production build, standalone assembly, CLI bundle and MCP bundle/completeness gate).

| Stage | Full tests | Distribution build |
| --- | --- | --- |
| Baseline | 352 files; 4,408 passed, 6 skipped | Passed |
| Replace shadcn state CSS | 354 files; 4,427 passed, 7 skipped | Passed; fresh-artifact packaging assertions subsequently passed |
| Replace CVA / consolidate clsx | 355 files; 4,431 passed, 6 skipped | Passed after preserving callback prop handling |
| Replace tooltip animation | 354 files; 4,429 passed, 6 skipped | Passed |
| Remove unused transitive branches | 354 files; 4,429 passed, 6 skipped | Passed |

The first class-helper build exposed Base UI's callback-valued `className` type. The existing wrappers ignored callbacks through clsx; explicit filtering and a regression test preserve that behavior. A later four-worker run hit four 5-second timeouts in unrelated filesystem suites. All 76 tests in those four suites passed in isolation, and the full suite passed with two workers and unchanged assertions/timeouts. The final runs use two workers.

The seventh skip in the first post-removal suite was the existing stale-distribution packaging check (the manifest had changed since the build stamp). It passed once the artifact was rebuilt. The other six skips are existing Windows exclusions for POSIX permission/symlink behavior.

Before removal: CSS state rules compiled byte-for-byte identically; button helpers matched 312 original outputs; seven Chromium motion tests passed; 90 animation samples matched the original. After wiring the native CSS into the app, another 90 samples using the generated production stylesheet also matched. The seven motion tests passed again after removal. All seven installed language WASM files retain their original SHA-256 hashes after removing native helpers.

The first transitive install completed removals but returned a stale ignored-build warning for the now-absent Sharp package. Subsequent `pnpm install --offline --frozen-lockfile` runs completed successfully. Pnpm's generated Sharp approval placeholder was removed, and the frozen install was verified again without it. No build approval setting was weakened and no package was upgraded to resolve it.

Final additional checks: `pnpm lint`, `pnpm typecheck`, `pnpm typecheck:compat`, `node scripts/build-bench.mjs`, `node scripts/check-bin-eol.mjs` (21 bin files), and `git diff --check` all pass. After removing the stale approval placeholder, the distribution build passed again, followed by all 30 packaging tests. The seven Chromium motion tests pass after the final install. The rebuilt standalone server without Sharp serves `/logo.svg` with HTTP 200 and returns HTTP 404 from the disabled optimizer route. Browser validation here is the focused motion suite, not the entire app-journey suite; execution was on Windows x64.
