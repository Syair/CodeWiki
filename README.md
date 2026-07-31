# CodeWiki

CodeWiki generates and maintains a Notion-style wiki for a local codebase. It stores the wiki as MDX in the target repository, cites the code each page describes, and tracks when those citations become stale or broken as the code changes.

The goal is simple: let AI agents write more of the code without the human losing the mental model of the system.

## What CodeWiki Does

- Generates a page graph for a local git repository.
- Renders the pages in a docs-style reader with navigation, cross-links, code citations, and graph views.
- Stores pages as user-owned `.codewiki/*.mdx` files that can be committed with the repo.
- Tracks drift with per-reference hashes and `generated_at_sha` metadata.
- Regenerates stale pages through local coding-agent CLIs such as Claude Code or Codex, or an explicitly configured API Agent.
- Supports bottom-up expansion: select a concept, or ask through MCP, and CodeWiki can retrieve or generate a deeper page.
- Provides catch-up and review surfaces for changes made since the user's last reviewed commit.

By default CodeWiki delegates generation to an installed local Agent CLI on your `PATH`. It can also call DeepSeek after you save an API key in Model Setup or configure `DEEPSEEK_API_KEY`; that Agent sends only the tracked source windows it requests through CodeWiki's bounded read-only tools.

## Status

This is an early local-first developer tool, published on npm as [`@syair/codewiki`](https://www.npmjs.com/package/@syair/codewiki). Expect rough edges and breaking changes while it is pre-1.0.

## Quick Start

No install needed — point it at a repository:

```bash
npx @syair/codewiki /absolute/path/to/repo
```

This starts the app and opens it in your browser. See [Run As A Packaged App](#run-as-a-packaged-app) for flags, and [Quick Start From Source](#quick-start-from-source) if you are working from a checkout.

## Requirements

- Node.js 20 or newer
- pnpm
- A target codebase that is a git repository
- At least one supported local agent CLI on `PATH` for generation:
  - `claude` for Claude Code
  - `codex` for Codex
- Or a DeepSeek API key saved at `/wiki/models` or exposed to the server process as `DEEPSEEK_API_KEY`

CodeWiki can still open and read an existing wiki without an Agent, but generation and regeneration need one.

## Quick Start From Source

```bash
pnpm install
pnpm dev
```

Then open the URL printed by Next.js, usually:

```text
http://localhost:3000
```

On first access, CodeWiki registers the current working directory as the target project. To point the dev server at another repository:

```bash
CODEWIKI_TARGET=/absolute/path/to/repo pnpm dev
```

The app redirects `/` to the current wiki's Overview page when one exists, to the first page when a wiki exists, or to `/wiki/plan` to start generation.

### Configure DeepSeek

Open `/wiki/models`, enter the key under **DeepSeek API credential**, and choose **Save key**. CodeWiki stores it only for the current OS user in `~/secrets.json`, never in browser preferences or the documented repository. The file is created with restrictive permissions where the platform supports POSIX modes. Save, replace, and remove take effect immediately.

For environment-managed deployments, set `DEEPSEEK_API_KEY` before starting CodeWiki. Environment configuration is authoritative: Model Setup reports that source but cannot replace or remove it.

## Generate A Wiki

1. Start the app with `pnpm dev`.
2. Open `/wiki/plan`.
3. Choose an available agent.
4. Run the survey and outline pass.
5. Review the proposed page plan.
6. Approve the plan to generate MDX pages in `.codewiki/`.

The generated pages are ordinary files owned by the target repository. Commit them when you want the wiki to travel with the codebase.

To pilot grouped generation for compatible approved Pages from the same Planning slice, start with `CODEWIKI_GROUPED_GENERATION=1`. The lane groups at most three Pages per Agent call, validates and writes each Page independently, and falls back to single-Page retry for malformed output. It is off by default; omit the variable or set it to `0` to keep ordinary generation unchanged.

Approved Coverage batches automatically scout the next eligible slices while Page generation is running. Planning and generation share a per-project Agent capacity of three calls by default; set `CODEWIKI_AGENT_CONCURRENCY` to a positive integer to tune that bound. Scout-ahead results remain provisional until generation finishes, then CodeWiki rechecks them against live Coverage, the Routing map, source evidence, and active Planning decisions before warming the durable backlog.

For an established wiki, Plan first shows the evidence-validated proposal queue. Review presets of 8, 16, or 24 control only how many ready proposals enter review; they do not widen a scout prompt. If the queue is cold, the same action starts bounded foreground scouting, while stale or missing slices can refresh separately from a warm review.

## Run As A Packaged App

The distribution shim is:

```bash
npx @syair/codewiki /absolute/path/to/repo
```

Useful flags:

```bash
npx @syair/codewiki /absolute/path/to/repo --port 3010
npx @syair/codewiki /absolute/path/to/repo --no-open
```

`--no-open` is also implied by `CODEWIKI_NO_OPEN=1` and by headless Linux environments without a display server.

From a source checkout, build the standalone bundle first:

```bash
pnpm build:dist
node bin/codewiki.mjs /absolute/path/to/repo
```

## MCP Live Endpoint

CodeWiki also ships a stdio MCP server for agents that want to read the wiki — or write to it directly. Writing is **Direct authoring** (ADR-0027): the calling agent authors the page content itself and submits it via `save_page`; CodeWiki validates strictly (citations must resolve), stamps identity/provenance/drift hashes, and integrates the page. No generation Agent is spawned and no `CODEWIKI_AGENT` is needed.

```json
{
  "mcpServers": {
    "codewiki": {
      "command": "codewiki-mcp",
      "env": {
        "CODEWIKI_TARGET": "/absolute/path/to/repo",
        "CODEWIKI_WIKI_DIR": "/absolute/path/to/wiki"
      }
    }
  }
}
```

`CODEWIKI_WIKI_DIR` is optional. When omitted, the Live endpoint uses
`<CODEWIKI_TARGET>/.codewiki`. When supplied, it is the literal wiki directory
containing `index.json` and the Page files; both environment values must be
absolute paths. They form one process-level `WikiTarget`, so a per-tool `cwd`
cannot select a different source repository while the external wiki is bound.
Configure a separate `codewiki-mcp` server for each external source/wiki pair.

The MCP server exposes:

- Resources:
  - `codewiki://routing-map`
  - `codewiki://page/{slug}`
  - `codewiki://authoring-guide`
- Read tools:
  - `find_related`
  - `get_page`
  - `get_routing_map`
  - `get_source`
  - `get_authoring_guide`
  - `capability_search` — "does something already do X?" before writing new code
  - `check_coverage` — "is this concept already covered?" before authoring a page
  - `check_drift` — "which pages did my edits affect?" after changing code
- Write tool:
  - `save_page` — create or update a page you authored (references derived from `<Citation>` tags)

Set `CODEWIKI_MCP_READONLY=1` to omit the mutating `save_page` tool.

## Agent Skills

The package ships two portable skills (also in the repo under `skills/`):

```text
skills/codewiki-wiki/SKILL.md          — read the wiki; author genuine gaps via save_page
skills/codewiki-drift-repair/SKILL.md  — after editing code, repair the pages it made stale/broken
```

Install them into an agent that supports `SKILL.md` files. The drift-repair skill pairs with the optional `codewiki-drift-nudge` bin — a dependency-free reminder (never a gate: it always exits 0) you can wire into a git pre-commit or session-stop hook.

## Project Data

CodeWiki writes project-owned wiki artifacts into:

```text
.codewiki/
```

Important files include:

- `.codewiki/*.mdx` - generated wiki pages
- `.codewiki/index.json` - the routing map and reverse index
- `.codewiki/.survey.md` - survey output from the generation flow

Per-user machine-local state lives under:

```text
~/.codewiki/
```

That includes the project registry, current project selection, catch-up review baseline, reviewed page ids, and live server discovery data.

## Development

```bash
pnpm dev          # Start the Next.js dev server
pnpm verify       # Lint + typecheck + Vitest — what CI gates on
pnpm test         # Run Vitest
pnpm test:watch   # Run Vitest in watch mode
pnpm test:e2e     # Run the Playwright journeys + axe scan
pnpm test:e2e:install # One-time: download the Chromium Playwright drives
pnpm lint         # Run ESLint
pnpm typecheck    # Run the native TypeScript 7 compiler
pnpm typecheck:compat # Run the TypeScript 6 compatibility compiler
pnpm build        # Build the Next.js app
pnpm build:mcp    # Build the MCP server bundle
pnpm build:dist   # Build the publishable standalone app + MCP bundle
```

`pnpm verify` is the whole gate in one command. None of these scripts install
anything on your behalf — `verifyDepsBeforeRun` is off (see the note in
`pnpm-workspace.yaml`), because with a hoisted `node_modules` pnpm's up-to-date
check drifts permanently and would otherwise reinstall, or refuse to run, before
a check you asked for. After pulling, run `pnpm install` yourself.

TypeScript 7 handles standalone project checks. TypeScript 6 remains installed
side-by-side for Next.js and ESLint integrations that still use the compiler API.

The app is built with Next.js App Router, React, TypeScript, Tailwind CSS, MDX, Shiki, tree-sitter, Sigma, graphology, and the Model Context Protocol SDK.

## Repository Layout

```text
bin/                  CLI shims for the app and MCP server
docs/adr/             Architectural decision records
scripts/              Build and validation scripts
skills/               Agent skill for reading CodeWiki wikis
src/app/              Next.js routes and API endpoints
src/components/       Reader, planning, graph, and UI components
src/lib/agents/       Local agent detection and invocation
src/lib/catchup/      Catch-up and review queue logic
src/lib/drift/        Citation resolution and drift detection
src/lib/mcp/          MCP server and operations
src/lib/projects/     Local project registry
src/lib/wiki/         Wiki generation, reading, indexing, expansion, and validation
```

## License

Apache-2.0. See [LICENSE](LICENSE).
