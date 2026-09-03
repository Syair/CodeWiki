<div align="center">
  <img src="https://raw.githubusercontent.com/Syair/CodeWiki/main/public/logo.svg" alt="CodeWiki logo" width="96" />
  <h1>CodeWiki</h1>
  <p><strong>Keep the mental model of your codebase as AI agents keep changing it.</strong></p>
  <p>A local-first, citation-backed wiki for understanding how a codebase actually works.</p>
  <p>
    <a href="https://www.npmjs.com/package/@syair/codewiki"><img src="https://img.shields.io/npm/v/%40syair%2Fcodewiki?logo=npm&label=npm" alt="npm version" /></a>
    <a href="https://github.com/Syair/CodeWiki/actions/workflows/ci.yml"><img src="https://github.com/Syair/CodeWiki/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status" /></a>
    <a href="https://github.com/Syair/CodeWiki/blob/main/LICENSE"><img src="https://img.shields.io/github/license/Syair/CodeWiki" alt="Apache-2.0 license" /></a>
  </p>
</div>

<p align="center">
  <a href="#about">About</a> ·
  <a href="#features">Features</a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#mcp">MCP</a> ·
  <a href="#development">Development</a> ·
  <a href="#contributing">Contributing</a>
</p>

## About

AI-generated code changes faster than most teams can keep their documentation accurate. CodeWiki turns a local Git repository into a navigable, Notion-style wiki that explains the system rather than mirroring its folders.

Every Page is stored as user-owned MDX and points back to the code it describes through symbol- or line-level References. When the code changes, CodeWiki detects Drift so the wiki can be repaired instead of silently becoming misleading.

The goal is simple: **let AI agents write more of the code without the human losing the mental model of the system.**

> **Project status:** CodeWiki is pre-1.0 and actively evolving. It is published on npm as [`@syair/codewiki`](https://www.npmjs.com/package/@syair/codewiki), so expect rough edges and occasional breaking changes.

## Features

| Capability | What it provides |
| --- | --- |
| **System-level Pages** | Flows, Overviews, Modules, and Glossary Pages that describe behavior and architecture, not just exported symbols. |
| **Citation-backed knowledge** | References resolve to current source windows, with code peek, line anchors, and reverse lookup from code to Pages. |
| **Drift-aware maintenance** | Fresh, Stale, and Broken states show whether a Page still matches the code; Lag shows how much relevant trunk history has moved on. |
| **Coverage-driven planning** | Coverage classifies files as Unmapped, Mapped, or Documented and ranks the next gaps to explain. |
| **Human-gated generation** | Survey and Planning propose Pages first; you review the proposal queue before generation runs. |
| **Local-first Agent support** | Use installed Claude Code or Codex CLIs, or configure the optional DeepSeek API Agent. |
| **Reader and graph views** | Navigate a docs-style reader, cross-links, search, a knowledge graph, and a file-centric Coverage map. |
| **MCP and portable skills** | Let coding Agents read the wiki, find reusable capabilities, check Drift, and author validated Pages directly. |

## How it works

```mermaid
flowchart LR
  repo["Local Git repository"] --> structure["Areas + Coverage"]
  structure --> planning["Survey / Planning"]
  planning --> review["Human review"]
  review --> pages["MDX Pages + routing map"]
  pages --> reader["Reader + graph"]
  pages --> agents["MCP + Agent skills"]
  repo --> drift["Drift detection"]
  pages --> drift
  drift --> repair["Refresh or regenerate"]
```

## Getting started

### Requirements

- Node.js 20.9 or newer for the packaged CLI.
- Node.js 22 or newer is recommended for source development with the repository's pnpm toolchain.
- A target codebase that is a Git repository.
- One of the following for generation:
  - `claude` or `codex` installed and available on `PATH`.
  - A DeepSeek API key saved in Model Setup or exposed as `DEEPSEEK_API_KEY`.

### Run the packaged app

No global install is required:

```bash
npx @syair/codewiki /absolute/path/to/repo
```

CodeWiki starts a local server, selects the target project, and opens the app in your browser. Useful options:

```bash
npx @syair/codewiki /absolute/path/to/repo --port 3010
npx @syair/codewiki /absolute/path/to/repo --no-open
```

### Generate a wiki

1. Open `/wiki/plan`.
2. Choose an available Agent. Configure one at `/wiki/models` if needed.
3. Run the planning flow for the repository.
4. Review the proposed Pages and approve the batch you want to generate.
5. Open the reader and follow References back into the source.

Generated Pages are ordinary MDX files in the selected wiki directory. Commit them when you want the wiki to travel with the project.

### Run from source

```bash
pnpm install
pnpm dev
```

Then open the URL printed by Next.js, usually `http://localhost:3000`.

To document another repository from a source checkout:

```bash
CODEWIKI_TARGET=/absolute/path/to/repo pnpm dev
```

On PowerShell:

```powershell
$env:CODEWIKI_TARGET = "C:\path\to\repo"
pnpm dev
```

## Usage

| Surface | Purpose |
| --- | --- |
| `/wiki/<page>` | Read Pages, follow cross-links, and open cited source windows. |
| `/wiki/plan` | Review Coverage-driven proposals and approve generation. |
| `/wiki/coverage` | See Documented, Mapped, and Unmapped files and the ranked Gap list. |
| `/wiki/coverage/map` | Explore Coverage as a file-centric graph. |
| `/wiki/drift` | Find Pages whose References are Stale or Broken and choose a repair path. |
| `/wiki/graph` | Explore the page-centric knowledge graph. |
| `/wiki/models` | Inspect local Agents and configure the optional DeepSeek credential. |

## Agents and models

CodeWiki separates the repository-aware **Agent** from the model it uses:

| Agent | Setup | Best for |
| --- | --- | --- |
| Claude Code | Install `claude` and make it available on `PATH`. | Local survey, planning, generation, and repair. |
| Codex CLI | Install `codex` and make it available on `PATH`. | Local survey, planning, generation, and repair. |
| DeepSeek API Agent | Save a key in `/wiki/models` or set `DEEPSEEK_API_KEY`. | API-backed generation through bounded repository tools. |

CLI Agents run locally against the target repository. API Agents receive only the repository evidence requested through CodeWiki's bounded read-only tools.

## MCP

CodeWiki ships a stdio MCP server so coding Agents can use the wiki while working in a repository.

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

`CODEWIKI_WIKI_DIR` is optional. When omitted, CodeWiki uses `<CODEWIKI_TARGET>/.codewiki`. Both values must be absolute paths and identify one source-root/wiki-dir pair; configure a separate MCP server for each pair.

The endpoint provides read operations such as:

- `get_routing_map`, `get_page`, and `get_source`
- `find_related`, `search_wiki`, and `capability_search`
- `get_code_graph` and `get_file_imports` (the import graph: load-bearing files, cycles, and one file's importers/imports joined to the pages citing them)
- `get_coverage`, `check_dedup`, and `check_drift`
- `get_authoring_guide`

It also provides validated write operations:

- `save_page` for Direct authoring by the calling Agent
- `revalidate_page` for explicitly re-asserting an unchanged Page
- `repair_crosslink` for re-pointing or unwrapping one dangling CrossLink

The calling Agent authors the Page body; CodeWiki validates that References resolve, stamps identity and Drift evidence, and prevents duplicate authoring. Set `CODEWIKI_MCP_READONLY=1` to expose only the read surface.

## Agent skills

The package includes two portable `SKILL.md` files for Agents that support skills:

```text
skills/codewiki-wiki/SKILL.md          # Read the wiki and author genuine gaps
skills/codewiki-drift-repair/SKILL.md  # Repair Pages made stale by code changes
```

Install them into your coding Agent's skills directory. The drift-repair skill is designed to run at the end of a work session, with the authoritative catch-up happening in the post-merge sweep on trunk, since freshness anchors can only be captured there (ADR-0040).

## Generated data

CodeWiki writes wiki artifacts into the configured wiki directory. This repository includes its own dogfooded example under `.codewiki/`:

```text
.codewiki/
├── *.mdx       # Pages
├── index.json  # Derived routing map and reverse index
└── .survey.md  # Survey output, when generated
```

Machine-local project selection and review state live under `~/.codewiki/` and are not part of the project wiki.

## Development

```bash
pnpm dev                 # Start the Next.js development server
pnpm lint                # Run ESLint
pnpm typecheck           # Run the native TypeScript compiler
pnpm typecheck:compat    # Run the TypeScript 6 compatibility check
pnpm test                # Run the Vitest suite
pnpm test:watch          # Run Vitest in watch mode
pnpm test:e2e            # Run Playwright journeys and the accessibility scan
pnpm test:e2e:install    # Install Chromium and its system dependencies once
pnpm build               # Build the Next.js app
pnpm build:mcp           # Build the MCP server bundle
pnpm build:dist          # Build the publishable app and MCP bundles
pnpm verify               # Lint + typecheck + unit tests
```

CI runs the unit checks on Ubuntu and Windows, browser checks on Linux, and a publishable distribution build. These commands do not install dependencies automatically; run `pnpm install` after pulling changes.

## Tech stack

- Next.js App Router and React
- TypeScript and Tailwind CSS
- MDX, Shiki, and tree-sitter for cited, readable source documentation
- Sigma and graphology for graph views
- Model Context Protocol SDK for Agent access
- Vitest, Playwright, and axe for validation

## Repository layout

```text
bin/                  CLI, MCP, and drift-nudge shims
docs/adr/             Architectural decision records
scripts/              Build and validation scripts
skills/               Portable CodeWiki Agent skills
src/app/              Next.js routes and API endpoints
src/components/       Reader, planning, graph, and UI components
src/lib/agents/       Local Agent detection and invocation
src/lib/drift/        Reference resolution and Drift detection
src/lib/mcp/          MCP server and operations
src/lib/projects/     Local project registry
src/lib/wiki/         Wiki generation, reading, indexing, and validation
.codewiki/            CodeWiki's own example wiki
```

## Contributing

Contributions are welcome. Before opening a pull request:

1. Read [`AGENTS.md`](AGENTS.md) and the relevant architectural decisions in [`docs/adr/`](docs/adr/).
2. Keep changes focused and include tests or documentation for user-visible behavior.
3. Run `pnpm verify`; run `pnpm test:e2e` for UI or route changes.
4. Explain the behavior change and validation performed in the pull request description.

Project conventions and issue-tracker details are documented in [`docs/agents/`](docs/agents/).

## License

CodeWiki is released under the [Apache-2.0 License](LICENSE).
