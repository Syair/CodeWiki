# CodeWiki

Next.js web app + CLI + MCP server that generates and maintains a citation-backed MDX wiki for a local codebase, with per-symbol drift detection. It runs from a clone after `pnpm build:dist` and is not published to npm (`package.json` is `private`). This file is the one set of instructions for every coding agent (CLAUDE.md imports it). Keep it to what the code cannot say: anything a lint, test or type can enforce belongs there instead, and `scripts/doc-contract.test.ts` checks every command, path, tool and env var named here.

## Commands

pnpm only (`packageManager` in package.json); development needs Node >=22, the built CLI runs on >=20.9.

- `pnpm install` after pulling. Commands never reinstall dependencies in your checkout.
- `pnpm verify` checks working edits (lint, typecheck, the committed wiki's format, unit tests). `pnpm test <file>` runs one test file.
- Run `pnpm verify:push` on the committed HEAD before pushing or opening a PR. It runs `pnpm verify`, compatibility, browser and distribution checks in temporary local clones. The pre-push hook uses that result once. GitHub does not run tests.
- `pnpm test:e2e [e2e/<spec>.ts]` for any UI or route change; first time, `pnpm test:e2e:install`.
- `pnpm dev` documents this repo; `CODEWIKI_TARGET=/abs/path pnpm dev` documents another one.
- `pnpm mcp:dev` builds and runs the MCP server. Never run it with tsx from source: the save_page compile gate breaks (scripts/mcp-dev.mjs says why).
- `pnpm bench`: agent benchmarks, see bench/README.md before running (they spend model quota).

Local checks cover the host OS. Keep Windows and Linux working with `node:path` helpers and avoid assuming `/` separators, LF line endings or case-insensitive paths.

## Rules the checks enforce

Run `pnpm lint` and read the message; each says how to fix it. They replace prose that used to live here:

- `src/lib` is layered (`LAYERS` in eslint.config.mjs): a folder imports only from rows below it, and a declaration two folders share moves down. Every module sits in a layered folder (`codewiki/unplaced-module`).
- A test is named `*.test.ts` (node) or `*.test.tsx` (jsdom) under src/, scripts/ or bin/, and Playwright specs live in e2e/; any other test file is never collected (`codewiki/uncollected-test`). Keep a test next to the file it covers.
- e2e runs against the checked-in `.codewiki/` as its fixture, so specs address Pages by role and position, never by slug, id or title (`codewiki/no-wiki-page-literal`).
- Reader links go through `src/components/wiki/project-link.tsx`; no remote fonts.
- The MDX component vocabulary is a locked list (`src/lib/wiki/page/component-vocabulary.ts`), and Page writes stamp `id`, `generated_at_sha` and drift hashes themselves: never take them from an Agent or caller.

## Where things are

- `src/app/(app)/wiki/`: reader routes; `src/app/api/`: the operations the UI calls.
- `src/lib/code/`: tree-sitter language kernel, symbol index, per-symbol hashes, import graph.
- `src/lib/drift/`: Reference resolution and drift detection.
- `src/lib/wiki/<concern>/`: Page format, store, publication, freshness, generation, planning, search, the Feature map and the rest, one folder per concern.
- `src/lib/agents/`: the Agent abstraction (claude/codex CLIs and the DeepSeek API runtime).
- `src/lib/mcp/`: the Live endpoint (stdio MCP server); its tools are listed in `src/lib/mcp/tool-names.ts`.
- `src/cli/` and `bin/`: the headless CLI (`bin/command-names.mjs`) and the three binaries.
- `skills/`: SKILL.md files shipped to consuming agents.
- `.codewiki/`: this repo's own wiki and the e2e fixture; regenerated, never hand-edited.

## Conventions

- **The wiki in `.codewiki/` is the design record.** Read the Pages covering an area before changing it (`search_wiki`/`get_page` on the Live endpoint, or the files). If your change contradicts a Page, surface the conflict explicitly instead of silently overriding it.
- **Vocabulary.** CONTEXT.md is the glossary. Look a term up there (each is a `**Term**:` entry with the words to avoid) before you name a type, write a comment, issue or PR about it. "Agent" is the repository-aware execution boundary, never a synonym for the model.
- **Comments carry rationale and constraints, not narration.**
- **Adding an MDX component is a design decision**, not a drive-by: every existing Page must keep working with it.

## Issues

Tracked in Linear (team `CodeWiki`) through the `linear-codeWiki` MCP server; GitHub issues are historical only. Triage labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`.
