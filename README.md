# CodeWiki

CodeWiki generates and maintains a Notion-style wiki for a local codebase. It stores the wiki as MDX in the target repository, cites the code each page describes, and tracks when those citations become stale or broken as the code changes.

The goal is simple: let AI agents write more of the code without the human losing the mental model of the system.

## What CodeWiki Does

- Generates a page graph for a local git repository.
- Renders the pages in a docs-style reader with navigation, cross-links, code citations, and graph views.
- Stores pages as user-owned `.codewiki/*.mdx` files that can be committed with the repo.
- Tracks drift with per-reference hashes and `generated_at_sha` metadata.
- Regenerates stale pages through local coding-agent CLIs such as Claude Code or Codex.
- Supports bottom-up expansion: select a concept, or ask through MCP, and CodeWiki can retrieve or generate a deeper page.
- Provides catch-up and review surfaces for changes made since the user's last reviewed commit.

CodeWiki does not call an LLM provider directly. It delegates generation to an installed local agent CLI on your `PATH`.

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

CodeWiki can still open and read an existing wiki without an agent, but generation and regeneration need one.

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

## CodeWiki Cloud Tracer

Cloud is optional. Signed-out and offline local reading, generation, Drift, Coverage, and MCP behavior do not require Cloud configuration.

The first hosted tracer uses Supabase Auth and Postgres with row-level security. To run it locally, start Docker Desktop and then:

```bash
pnpm cloud:start
pnpm exec supabase status
```

Use the reported API URL and **Publishable** key—not the Secret or service-role key—when starting CodeWiki:

```bash
CODEWIKI_CLOUD_URL=http://127.0.0.1:54321 \
CODEWIKI_CLOUD_PUBLISHABLE_KEY=sb_publishable_... \
pnpm dev
```

Open `/cloud`, create or sign in to an account, bind the current local project to a personal Cloud project, and explicitly publish one validated Page. The local registry stores only the stable Cloud project id alongside the existing independent source-root and wiki-dir fields; absolute paths are not uploaded. The private hosted link requires the project owner's authenticated session.

Useful development commands:

```bash
pnpm cloud:reset  # recreate the local database from committed migrations
pnpm cloud:stop   # stop local Supabase containers and retain their volume
```

The committed schema is under `supabase/`. Production deployment requires a separately provisioned Supabase project with the same migrations and Auth redirect configuration.

## Generate A Wiki

1. Start the app with `pnpm dev`.
2. Open `/wiki/plan`.
3. Choose an available agent.
4. Run the survey and outline pass.
5. Review the proposed page plan.
6. Approve the plan to generate MDX pages in `.codewiki/`.

The generated pages are ordinary files owned by the target repository. Commit them when you want the wiki to travel with the codebase.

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
        "CODEWIKI_TARGET": "/absolute/path/to/repo"
      }
    }
  }
}
```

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

When a local target is opted into Cloud, the registry also stores its stable Cloud project id. Source-root and wiki-dir paths remain machine-local and independent.

## Development

```bash
pnpm dev          # Start the Next.js dev server
pnpm test         # Run Vitest
pnpm test:watch   # Run Vitest in watch mode
pnpm lint         # Run ESLint
pnpm build        # Build the Next.js app
pnpm build:mcp    # Build the MCP server bundle
pnpm build:dist   # Build the publishable standalone app + MCP bundle
pnpm cloud:start  # Start local Supabase Auth/Postgres
pnpm cloud:reset  # Reapply Cloud migrations to the local stack
pnpm cloud:stop   # Stop the local Supabase stack
```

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
