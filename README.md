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

### Optional decision acceleration

Model Setup includes independent, disabled-by-default TypeSafe/Jev switches for **Consolidate review**, **Planning Handoff matching**, and a **Scout context experiment**. Save a TypeSafe key there, or set `TYPESAFE_API_KEY`; saved keys stay in the local user's `~/.codewiki/secrets.json` and environment keys take precedence. Selecting one registered provider/model applies it to the enabled steps; enabling Planning does not enable Consolidate.

**Compare with Agent** keeps the original reviewer results. **Observe selection** keeps the original Scout input and measures potential context reduction. Both add evaluation cost. **Use judgments (experimental)** opts that step into accepted decisions, with conservative fallback. Scout selection preserves page identities, target gaps and source scope. Recent reviews identify the step and baseline model; confidence thresholds are experimental, not accuracy guarantees.

Drift, Survey, proposal authorship and page writing continue to use their existing paths. Decision provider/model selection is independent of Agent profiles. See [the provider contract](docs/adr/0054-pluggable-decision-providers-and-consolidation-pilot.md) and [Planning decision boundaries](docs/adr/0055-task-scoped-planning-decisions.md) for caching, limits, evaluation and adding providers.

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

`--port` names the first port to try; the shim walks forward until it finds a free one. `--no-open` prints the URL instead of launching a browser, as does setting `CODEWIKI_NO_OPEN` to any value. Browser opening is also suppressed automatically on Linux when neither `DISPLAY` nor `WAYLAND_DISPLAY` is set, so a headless or WSL session prints the URL rather than hanging on `xdg-open`.

The shim forwards its environment to the server, so `CODEWIKI_TARGET` seeds the target when no path argument is given, and `CODEWIKI_WIKI_DIR` reaches the server process. Note that the app resolves its own wiki directory from the project registry (including a project's `outputPath` override), so `CODEWIKI_WIKI_DIR` is the binding honored by the headless surfaces — `codewiki-mcp` and `codewiki-drift-nudge` — where it must be an absolute path paired with an absolute `CODEWIKI_TARGET`.

Once the server answers, the CLI writes a discovery record to `~/.codewiki/server.json` — the URL, port, pid, target, and a local API token — so an Agent skill can find the running instance. It is created private (mode `0600`), replaced atomically, and removed on exit, but only when the record still belongs to that process, so a newer instance's record is never clobbered by an older one shutting down.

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
| `/wiki/consolidate` | Review proposed merges, re-parenting, Category rebalancing, and Refresh Areas before anything is written. |
| `/wiki/ask` | Ask a question the wiki answers across several Pages, with quotes and links back to them. |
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

`CODEWIKI_WIKI_DIR` is optional. When omitted, CodeWiki uses `<CODEWIKI_TARGET>/.codewiki`. Both values must be absolute paths and identify one source-root/wiki-dir pair, and the wiki dir may not be the source root or contain it; configure a separate MCP server for each pair.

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

The calling Agent authors the Page body; CodeWiki validates that References resolve, stamps identity and Drift evidence, and prevents duplicate authoring.

Set `CODEWIKI_MCP_READONLY=1` to expose only the read surface: the write tools are withheld from `tools/list` entirely, and the read operations that would otherwise persist a derived import-graph cache compute it in memory instead, so the wiki directory is left untouched. The variable accepts `1`, `true`, `yes`, or `on` to enable read-only and `0`, `false`, `no`, `off`, or empty to disable it (case-insensitive). Any other value enables read-only and logs a warning on stderr — an unreadable setting of a write gate is resolved by keeping the gate closed.

## Agent skills

The package includes two portable `SKILL.md` files for Agents that support skills:

```text
skills/codewiki-wiki/SKILL.md          # Read the wiki and author genuine gaps
skills/codewiki-drift-repair/SKILL.md  # Repair Pages made stale by code changes
```

Install them into your coding Agent's skills directory. The drift-repair skill is designed to run at the end of a work session, with the authoritative catch-up happening in the post-merge sweep on trunk, since freshness anchors can only be captured there (ADR-0040).

### `codewiki-drift-nudge`

The package also ships a dependency-free reminder hook. `codewiki-drift-nudge [repo-root]` reads the wiki's `index.json` and `git diff --name-only HEAD`, then prints the Pages that cite files you have changed (up to eight, plus a count of the rest) and points at the drift-repair skill. It needs only git and the routing map — no tree-sitter, no bundle — so it is cheap enough to wire into a git `pre-commit` hook or a Claude Code `Stop` hook.

It **always exits 0**, including on configuration errors: a hard freshness gate on commits would get uninstalled within a week, so this nudges and never blocks (ADR-0028). Treat it as a compatibility reminder rather than the recommended trigger — it predates ADR-0040 and cannot tell you whether a freshness anchor can actually be captured, which only holds on the trunk.

## Generated data

CodeWiki writes wiki artifacts into the configured wiki directory. This repository includes its own dogfooded example under `.codewiki/`:

```text
.codewiki/
├── *.mdx            # Pages
├── index.json       # Derived routing map and reverse index
├── policy.json      # Shared wiki policy: Trunk and repair thresholds
├── .survey.md       # Survey output, when generated
├── .clusters.json   # File-to-Area partition from the import graph
├── .gitignore       # CodeWiki's block: /.cache/, /.locks/, *.tmp
├── .gitattributes   # CodeWiki's block: LF for *.mdx and *.json; index.json marked generated
└── .cache/          # Machine-local caches: planning state, scout cache, routing-map trust key
```

Commit the first three: Pages are the source of truth, `index.json` is the derived routing map every Agent reads, and `policy.json` is the one file a team sharing a wiki should agree on — the Trunk and the repair-recommendation thresholds (ADR-0040/0041). Commit `.survey.md` and `.clusters.json` too. Both are derived — `.survey.md` is the Survey audit artifact (ADR-0011) and `.clusters.json` records the Louvain file-to-Area partition that bootstraps Areas (ADR-0022) — but they are committed audit trails, so the wiki dir's hygiene block leaves them tracked. `.cache/` holds rebuildable machine-local state: the handoff frontier, the proposal backlog, run history, the scout, survey, bootstrap, discovery, and import-graph caches, and the Routing map's trust key (`routing-map.key`). It carries its own `.gitignore`, and the hygiene block ignores it as well. This repository's dogfood wiki follows the same rules: its root `.gitignore` repeats only the block's `.cache/`, `.locks/` and `*.tmp` rules, and the hygiene files and survey are committed (ADR-0023 amendment).

Every write keeps a marked block in the wiki dir's own `.gitignore` and `.gitattributes`, so these rules travel with the wiki whether it lives in the code repository or in a repository of its own; commit both where your repository does not ignore them (ADR-0023). Your own lines in those files are never removed. `index.json` is a deterministic function of the Pages in sorted order, so a wiki PR's diff stays in the neighborhood of the entries it changed. Two PRs still conflict in it when they change the same Page's entry or the reverse-index entry of the same file or symbol, or when their new entries sort into the same place: two new Pages whose slugs fall between the same neighbors or both after the last one, or newly cited files and symbols that land between the same two keys. The conflict stays in `index.json`. Never hand-merge it: resolve the `.mdx` files, and the next CodeWiki write rebuilds the map from them (ADR-0013).

Machine-local state lives under `~/.codewiki/` and is not part of any project wiki: the project registry (`config.json`, holding each project's path and `outputPath` override plus its personal Planning decisions) and the CLI's `server.json` discovery record.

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
