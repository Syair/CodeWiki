# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# CodeWiki

Next.js web app + CLI + MCP server that generates and maintains a citation-backed MDX wiki for a local codebase, with per-symbol drift detection so Pages can be repaired as the code changes. Published to npm as `@syair/codewiki` (prebuilt standalone dist).

## Commands

Package manager is pnpm (`packageManager: pnpm@11.13.1`, requires Node >=22 for development; the published CLI supports Node >=20.9).

```bash
pnpm install             # Run after pulling; no command installs deps implicitly
pnpm dev                 # Dev server (documents this repo itself by default)
CODEWIKI_TARGET=/abs/path pnpm dev   # Document another repository
pnpm lint                # ESLint
pnpm typecheck           # Native TypeScript compiler (tsc)
pnpm typecheck:compat    # TypeScript 6 compatibility check (tsc6)
pnpm test                # Vitest suite
pnpm test src/lib/code/hash.test.ts    # Single test file
pnpm test:watch          # Vitest watch mode
pnpm verify              # lint + typecheck + test — run before opening a PR
pnpm test:e2e            # Playwright journeys + axe accessibility scan
pnpm test:e2e:install    # One-time Chromium install (--with-deps)
pnpm test:e2e e2e/reader.spec.ts       # Single e2e spec
pnpm build:dist          # Publishable app + CLI + MCP bundles (what prepack runs)
pnpm mcp:dev             # Build the MCP bundle and run it (scripts/mcp-dev.mjs; tsx-from-source breaks the compile gate)
pnpm bench --set smoke   # Agent benchmark against gold evidence (COD-205); see bench/README.md
pnpm bench --set blessed # The baseline run — writes committed results under bench/results/; finished studies: bench/DECISIONS.md
pnpm bench:seed --case ID --agent claude --model opus --effort max --runs 3   # Gold candidates; see bench/ANNOTATING.md
pnpm bench:trace <runA> [runB]   # Inspect one run's per-trial traces, or compare two case by case (COD-209)
pnpm bench:impact --repeat 3     # Replay bench/impact-cases.yaml under each impact policy, no Agent call (COD-210)
```

Run `pnpm test:e2e` for UI or route changes. CI (`.github/workflows/ci.yml`) runs lint/typecheck/test on Ubuntu **and Windows** — path, line-ending, and case-sensitivity bugs are real here; use `node:path` helpers and never assume `/` separators or LF.

### Test layout

Vitest config uses explicit include globs split **by extension**, with tests co-located next to source:

- `*.test.ts` in `src/**`, `scripts/**` or `bin/**` → node environment
- `*.test.tsx` in `src/**` → jsdom environment (setup: `src/test/setup-dom.ts`)

A test outside those patterns is silently never collected — name component tests `.test.tsx` and keep tests next to the file they cover.

E2E specs (`e2e/`) run serially (one worker, one dev server on port 3210) against the checked-in `.codewiki/` wiki as fixture. Keep them content-agnostic: address pages by role/position, never by title.

Playwright sets `CODEWIKI_TEST_STATE_DIR` to an absolute scratch directory for the server, workers, and their children. Windows overrides require a drive-qualified path or a UNC share. This test-only override redirects machine-local CodeWiki state and skips the legacy credential file. Git and Playwright keep their normal home paths. With `CODEWIKI_TEST_STATE_TRACK_USERS=1`, a process registers on its first state access. The server launcher registers before starting Next. The runner cleans up idle profiles on exit and at startup, after the recorded processes have exited.

The launcher also sets `CODEWIKI_E2E=1`, the opt-in for the e2e profile's model endpoint (`src/lib/agents/test-endpoint.ts`, COD-312). A spec can write `test-model-endpoints.json` into the test state directory to point the DeepSeek API Agent at a loopback stub with a `codewiki-e2e-` key, and no real credential is read. Only `next dev` honours it, and only with both variables set. Setting `CODEWIKI_TEST_STATE_DIR` by hand for `pnpm dev` does not enable it. `next build` and the CLI and MCP bundles define `__CODEWIKI_TEST_ENDPOINTS__` false, so the seam compiles away (`scripts/model-endpoint-standalone.test.ts`).

## Architecture

The core domain: a **Page** is a user-owned MDX file with frontmatter (immutable `id`, `references`, `capabilities`, drift hashes) living in a **wiki dir** (default `<target>/.codewiki`). Every read/write resolves a **WikiTarget** — the (source root, wiki dir) pair — via one of two adapters: the app adapter (`resolveAppWikiTarget`, honors the multi-project registry) or the agent adapter (`resolveAgentWikiTarget`, driven by `CODEWIKI_TARGET`/`CODEWIKI_WIKI_DIR` env; beside them, `CODEWIKI_WORKSPACE_DIR` points the Live endpoint and CLI at one Workspace save location's `workspace-map.json`, `resolveAgentWorkspaceDir`). The Pages are the source of truth; `.codewiki/index.json` (the **Routing map**) is a derived, rebuildable cache.

- `src/app/(app)/wiki/` — reader routes: `[slug]` (pages), `ask`, `plan`, `coverage`, `drift`, `graph`, `consolidate`, `models`, `workspace`.
- `src/app/api/` — operation endpoints the UI calls: `generate`, `ask`, `outline` (planning/approval), `drift`, `refresh`, `repair`, `consolidate`, `categorize`, `coverage-map`, `find-related`, `search-body`, `search-index`, `revalidate`, `agents`, `source`, `projects`, `workspaces`, etc.
- `src/lib/` is layered into folders, and each imports only from the ones below it (`LAYERS` in `eslint.config.mjs`, enforced by `import/no-restricted-paths`; tests are exempt). Lowest first: `util`, `fs`, `git`, `http`, `projects` → `code` → `source` → `credentials` (which reads only the two Agent/decision catalogs) → `agents`/`decisions` → `runs` → `wiki/page` → `wiki/store` → `wiki/feature-map` → `wiki/placement` → `drift` → `wiki/{code-graph,publication}` → `wiki/map-integrator` → `wiki/{search,reader,coverage,freshness}` → `wiki/workspace` → `evidence` → `wiki/generation` → `wiki/{refresh,categories}` → `wiki/map-generation` → `wiki/planning` → `wiki/consolidation` → `wiki/operations` → `wiki/ask`, with `mcp`, `bench`, `cli`, `app` and `components` on top. A declaration two folders share moves down to the lower one; no file sits directly in `src/lib/wiki/`.
- `src/lib/code/` — the language kernel: `web-tree-sitter` WASM grammars (`grammars.mjs`, `treesitter.ts`), the symbol index, per-symbol hashes, and `graph/` (import graph, Louvain clustering, cycles). The grammars are loaded via `fs` at runtime, so file tracing cannot find them: `next.config.ts` keeps `web-tree-sitter` external to the server bundle and force-includes the WASM for every route under one `"*"` key in `outputFileTracingIncludes`, so a new route needs no config change (`scripts/tracing-includes.test.ts` fails if a route that reaches `treesitter.ts` stops being covered).
- `src/lib/drift/` — the drift engine: Reference resolution and drift detection via per-symbol hashes — capture, check, classify, baseline, repair and the sweep cache.
- `src/lib/wiki/` — the core, one folder per concern: `page/` (Page format and model: frontmatter, schema, MDX compile, validation), `store/` (wiki dir, WikiTarget, write lock, Routing map, CrossLinks), `feature-map/` (the Feature map's file format, its ids and its read-only loader), `placement/` (Evidence placement, Wiki policy), `publication/` (every Page write), `map-integrator/` (every Feature map write: the draft, the revision guard, minted ids, captured Map evidence), `map-generation/` (the Map proposal: budgeted evidence, the Agent's proposal, its review, and the run that bootstrap and Discovery's Feature map target share), `freshness/` (Lag, the Freshness verdict, sweeps), `generation/`, `refresh/`, `planning/` (Outline, scouts, and the Area bootstrap from import-graph clusters), `categories/`, `consolidation/`, `search/` (capability, body and related-Page search), `reader/`, `coverage/`, `code-graph/` (import-graph acquisition for the wiki), `operations/` (the transport-neutral ops the Live endpoint and CLI share) and `ask/`. `freshness/impact.ts` plans which Pages a revision range affects under a versioned policy: direct hits by drift verdict, dependents through import edges listed for review, with a conservative fallback; `codewiki sweep --since <rev>` scopes a sweep to it.
- `src/lib/agents/` — the **Agent** abstraction: detection and invocation of local CLI agents (`claude`, `codex`) plus the DeepSeek API agent with bounded read-only repository tools and a per-invocation repository-access policy (`none`/`scoped`/`full`). API Agents run on the provider-neutral native runtime in `runtime/`: it owns the tool loop, budgets (`NativeRuntimePolicy`), retries and trace; a `ModelAdapter` such as `createDeepSeekModel` only translates the wire format. A JSON pass's Zod schema also reaches a CLI through its own structured-output flag (`claude --json-schema`, `codex exec --output-schema`), converted per CLI dialect in `structured-output.ts`; Zod stays the authority and anything unsupported keeps the prompt contract (`CODEWIKI_STRUCTURED_OUTPUT=off` disables it).
- `src/lib/evidence/` — the **EvidencePack**: deterministic, token-budgeted, explainable evidence selection behind a retriever seam (`retrieval.ts`: `hybrid` by default, with `lexical` as its fallback, COD-207), pre-loaded into Ask's prompt under `pnpm bench --evidence`.
- `src/lib/mcp/` — the stdio MCP server (**Live endpoint**): read ops (routing map, pages, source, coverage, drift, dedup/capability search, `search_wiki`, `find_related`, `get_code_graph`/`get_file_imports`, `get_authoring_guide`) and validated writes (`save_page` Direct authoring, `revalidate_page`, `repair_crosslink`). Bundled by `scripts/build-mcp.mjs` (esbuild) into the published package.
- `src/cli/` — the headless CLI (`codewiki status`, `sweep`, `index`, `pr`, `pr-body`, `revalidate`, `project-id`, `feature-map`, `workspace-map`, `workspace-impact`; design P6), bundled by `scripts/build-cli.mjs` into `dist/cli/cli.mjs` and dispatched by `bin/codewiki.mjs` when its first argument is a reserved command name (`bin/cli-commands.mjs`). The agent adapter selects the project WikiTarget or Workspace save location. The shared Workspace impact operation verifies that explicit location against the local registry and resolves its members.
- `src/lib/projects/` — machine-local project registry under `~/.codewiki/` (not part of any project wiki), and the **Workspaces** beside it: named groups of registered projects (`workspaces.ts`). `src/lib/wiki/workspace/` reads a workspace's members side by side: each member's Trunk basis and checkout, one search across their wikis, grouped by member and never merged, and one Feature map of every member's Features (`workspace-map.ts`), derived on each request and stored nowhere. App only; the Live endpoint and CLI never read it. What crosses members is stored in the Workspace's `workspace-map.json` (v4: Externals, Connections and cross-member Hand-overs): a Hand-over to another member's Feature is written there, never to a member's `feature-map.json` — the Map integrator, which sits below `wiki/workspace`, takes a `CrossMemberHandOverStore` from its caller (the app's `appHandOverStore` in `hand-over-routing.ts`, the Live endpoint's/CLI's `agentHandOverStore` at `CODEWIKI_WORKSPACE_DIR`), and readers lay the stored ones over the member's map (`cross-member-hand-overs.ts`); `hand-over-move.ts` moves the ones older member maps still hold (COD-291).
- `bin/` — thin shims for the three published binaries (`codewiki`, `codewiki-mcp`, `codewiki-drift-nudge`); must keep LF line endings (`pnpm check:bin-eol`).
- `skills/` — portable SKILL.md files shipped in the npm package for consuming agents.
- `.codewiki/` — this repo's own dogfooded wiki; also the e2e fixture. Regenerated artifacts, not hand-edited docs.

## Conventions

- **Read `CONTEXT.md` first** — it is the project glossary. Use its canonical vocabulary (Page, Reference, Drift, Coverage, Area, Category, Routing map, Live endpoint, WikiTarget, Agent, …) in code, comments, issues, and PRs, and avoid the synonyms each entry lists under "_Avoid_". "Agent" is the repository-aware execution boundary, never a synonym for the model.
- **The wiki in `.codewiki/` is the design record.** Read the Pages covering your area before changing it (the Live endpoint's `search_wiki`/`get_page`, or the files directly); if a change contradicts what a Page says, surface the conflict explicitly instead of silently overriding.
- Comments in this codebase carry rationale and constraints, not narration — match that style.
- The MDX component vocabulary (`<Citation>`, `<CrossLink>`, `<Mermaid>`, …) is intentionally small; adding a component is a deliberate design decision, not a drive-by.
- CodeWiki stamps page identity, provenance, and drift evidence itself — never take `id`, `generated_at_sha`, or drift hashes from an agent/caller.

## Agent skills

### Issue tracker

Issues for CodeWiki are tracked in Linear (team `CodeWiki`) via the `linear-codeWiki` MCP server — not GitHub.

### Triage labels

Single-context repo using the canonical triage label vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`).
