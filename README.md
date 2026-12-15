<div align="center">
  <img src="https://raw.githubusercontent.com/Syair/CodeWiki/main/public/logo.svg" alt="CodeWiki logo" width="96" />
  <h1>CodeWiki</h1>
  <p><strong>Keep the mental model of your codebase as AI agents keep changing it.</strong></p>
  <p>A local-first, citation-backed wiki for understanding how a codebase actually works.</p>
  <p>
    <a href="https://github.com/Syair/CodeWiki/blob/main/LICENSE"><img src="https://img.shields.io/github/license/Syair/CodeWiki" alt="Apache-2.0 license" /></a>
  </p>
</div>

<p align="center">
  <a href="#about">About</a> ·
  <a href="#features">Features</a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#mcp">MCP</a> ·
  <a href="#team-setup">Team setup</a> ·
  <a href="#development">Development</a> ·
  <a href="#contributing">Contributing</a>
</p>

## About

AI-generated code changes faster than most teams can keep their documentation accurate. CodeWiki turns a local Git repository into a navigable, Notion-style wiki that explains the system rather than mirroring its folders.

Every Page is stored as user-owned MDX and points back to the code it describes through symbol- or line-level References. When the code changes, CodeWiki detects Drift so the wiki can be repaired instead of silently becoming misleading.

The goal is simple: **let AI agents write more of the code without the human losing the mental model of the system.**

> **Project status:** CodeWiki is pre-1.0 and actively evolving, so expect rough edges and occasional breaking changes. It is not published to npm: run it from a clone, as [Getting started](#getting-started) shows. The old `@syair/codewiki` 0.1.2 package on npm is out of date and no longer maintained.

## Features

| Capability | What it provides |
| --- | --- |
| **System-level Pages** | Flows, Overviews, Modules, and Glossary Pages that describe behavior and architecture, not just exported symbols. |
| **Citation-backed knowledge** | References resolve to current source windows, with code peek, line anchors, and reverse lookup from code to Pages. |
| **Drift-aware maintenance** | Fresh, Stale, and Broken states show whether a Page still matches the code; Lag shows how much relevant trunk history has moved on. |
| **Coverage-driven planning** | Coverage classifies files as Unmapped, Mapped, or Documented and ranks the next gaps to explain. |
| **Human-gated generation** | Survey and Planning propose Pages first; you review the proposal queue before generation runs. |
| **Local-first Agent support** | Use installed Claude Code or Codex CLIs, or configure the optional DeepSeek API Agent. |
| **Reader and Coverage map** | Navigate a docs-style reader, cross-links, search, and a file-centric Coverage map. |
| **MCP and portable skills** | Let coding Agents read the wiki, find reusable capabilities, check Drift, and author validated Pages directly. |

## How it works

```mermaid
flowchart LR
  repo["Local Git repository"] --> structure["Areas + Coverage"]
  structure --> planning["Survey / Planning"]
  planning --> review["Human review"]
  review --> pages["MDX Pages + routing map"]
  pages --> reader["Reader + Coverage map"]
  pages --> agents["MCP + Agent skills"]
  repo --> drift["Drift detection"]
  pages --> drift
  drift --> repair["Refresh or regenerate"]
```

## Getting started

### Requirements

- Node.js 20.9 or newer to run the built CLI and app.
- Node.js 22 or newer is recommended for source development with the repository's pnpm toolchain.
- A target codebase that is a Git repository.
- One of the following for generation:
  - `claude` or `codex` installed and available on `PATH`.
  - A DeepSeek API key saved in Model Setup or exposed as `DEEPSEEK_API_KEY`.

### Optional decision acceleration

Model Setup includes independent, disabled-by-default TypeSafe/Jev switches for **Consolidate review**, **Planning Handoff matching**, and a **Scout context experiment**. Save a TypeSafe key there, or set `TYPESAFE_API_KEY`; saved keys stay in the local user's `~/.codewiki/secrets.json` and environment keys take precedence. Selecting one registered provider/model applies it to the enabled steps; enabling Planning does not enable Consolidate.

**Compare with Agent** keeps the original reviewer results. **Observe selection** keeps the original Scout input and measures potential context reduction. Both add evaluation cost. **Use judgments (experimental)** opts that step into accepted decisions, with conservative fallback. Scout selection preserves page identities, target gaps and source scope. Recent reviews identify the step and baseline model; confidence thresholds are experimental, not accuracy guarantees.

Drift, Survey, proposal authorship and page writing continue to use their existing paths. Decision provider/model selection is independent of Agent profiles.

### Run the app

Build it once from a clone, then point it at a repository:

```bash
git clone https://github.com/Syair/CodeWiki.git
cd CodeWiki
pnpm install
pnpm build:dist
node bin/codewiki.mjs /absolute/path/to/repo
```

CodeWiki starts a local server, selects the target project, and opens the app in your browser. Run `pnpm build:dist` again after pulling changes. The examples below write `codewiki` for `node /absolute/path/to/CodeWiki/bin/codewiki.mjs`; a shell alias such as `alias codewiki="node $PWD/bin/codewiki.mjs"`, set from the clone, gives you the same. Useful options:

```bash
codewiki /absolute/path/to/repo --port 3010
codewiki /absolute/path/to/repo --no-open
```

`--port` names the first port to try; the shim walks forward until it finds a free one. `--no-open` prints the URL instead of launching a browser, as does setting `CODEWIKI_NO_OPEN=1`. Every on/off `CODEWIKI_*` variable reads the same spellings, trimmed and in any case: `1`, `true`, `yes` or `on` for on, `0`, `false`, `no` or `off` for off; any other value keeps the default and warns. Browser opening is also suppressed automatically on Linux when neither `DISPLAY` nor `WAYLAND_DISPLAY` is set, so a headless or WSL session prints the URL rather than hanging on `xdg-open`.

The packaged launcher uses the first available target in this order.

1. The path argument.
2. A nonblank `CODEWIKI_TARGET`.
3. The directory you launched from.

It prints the resolved path and its source, registers the project and selects it as the default, including on machines with a saved default. If links to a shared Project id already open another checkout, change the checkout for links in the app before selecting this copy. Rebinding alone leaves the default unchanged. The app uses the registered wiki output location. The headless `codewiki-mcp` and `codewiki-drift-nudge` commands accept an absolute `CODEWIKI_WIKI_DIR` paired with an absolute `CODEWIKI_TARGET`.

The development server (`pnpm dev`) uses the saved default. It seeds an empty registry from `CODEWIKI_TARGET` or the working directory. In the project menu, opening a Project id leaves the default alone. Use **Set as default** to change it. A project with no id needs the default to open its legacy URL, so the menu labels that combined action.

Once the server answers, the CLI writes a discovery record to `~/.codewiki/server.json` — the URL, port, pid, target, and a local API token — so an Agent skill can find the running instance. It is created private (mode `0600`), replaced atomically, and removed on exit, but only when the record still belongs to that process, so a newer instance's record is never clobbered by an older one shutting down.

### Headless commands

The same `codewiki` binary runs a few commands without the web app, for scripts and CI. A first argument that names a command runs it and exits; anything else starts the app as above, and `codewiki serve [path]` is the explicit spelling of that.

```bash
codewiki status                 # the wiki's freshness, as /wiki/drift shows it
codewiki status --json          # the full report: summary, Trunk basis, clone facts, one row per Page
codewiki index --check          # exit 1 when index.json is not the map its Pages build
codewiki index rebuild          # rebuild it, writing only when it changes
codewiki sweep                  # which Pages a refresh run would take, most drifted first
codewiki sweep --refresh --max-agent-calls 20   # refresh them with the first available Agent
codewiki sweep --refresh --json > sweep.json && codewiki pr --from sweep.json
codewiki pr                     # commit the wiki's changes on a codewiki/* branch, push, open a PR
codewiki revalidate <slug|id>   # attest a Page is still accurate (a person, at a terminal)
codewiki project-id             # print the wiki's Project id; exit 1 when it has none
codewiki project-id --init      # mint it when absent (a person, at a terminal)
codewiki workspace-map --workspace /abs/path/to/saved-workspace   # a Workspace's Externals and Connections
codewiki workspace-map external add n8n:order-sync --kind workflow --name "Order sync"
codewiki workspace-map connection add connection.json             # ends, verb, note, evidence as JSON
codewiki workspace-impact summary --workspace ./saved --member "$PROJECT_ID" commits HEAD~1 HEAD
```

Project-scoped commands take `--source <dir>` and `--wiki <dir>`. These override `CODEWIKI_TARGET` and `CODEWIKI_WIKI_DIR`; the defaults are the current directory and its `.codewiki/`. The agent adapter supplies this target independently of the app's registry. `status` reads only: it never fetches and never writes, so its Lag is counted on the Tracking ref as the last fetch left it. Resolve an `index.json` merge conflict by resolving the Pages and running `codewiki index rebuild`; never hand-merge the map.

`sweep` selects exactly the Pages whose Freshness verdict recommends refresh; a Page it sends to regenerate, revalidate or investigate, or holds behind a checkout remedy, is never refreshed by a sweep, even when named with `--pages`. With `--refresh` it runs the Agent on them (`--agent`, `--model`, `--effort`, default the first available Agent at its provider's defaults), bounded by `--max-pages`, `--max-agent-calls` and `--max-est-tokens`; `--json` prints the run record. A refresh needs a person at the terminal: a run with no TTY, with `--unattended` or with `CODEWIKI_AUTHORITY=unattended` is Unattended, and may select but not yet refresh, since a refresh still recaptures the evidence of every Reference on a Page.

`pr` puts the wiki's changes up for review in the wiki dir's own repository: the code repository for an in-repo wiki, which must be on its trunk's tip with nothing dirty outside the wiki dir, or the wiki's own repository, on the branch the PR should target. It stages only the files CodeWiki owns there (Pages, `index.json`, `policy.json`, the wiki dir's `.gitignore` and `.gitattributes`, `.survey.md`, `.clusters.json`), rebuilding `index.json` first when it is stale, and reports anything else it leaves unstaged. It commits on a new `codewiki/<topic>-<sha12>` branch with a `CodeWiki-Anchor: <ref>@<sha>` trailer naming the code commit the change describes, pushes, and opens the PR with `gh`, or prints the commands when `gh` is not installed or with `--no-push`. `--from sweep.json` takes the anchor and the description from a sweep's record; `pr-body --from sweep.json` prints that description alone. `--dry-run` shows the commit without making it.

`revalidate <slug|id>` attests that a Page is still accurate without rewriting it, and needs a person: it is refused in a pipe, with `--unattended` and under `CODEWIKI_AUTHORITY=unattended`. When a wiki repository's Page cites a commit the code clone lacks, it prints the fetch to run and the `--confirm-missing … --read-at …` line that confirms the commits are still missing afterwards.

`project-id` prints the wiki's Project id, the stable identifier of the documented project, kept as `project.id` in the wiki dir's `policy.json` so every checkout on every machine shares it. Printing never writes: a wiki with no id exits `1`, and an id that is not one CodeWiki minted, or a `policy.json` it cannot parse, exits `78` and is left as it is. `--init` mints an id when the wiki has none and keeps an existing one, so running it twice changes nothing; commit `policy.json` afterwards. `--fork <id>` is for an independent fork or copy: it replaces `<id>`, the id the wiki holds now, with a new one, and is refused when the wiki holds another. Both need a person, like `revalidate`. The wiki dir must already exist: an id never creates one.

`workspace-map` reads and changes what crosses a Workspace's members: its Externals (systems outside every member, such as a workflow or a queue) and its Connections (links the system makes that the code does not spell out, such as a webhook, a queue or a cron job), kept in `workspace-map.json` at the Workspace's save location. Point it at the directory holding `workspace.json` with `--workspace` or `CODEWIKI_WORKSPACE_DIR`. `external add|edit|remove <key>` takes `--kind`, `--name` and `--note`; `connection add <file|->`, `connection edit <id> <file|->` and `connection remove <id>` take the Connection as JSON (`codewiki workspace-map --help` gives its shape), and CodeWiki mints its id. `--base <revision>` refuses a write when the file changed since. Everything written here is marked unverified until a person approves it in the Workspace Feature map, which checks it against every member, or rejects it.

`workspace-impact summary` returns potential Workspace impact and coverage for two local commits, a declared diff, or file, symbol and Feature seeds. `workspace-impact detail` expands selected item or evidence ids in a later process. The operation uses the explicitly selected save location and verifies its registered membership. See the [Workspace impact API and CLI guide](src/lib/wiki/workspace-impact/README.md#http-and-cli) for request shapes, limits and the Agent recipe.

The Workspace Feature map offers **Discover cross-project calls** without installing an Agent or providing a key. Review the local HTTP evidence first. API evaluation is optional and may incur charges. Only a person can approve eligible Connections. See [Review in the app](src/lib/wiki/relationship-discovery/README.md#review-in-the-app).

`workspace-discovery start` asks the running local app to gather evidence for human review. `workspace-discovery read` retrieves that run by id. Choose `--agent claude` or `--agent codex` for evidence only. Selecting `--agent deepseek` can incur model charges. See [Workspace Relationship Discovery](src/lib/wiki/relationship-discovery/README.md).

Exit statuses are shared across commands: `0` success, `1` a check that found a difference or a step that failed, `2` a refusal, `3` a partial result, `64` a usage error, `78` missing or invalid target configuration. A directory whose name is a command is still reachable: `codewiki serve <dir>` opens it, and `codewiki status --source .` runs the command beside it.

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

Then open the URL printed by Next.js, usually `http://localhost:3000` (`pnpm dev` uses `http://localhost:4000` when 3000 is taken or reserved by Windows).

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

The app opens the Feature map. An empty project can start with a map or open Planning to propose its first Pages. Select a proposal and approve it before generation. Model setup configures the Agent for each task and offers a way back to the task that opened it.

Search a project with **Ctrl+K** or **⌘K**. The command palette ranks Pages, Features and State charts together. Choose a type to narrow the list without losing the query. Page results also match text and cited code.

In a Workspace, **Overview** shows how projects relate. **Feature Map** shows the Features and lets you **Discover cross-project calls**. **Projects** manages membership and lets you **Generate project Feature maps** for review in each project. These three screens keep the map selection as you move between them.

Choose **Plan Pages** on a Feature to reuse a Page or propose one. During map review, you can merge equivalent questions or mark them resolved with a reason. Only open questions inform later proposals.

| Surface | Purpose |
| --- | --- |
| `/wiki/features` | Explore or generate the project's Feature map. |
| `/wiki/<page>` | Read Pages, follow cross-links, and open cited source windows. |
| `/wiki/plan` | Review Coverage-driven proposals and approve generation. |
| `/wiki/coverage` | See Documented, Mapped, and Unmapped files and the ranked Gap list. |
| `/wiki/coverage/map` | Explore Coverage as a file-centric graph. |
| `/wiki/drift` | Find Pages whose References are Stale or Broken and choose a repair path. |
| `/wiki/consolidate` | Review proposed merges, re-parenting, Category rebalancing, and Refresh Areas before anything is written. |
| `/wiki/ask` | Ask a question the wiki answers across several Pages, with quotes and links back to them. It asks this project only; when the project belongs to Workspaces, each is offered as a separate choice. |
| `/w/<id>/search` | Find matching Pages, capabilities, Features and State charts across the member wikis. |
| `/w/<id>/ask` | Ask across a Workspace's member wikis. See [Workspace Ask](#workspace-ask). |
| `/w/<id>/impact` | See which projects and Features a change may affect, and why. See [Workspace impact](#workspace-impact). |
| `/wiki/models` | Inspect local Agents and configure the optional DeepSeek credential. |

### Workspace Ask

Open Ask from a Workspace's navigation, with its button on any Workspace screen, or with ⇧⌘A (Ctrl+Shift+A). Search stays a separate screen. The panel and the full page at `/w/<id>/ask` show the same conversation. **Open as full page** keeps the turns, the scope and any answer still on its way.

- **Scope.** Ask searches every member's wiki by default (**All projects**). Choose **Only the projects checked below** to ask a subset. A member whose wiki cannot be searched here is listed with the reason: not registered on this machine, no usable Project id, or a Project id that opens another checkout.
- **Context.** **Ask about this** on a Feature or a Connection in the Feature map adds that selection as context, shown apart from the scope. Context guides the answer but does not narrow the projects searched. Use **Clear** to remove it.
- **Answers.** Each cited Page names the project that supplied it, so two Pages with the same title stay distinct, even when two checkouts share a Project id. When you follow a cited Page, Ask first checks that its Project id still opens that project's checkout. If the id now opens another checkout, Ask explains why instead of opening it. Under each answer, Ask lists the projects it searched and keeps matched, no matches, not searched and unavailable apart.
- **Conversations.** Each scope has its own conversation. A changed scope starts empty or returns to its earlier turns, and a turn's question is never sent with another scope's history. Changing the scope stops a pending answer in the old scope. A late answer is discarded. If the Workspace's members or their checkouts change, for example in another tab, Ask refuses the follow-up before any Agent runs. It then reads the members again, puts your question back in the field, and does not send the earlier turns.
- **Agents.** Workspace Ask uses its own API Agent preference. Configure it in Model setup (`/models`) even without a default project. Choosing an API Agent here leaves the Project Ask preference unchanged.
- **Nothing is stored.** Conversations live in the tab's memory. A reload starts afresh.

### Workspace impact

For known low-risk local changes, inspect the diff and source directly. For public contracts or unknown consumers, try `codewiki workspace-impact hint` or `auto`. Use `expand` only for leads that need more evidence. Verify the indicated source, search beyond gaps and trace downstream callers. See [Compact impact hints and expansion](src/lib/wiki/workspace-impact/README.md#compact-impact-hints-and-expansion) for the CLI, HTTP and Live endpoint contracts.

Open **Impact** from a Workspace's navigation. Choose the project the change is in, then either two commits (a base and a head) or what you are about to change: files, symbols or Features. **Analyse impact** asks the same V1 routes the CLI and Agents use (`codewiki workspace-impact`, `get_workspace_impact`). The screen shows what those routes return.

- **Direct changes** are listed apart from **potential downstream impacts** in other projects. Both are grouped by project, and each shows its reason and the evidence paths that lead to it. **Show evidence** asks the detail route for that item only.
- A Feature or Page target opens in its own project's wiki only where that project's id opens the checkout that was analysed. The link is checked again when you follow it. A Feature missing from the project's current map, an unresolved Page and a deleted file are named as such. The app has no source-code view, so code locations are listed as paths and revisions.
- **Coverage, revisions and limits** lists each project's commit, uncommitted state and Feature map read, every gap, and anything left out by a limit. A partial or truncated scan with nothing found never reads as safe to change.
- If the files changed since the analysis, its evidence can no longer be expanded. The screen says so and offers **Run the analysis again**. It never mixes two reads.
- **The same analysis from a terminal** gives the equivalent `codewiki workspace-impact` command for bash/zsh/sh or PowerShell. The Workspace's save location is a placeholder, `<workspace-save-location>`, so no path of your machine is copied.
- Your inputs stay in the address while they fit, so a reload or Back keeps them. Longer inputs, such as many seeds, stay only in the form, and the screen tells you so. No analysis is stored. Nothing here changes code, maps, wiki freshness or relations.

The analysis is static: see [its boundaries](src/lib/wiki/workspace-impact/README.md#static-analysis-boundaries).

## Agents and models

CodeWiki separates the repository-aware **Agent** from the model it uses:

| Agent | Setup | Best for |
| --- | --- | --- |
| Claude Code | Install `claude` and make it available on `PATH`. | Local survey, planning, generation, and repair. |
| Codex CLI | Install `codex` and make it available on `PATH`. | Local survey, planning, generation, and repair. |
| DeepSeek API Agent | Save a key in `/wiki/models` or set `DEEPSEEK_API_KEY`. | API-backed generation through bounded repository tools. |

CLI Agents run locally against the target repository. API Agents receive only the repository evidence requested through CodeWiki's bounded read-only tools.

When a pass asks for JSON (planning, consolidation, categories, Ask), CodeWiki also hands its answer schema to a CLI that can enforce one: `claude -p --json-schema` or `codex exec --output-schema`, found by probing each CLI's `--help`. CodeWiki still validates every answer itself. An older CLI keeps the prompt contract alone, and so does Claude Code when Windows launches it through an npm `.cmd` shim. Set `CODEWIKI_STRUCTURED_OUTPUT=off` to turn this off.

## MCP

CodeWiki ships a stdio MCP server so coding Agents can use the wiki while working in a repository.

```json
{
  "mcpServers": {
    "codewiki": {
      "command": "node",
      "args": ["/absolute/path/to/CodeWiki/bin/codewiki-mcp.mjs"],
      "env": {
        "CODEWIKI_TARGET": "/absolute/path/to/repo",
        "CODEWIKI_WIKI_DIR": "/absolute/path/to/wiki",
        "CODEWIKI_WORKSPACE_DIR": "/absolute/path/to/workspace-save-directory"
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
- `get_feature_map` and `get_workspace_map`
- `get_workspace_impact` and `get_workspace_impact_detail` for potential Workspace impact and its evidence
- `get_workspace_impact_hint` and `get_workspace_impact_expansion` for compact leads when the server starts with `CODEWIKI_MCP_IMPACT_HINTS=1`
- `get_workspace_discovery` to read a named Relationship Discovery Run and the evidence behind its proposal
- `get_authoring_guide`

It also provides validated write operations:

- `save_page` for Direct authoring by the calling Agent
- `revalidate_page` for explicitly re-asserting an unchanged Page
- `repair_crosslink` for re-pointing or unwrapping one dangling CrossLink
- `edit_feature_map` for the direct change-author's edits to the Feature map
- `edit_workspace_external` and `edit_workspace_connection` for recording what crosses a Workspace's members: an External (a system outside every member) and a Connection (a webhook, a queue, a cron job or a workflow the code does not spell out)

The calling Agent authors the Page body; CodeWiki validates that References resolve, stamps identity and Drift evidence, and prevents duplicate authoring.

Set `CODEWIKI_WORKSPACE_DIR` to the optional exact absolute path of a Workspace's save location, the folder holding `workspace.json`. The Workspace tools report when it is unset. Workspace map edits use the map file and the server's own project to check evidence and mark each edit unverified. A person approves or rejects each edit in the app's Workspace Feature map after checks against the members.

Workspace impact uses that save location and the local registry to verify the Workspace and its member checkouts. For a full review, request `get_workspace_impact`, inspect coverage, then pass its context and selected ids to `get_workspace_impact_detail`. Both forms of expansion can run in a later process using the same Workspace and local CodeWiki user state. Each accepts only the context and ids from its own operation. See the [MCP schema and examples](src/lib/wiki/workspace-impact/README.md#live-endpoint-mcp).

Direct, writable sessions can also call `start_workspace_discovery` to request a scan by the running local app. Read the result with `get_workspace_discovery` and review it in the Workspace Feature map. Only a person in the app approves eligible Connections. See the [Agent workflow](src/lib/wiki/relationship-discovery/README.md#use-the-live-endpoint).

Set `CODEWIKI_MCP_READONLY=1` to expose only the read surface: the write tools are withheld from `tools/list` entirely, and the read operations that would otherwise persist a derived import-graph cache compute it in memory instead, so the wiki directory is left untouched. The variable accepts `1`, `true`, `yes`, or `on` to enable read-only and `0`, `false`, `no`, `off`, or empty to disable it (case-insensitive). Any other value enables read-only and logs a warning on stderr — an unreadable setting of a write gate is resolved by keeping the gate closed.

An endpoint that no person is driving, such as one in a CI job, should also set `CODEWIKI_MCP_AUTHORITY=unattended`; see [Team setup](#team-setup).

## Team setup

A single developer can keep the wiki in the code repository (`<repo>/.codewiki`, the in-repo default). A team keeps it in a **wiki repository** of its own, whose updates arrive by pull request like any other change, and whose protected trunk never touches the code. CodeWiki tells the two layouts apart from git on every operation; there is nothing to declare, and nothing CodeWiki-specific goes into the code repository.

### Clone the code and the wiki side by side

Clone the code repository and the wiki repository as siblings, then point CodeWiki at both:

```text
~/src/app/        # the code repository
~/src/app-wiki/   # the wiki repository: Pages, index.json, policy.json
```

- In the app, open the project switcher and set the project's **Wiki output location** (its `outputPath`) to the absolute path of `app-wiki`.
- For `codewiki-mcp` and `codewiki-drift-nudge`, set the pair `CODEWIKI_TARGET` (the absolute path of `app`) and `CODEWIKI_WIKI_DIR` (the absolute path of `app-wiki`), as in the [MCP](#mcp) example.

A wiki cloned inside the code's work tree, held as a submodule, or ignored by the code repository counts as a wiki repository too. If CodeWiki cannot decide where the wiki dir sits relative to the code (a refusal says so), point the wiki dir at a directory of its own before anything else.

### Stamp only from a pushed trunk commit

Every write that records a commit on a Page (generation, refresh, Revalidation, `save_page`, and a repair in a wiki repository) stamps HEAD, and only when HEAD lies exactly on the first-parent line of the trunk's **Tracking ref**: the trunk's configured upstream, else `origin/main` (the local `main`'s line only in a clone with neither). A commit that exists only on your local `main` is refused, because a squash or rebase on the remote could strand it: **push, fetch, retry**. Under a protected trunk that means stamping after the merge, from a checkout at or behind the Tracking ref; a HEAD detached there (`git switch --detach origin/main`) may stamp even when local `main` is stale. A feature branch reads everything and stamps nothing. New stamps are 12 hex characters; existing shorter ones keep working. In a wiki repository, a Reference repaired from the drift panel also records the commit where it now lives (its Location commit), which the repair panel notes, so it needs the trunk as well; in-repo, a repair stamps nothing and works on any branch.

In a fork, set `CODEWIKI_TRUNK_REMOTE` to the remote that holds the canonical trunk (for example `upstream`). It is read before anything else, and that remote's trunk must exist: a missing or malformed remote is a configuration error naming the variable, never a quiet fall-back to `origin`.

Reads whose cost grows with history get two minutes before git is stopped. These are the trunk walks that Lag counts on, the reachable-set walk placement uses, and the diffs and blob reads against a Page's baseline commit. Quick probes such as ref lookups keep a 30 s limit. A read that runs out of time reads **git timed out**: as the Lag reason, and as the Drift reason of a Reference with no captured hash. In a repository large enough to hit this, set `CODEWIKI_GIT_HISTORY_TIMEOUT_MS` to a whole number of milliseconds (at least 1000).

### When the reader asks for something first

A Page whose evidence your checkout cannot judge names a **Checkout remedy** instead of an action, and offers no write until it is done:

- **Pull** — the Page's evidence is newer than your checkout. Pull the trunk, or check out `origin/main`, and the Page reads normally again.
- **Fetch full history** — a shallow clone reads Pages, but cannot judge or stamp over evidence past the history it holds: run `git fetch --unshallow`. In a wiki repository a shallow code clone cannot verify which repository it is either, so every stamp from it waits for full history.
- **Fetch, then confirm** — in a wiki repository only, the Page holds a commit your code clone does not have, which may simply be newer than your last fetch. Fetch the remote that holds the trunk (`origin`, or the one `CODEWIKI_TRUNK_REMOTE` names) in the code repository's **main checkout** (`git fetch <remote>` there, or `git --git-dir=<git common dir> fetch <remote>` when the repository has no main checkout, such as a bare repository with worktrees). If the commit is still missing afterwards, it was never on the trunk, and a person confirms so in CodeWiki: choose **Confirm missing evidence…** on the Page and try the write. Its refusal lists the missing commits and the one fetch that counts for your clone; run that fetch, then answer with **I ran the fetch above: confirm…**. A confirmation counts only for a fetch recorded after the refusal it answers, in the main checkout's `FETCH_HEAD`: a fetch run from a linked worktree records its own, and `fetch.writeFetchHEAD=false` or `--no-write-fetch-head` records none, so neither can confirm. A code clone with no remote that holds the trunk (no Tracking ref) cannot confirm at all: add that remote and fetch it in the main checkout first. Only a person can confirm, so Agents hand the missing values to you. The repair panel and the reformat view take the same confirmation.

### `code.root`

A wiki repository's `policy.json` records the code repository it documents as `code.root`, the full sha of the first commit on the code trunk's first-parent line. The first interactive stamping write from a full-history clone records it; commit it with the Pages. Until then the Page's freshness strip, the wiki's freshness summary and `get_page` carry the note "code identity not recorded", and a Missing-evidence refusal asks you to check that your clone is the right code repository before confirming, since the confirmed write records its identity. Once recorded, a wiki paired with a clone of the wrong code repository shows one configuration error naming the clone CodeWiki reads and how to re-point it (the project's path or Wiki output location in the app, `CODEWIKI_TARGET` or `CODEWIKI_WIKI_DIR` for `codewiki-mcp`), not every Page missing evidence, and offers no action until the pair is corrected. An in-repo wiki never records it.

### Unattended runs and CI

The MCP endpoint acts for the Agent that launched it (direct authority). It runs **unattended** when `CODEWIKI_MCP_AUTHORITY=unattended`, when `CI` is set and `CODEWIKI_MCP_AUTHORITY` is not, or when the variable holds a value it cannot read, since authority fails closed. Unattended, `save_page` still creates Pages but refuses every update (`status: "forbidden"`), `revalidate_page` and `edit_feature_map` are not offered, `repair_crosslink` still fixes links (carrying the Page's evidence unchanged), and nothing it does records a detected trunk or `code.root`. `CODEWIKI_MCP_AUTHORITY=direct` keeps a developer's endpoint direct under `CI`.

Set `CODEWIKI_MCP_AUTHORITY=unattended` explicitly in the server entry's `env` for any pipeline. Do not rely on `CI`: an MCP host need not pass it to the server, and the MCP SDK's stdio client does not.

## Agent skills

The repository includes two portable `SKILL.md` files for Agents that support skills:

```text
skills/codewiki-wiki/SKILL.md          # Read the wiki and author genuine gaps
skills/codewiki-drift-repair/SKILL.md  # Repair Pages made stale by code changes
```

Install them into your coding Agent's skills directory. The drift-repair skill is designed to run at the end of a work session, with the authoritative catch-up happening in the post-merge sweep on trunk, since freshness anchors can only be captured from a pushed commit on the trunk's first-parent line.

### `codewiki-drift-nudge`

The repository also ships a dependency-free reminder hook (`bin/codewiki-drift-nudge.mjs`). `codewiki-drift-nudge [repo-root]` reads the wiki's `index.json` and `git diff --name-only HEAD`, then prints the Pages that cite files you have changed (up to eight, plus a count of the rest) and points at the drift-repair skill. It needs only git and the routing map — no tree-sitter, no bundle — so it is cheap enough to wire into a git `pre-commit` hook or a Claude Code `Stop` hook.

It **always exits 0**, including on configuration errors: a hard freshness gate on commits would get uninstalled within a week, so this nudges and never blocks. Treat it as a compatibility reminder rather than the recommended trigger — it predates the trunk-only anchor rule and cannot tell you whether a freshness anchor can actually be captured, which only holds on the trunk.

## Generated data

CodeWiki writes wiki artifacts into the configured wiki directory. This repository includes its own dogfooded example under `.codewiki/`:

```text
.codewiki/
├── *.mdx            # Pages
├── index.json       # Derived routing map and reverse index
├── policy.json      # Shared wiki policy: Trunk, repair thresholds, code.root (wiki repository only)
├── .survey.md       # Survey output, when generated
├── .clusters.json   # File-to-Area partition from the import graph
├── .gitignore       # CodeWiki's block: /.cache/, /.locks/, *.tmp
├── .gitattributes   # CodeWiki's block: LF for *.mdx and *.json; index.json marked generated
└── .cache/          # Machine-local caches: planning state, scout cache, routing-map trust key
```

Commit the first three: Pages are the source of truth, `index.json` is the derived routing map every Agent reads, and `policy.json` is the one file a team sharing a wiki should agree on — the Trunk, the repair-recommendation thresholds and, in a wiki repository only, `code.root`, the code repository the wiki documents. Commit `.survey.md` and `.clusters.json` too. Both are derived — `.survey.md` is the Survey audit artifact and `.clusters.json` records the Louvain file-to-Area partition that bootstraps Areas — but they are committed audit trails, so the wiki dir's hygiene block leaves them tracked. `.cache/` holds rebuildable machine-local state: the handoff frontier, the proposal backlog, run history, the scout, survey, bootstrap, discovery, and import-graph caches, and the Routing map's trust key (`routing-map.key`). It carries its own `.gitignore`, and the hygiene block ignores it as well. This repository's dogfood wiki follows the same rules: its root `.gitignore` repeats only the block's `.cache/`, `.locks/` and `*.tmp` rules, and the hygiene files and survey are committed.

Every write keeps a marked block in the wiki dir's own `.gitignore` and `.gitattributes`, so these rules travel with the wiki whether it lives in the code repository or in a repository of its own; commit both where your repository does not ignore them. Your own lines in those files are never removed. `index.json` is a deterministic function of the Pages in sorted order, so a wiki PR's diff stays in the neighborhood of the entries it changed. Two PRs still conflict in it when they change the same Page's entry or the reverse-index entry of the same file or symbol, or when their new entries sort into the same place: two new Pages whose slugs fall between the same neighbors or both after the last one, or newly cited files and symbols that land between the same two keys. The conflict stays in `index.json`. Never hand-merge it: resolve the `.mdx` files, and the next CodeWiki write rebuilds the map from them.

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
pnpm build:cli           # Build the headless CLI bundle
pnpm build:dist          # Build the app, CLI and MCP bundles that bin/ runs
pnpm verify              # Check working edits with lint, types, wiki validation and unit tests
pnpm verify:push         # Check committed HEAD in temporary local clones
```

### Local checks before pushing

GitHub does not run the test suite. Run `pnpm install` after pulling and `pnpm test:e2e:install` once to set up Chromium. Use a full clone with `main` or `origin/main` so the history checks can read the wiki's evidence.

Run `pnpm verify:push` after committing and before connecting to the remote. It installs from the frozen lockfile in temporary clones, runs `pnpm verify`, checks TypeScript 6 and bin line endings, builds and tests the distribution, and runs Chromium in parallel. It leaves your edits, installed dependencies and `dist/` alone. Installing the packaged app requires registry access. Browser failure traces go to `test-results/`.

To run the checks automatically for branch pushes, first check for existing hooks with `git config --get core.hooksPath` and inspect your hooks directory. If you have no hooks to preserve, enable the tracked hook in this clone with `git config --local core.hooksPath .githooks`. If you already use a pre-push hook, integrate `.githooks/pre-push` there and forward Git's ref updates on stdin. A prepared result covers one push of the same commit. Otherwise the hook runs the checks and blocks the push on failure.

Checks run on the host OS. Optional settings for this clone include the following.

| Git setting | Effect |
| --- | --- |
| `git config --local codewiki.packagedNode /absolute/path/to/node` | Test the installed app with a Node 20.9 executable in addition to the development runtime. |
| `git config --local codewiki.checkTemp /absolute/path/to/scratch` | Put temporary clones and test fixtures under an existing directory with room for dependencies. The system temp directory is the default. |
| `git config --local codewiki.e2eShards 2` | Use two independent browser servers on a machine with spare capacity. The default is one. Each of the one to four servers takes a consecutive port starting at 3210 or `CODEWIKI_E2E_PORT`. |

## Tech stack

- Next.js App Router and React
- TypeScript and Tailwind CSS
- MDX, Shiki, and tree-sitter for cited, readable source documentation
- graphology for import-graph clustering
- Model Context Protocol SDK for Agent access
- Vitest, Playwright, and axe for validation

## Repository layout

```text
bin/                  CLI, MCP, and drift-nudge shims
scripts/              Build and validation scripts
skills/               Portable CodeWiki Agent skills
src/app/              Next.js routes and API endpoints
src/cli/              Headless commands (codewiki status, sweep, index, pr, revalidate, project-id, feature-map, workspace-map, workspace-impact, workspace-discovery)
src/components/       Reader, planning, and UI components
src/lib/agents/       Local Agent detection and invocation
src/lib/code/         Tree-sitter grammars, symbol index, hashing, import graph
src/lib/drift/        Reference resolution and Drift detection
src/lib/mcp/          MCP server
src/lib/projects/     Local project registry
src/lib/wiki/         Wiki generation, reading, indexing, and validation, one folder per concern
.codewiki/            CodeWiki's own example wiki
```

## Contributing

Contributions are welcome. Before opening a pull request:

1. Read [`AGENTS.md`](AGENTS.md), [`CONTEXT.md`](CONTEXT.md), and the wiki Pages in [`.codewiki/`](.codewiki/) covering the area you are changing.
2. Keep changes focused and include tests or documentation for user-visible behavior.
3. Commit your changes and run `pnpm verify:push` locally.
4. Explain the behavior change and validation performed in the pull request description.

Project conventions and issue-tracker details are documented in [`AGENTS.md`](AGENTS.md) and [`CLAUDE.md`](CLAUDE.md).

## License

CodeWiki is released under the [Apache-2.0 License](LICENSE).
