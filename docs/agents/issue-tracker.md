# Issue tracker: Linear

Issues and PRDs for this repo live in **Linear** — workspace team **CodeWiki** — accessed through the `linear-codeWiki` MCP server. Do not file GitHub issues; the GitHub tracker is historical only (old issues #1–#55 predate the move).

## Conventions

- **Create an issue**: `mcp__linear-codeWiki__save_issue` with `team: "CodeWiki"`, `title`, `description` (markdown, literal newlines), and `labels` (e.g. `["ready-for-agent"]`).
- **Update an issue**: same tool with `id` set to the identifier (e.g. `COD-59`).
- **Read an issue**: `mcp__linear-codeWiki__get_issue` with the identifier; pass `includeRelations: true` for blocking relations.
- **List issues**: `mcp__linear-codeWiki__list_issues` with team/label/state filters.
- **Comment**: `mcp__linear-codeWiki__save_comment`.
- **Dependencies**: use the native `blockedBy` / `blocks` relation fields on `save_issue`, not prose-only references. A body may additionally carry a "Blocked by" section naming identifiers for human readers.
- **Labels**: triage labels (see `triage-labels.md`) exist as team labels; create missing ones with `create_issue_label` on demand.
- **Close / cancel**: `save_issue` with `state` set to the appropriate workflow state (e.g. `Done`, `Canceled`).

## When a skill says "publish to the issue tracker"

Create a Linear issue on team CodeWiki as above.

## When a skill says "fetch the relevant ticket"

Call `get_issue` with the `COD-N` identifier (accept bare numbers, issue URLs, or identifiers).
