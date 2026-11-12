# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# CodeWiki

Next.js web app + CLI + MCP server that generates and maintains a citation-backed MDX wiki for a local codebase, with per-symbol drift detection so Pages can be repaired as the code changes. Published to npm as `@syair/codewiki` (prebuilt standalone dist, ADR-0008).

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
pnpm bench --set blessed # The baseline run — writes committed results under bench/results/
pnpm bench:seed --case ID --agent claude --model opus --effort max --runs 3   # Gold candidates; see bench/ANNOTATING.md
pnpm bench:trace <runA> [runB]   # Inspect one run's per-trial traces, or compare two case by case (COD-209)
pnpm bench:impact --repeat 3     # Replay bench/impact-cases.yaml under each impact policy, no Agent call (COD-210)
pnpm bench:dependencies --repo PATH   # Detect external dependencies in one checkout, no Agent call; without --repo, score bench/dependency-cases.yaml
pnpm bench:analyze-routing       # Ask-routing analysis over committed runs (ADR-0069)
pnpm bench:analyze-ask-default   # Ask default-configuration analysis over committed runs
```

Run `pnpm test:e2e` for UI or route changes. CI (`.github/workflows/ci.yml`) runs lint/typecheck/test on Ubuntu **and Windows** — path, line-ending, and case-sensitivity bugs are real here; use `node:path` helpers and never assume `/` separators or LF.

### Test layout

Vitest config uses explicit include globs split **by extension**, with tests co-located next to source:

- `*.test.ts` in `src/**`, `scripts/**` or `bin/**` → node environment
- `*.test.tsx` in `src/**` → jsdom environment (setup: `src/test/setup-dom.ts`)

A test outside those patterns is silently never collected — name component tests `.test.tsx` and keep tests next to the file they cover.

E2E specs (`e2e/`) run serially (one worker, one dev server on port 3210) against the checked-in `.codewiki/` wiki as fixture. Keep them content-agnostic: address pages by role/position, never by title.

## Architecture

The core domain: a **Page** is a user-owned MDX file with frontmatter (immutable `id`, `references`, `capabilities`, drift hashes) living in a **wiki dir** (default `<target>/.codewiki`). Every read/write resolves a **WikiTarget** — the (source root, wiki dir) pair — via one of two adapters: the app adapter (`resolveAppWikiTarget`, honors the multi-project registry) or the agent adapter (`resolveAgentWikiTarget`, driven by `CODEWIKI_TARGET`/`CODEWIKI_WIKI_DIR` env). The Pages are the source of truth; `.codewiki/index.json` (the **Routing map**) is a derived, rebuildable cache.

- `src/app/(app)/wiki/` — reader routes: `[slug]` (pages), `ask`, `plan`, `coverage`, `drift`, `graph`, `consolidate`, `models`, `workspace`.
- `src/app/api/` — operation endpoints the UI calls: `generate`, `ask`, `outline` (planning/approval), `drift`, `refresh`, `repair`, `consolidate`, `categorize`, `coverage-map`, `find-related`, `search-body`, `search-index`, `revalidate`, `agents`, `source`, `projects`, `workspaces`, etc.
- `src/lib/` is layered into folders, and each imports only from the ones below it (`LAYERS` in `eslint.config.mjs`, enforced by `import/no-restricted-paths`; tests are exempt). Lowest first: `util`, `fs`, `git`, `http`, `projects` → `code` → `source` → `credentials` (which reads only the two Agent/decision catalogs) → `agents`/`decisions` → `runs` → `wiki/page` → `wiki/store` → `wiki/placement` → `drift` → `wiki/{code-graph,publication}` → `wiki/{search,reader,coverage,freshness}` → `wiki/workspace` → `evidence` → `wiki/generation` → `wiki/{refresh,categories}` → `wiki/planning` → `wiki/consolidation` → `wiki/operations` → `wiki/ask`, with `mcp`, `bench`, `cli`, `app` and `components` on top. A declaration two folders share moves down to the lower one; no file sits directly in `src/lib/wiki/`.
- `src/lib/code/` — the language kernel: `web-tree-sitter` WASM grammars (`grammars.mjs`, `treesitter.ts`), the symbol index, per-symbol hashes, and `graph/` (import graph, Louvain clustering, cycles). The grammars are loaded via `fs` at runtime, so file tracing cannot find them: `next.config.ts` keeps `web-tree-sitter` external to the server bundle and force-includes the WASM for every route under one `"*"` key in `outputFileTracingIncludes`, so a new route needs no config change (`scripts/tracing-includes.test.ts` fails if a route that reaches `treesitter.ts` stops being covered).
- `src/lib/drift/` — the drift engine: Reference resolution and drift detection via per-symbol hashes (ADR-0002) — capture, check, classify, baseline, repair and the sweep cache.
- `src/lib/wiki/` — the core, one folder per concern: `page/` (Page format and model: frontmatter, schema, MDX compile, validation), `store/` (wiki dir, WikiTarget, write lock, Routing map, CrossLinks), `placement/` (Evidence placement, Wiki policy), `publication/` (every Page write, ADR-0047), `freshness/` (Lag, the Freshness verdict, sweeps), `generation/`, `refresh/`, `planning/` (Outline, scouts, and the Area bootstrap from import-graph clusters, ADR-0022), `categories/`, `consolidation/`, `search/` (capability, body and related-Page search), `reader/`, `coverage/`, `code-graph/` (import-graph acquisition for the wiki), `operations/` (the transport-neutral ops the Live endpoint and CLI share) and `ask/`. `freshness/impact.ts` plans which Pages a revision range affects under a versioned policy (ADR-0068): direct hits by drift verdict, dependents through import edges listed for review, with a conservative fallback; `codewiki sweep --since <rev>` scopes a sweep to it. `ask/ask-routing.ts` sends a locate question asked of the frozen DeepSeek configuration to V4-Flash with thinking off plus an EvidencePack, with one bounded fallback on failure or a failed grounding check (ADR-0069; `CODEWIKI_ASK_ROUTING=off` disables it).
- `src/lib/agents/` — the **Agent** abstraction (ADR-0006/0042): detection and invocation of local CLI agents (`claude`, `codex`) plus the DeepSeek API agent with bounded read-only repository tools and a per-invocation repository-access policy (`none`/`scoped`/`full`, ADR-0043). API Agents run on the provider-neutral native runtime in `runtime/` (ADR-0066): it owns the tool loop, budgets (`NativeRuntimePolicy`), retries and trace; a `ModelAdapter` such as `createDeepSeekModel` only translates the wire format. A JSON pass's Zod schema also reaches a CLI through its own structured-output flag (`claude --json-schema`, `codex exec --output-schema`), converted per CLI dialect in `structured-output.ts`; Zod stays the authority and anything unsupported keeps the prompt contract (ADR-0070, `CODEWIKI_STRUCTURED_OUTPUT=off` disables it).
- `src/lib/evidence/` — the **EvidencePack** (ADR-0067): deterministic, token-budgeted, explainable evidence selection behind a retriever seam (`retrieval.ts`: `hybrid` by default, with `lexical` as its fallback, COD-207), pre-loaded into Ask's prompt under `pnpm bench --evidence`.
- `src/lib/mcp/` — the stdio MCP server (**Live endpoint**, ADR-0020): read ops (routing map, pages, source, coverage, drift, dedup/capability search, `search_wiki`, `find_related`, `get_code_graph`/`get_file_imports`, `get_authoring_guide`) and validated writes (`save_page` Direct authoring, `revalidate_page`, `repair_crosslink`). Bundled by `scripts/build-mcp.mjs` (esbuild) into the published package.
- `src/cli/` — the headless CLI (`codewiki status`, `sweep`, `index`, `pr`, `pr-body`, `revalidate`; design P6, ADR-0059:102), bundled by `scripts/build-cli.mjs` into `dist/cli/cli.mjs` and dispatched by `bin/codewiki.mjs` when its first argument is a reserved command name (`bin/cli-commands.mjs`). Resolves its WikiTarget through the agent adapter, never the registry.
- `src/lib/projects/` — machine-local project registry under `~/.codewiki/` (not part of any project wiki), and the **Workspaces** beside it: named groups of registered projects (`workspaces.ts`, ADR-0071). `src/lib/wiki/workspace/` reads a workspace's members side by side: each member's Trunk basis and checkout, and one search across their wikis, grouped by member and never merged. App only; the Live endpoint and CLI never read it.
- `bin/` — thin shims for the three published binaries (`codewiki`, `codewiki-mcp`, `codewiki-drift-nudge`); must keep LF line endings (`pnpm check:bin-eol`).
- `skills/` — portable SKILL.md files shipped in the npm package for consuming agents.
- `.codewiki/` — this repo's own dogfooded wiki; also the e2e fixture. Regenerated artifacts, not hand-edited docs.

## Conventions

- **Read `CONTEXT.md` first** — it is the project glossary. Use its canonical vocabulary (Page, Reference, Drift, Coverage, Area, Category, Routing map, Live endpoint, WikiTarget, Agent, …) in code, comments, issues, and PRs, and avoid the synonyms each entry lists under "_Avoid_". "Agent" is the repository-aware execution boundary, never a synonym for the model.
- **`docs/adr/`** holds the architectural decisions (0001–0071). Read the ADRs touching your area before changing it; if a change contradicts one, surface the conflict explicitly instead of silently overriding.
- Comments in this codebase carry rationale and constraints (often citing ADRs), not narration — match that style.
- The MDX component vocabulary (`<Citation>`, `<CrossLink>`, `<Mermaid>`, …) is intentionally small; adding a component is an ADR-level decision (ADR-0004/0033).
- CodeWiki stamps page identity, provenance, and drift evidence itself — never take `id`, `generated_at_sha`, or drift hashes from an agent/caller.

## Agent skills

### Issue tracker

Issues for CodeWiki are tracked in Linear (team `CodeWiki`) via the `linear-codeWiki` MCP server — not GitHub. See `docs/agents/issue-tracker.md`.

### Triage labels

Single-context repo using the canonical triage label vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout — `CONTEXT.md` and `docs/adr/` live at the repo root. See `docs/agents/domain.md`.
