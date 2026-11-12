# One CodeWiki process serves multiple projects via a top-bar switcher

> **Amended (2026-11-10) by [ADR-0071](0071-a-workspace-is-a-machine-local-group-of-registered-projects.md): registered projects can be grouped into a Workspace.** The groups live in `~/.codewiki/workspaces.json`, keyed on the registry's canonical project identity. The registry record is unchanged, and the app still has one current project per process: opening a workspace search result switches it.

> **Amended (2026-11-06): per-project feature state sits beside the registry, not on its records.** Personal Planning decisions (ADR-0034) and the consolidation marker (ADR-0015) now live in `~/.codewiki/project-state.json`, keyed on the registry's canonical project identity. They stay machine-local, per-user and outside every wiki dir, so a wiki move still never touches them; the registry record keeps only identity, name and `outputPath`, and so no longer depends on any feature's stored shape. Values an older registry kept on the record are read from it and migrated out on first read.

> **See [ADR-0014](0014-demand-driven-expansion.md) and [ADR-0015](0015-accumulation-triggered-consolidation.md).** Because one process serves multiple projects via a mutable global `currentPath`, the agent-facing **expand** endpoint must resolve its target project from the request (the calling repo, validated against this registry), **not** from `currentPath` — otherwise an agent working in project B could generate into project A. The per-project consolidation marker (0015) and `lastReviewedSha` (0012) both live on `Project` in this registry.

A running CodeWiki process can target any of multiple codebases, tracked in a small registry at `~/.codewiki/config.json`. The user switches the active target via a dropdown in the app's top bar. The registry holds `{ projects: [{ path, name, addedAt }], currentPath }`; every server-side read/write operation against the wiki resolves its target through `getTargetCwd()`, which reads `currentPath` from the registry. `.codewiki/` itself still lives at each target project's own root (ADR-0004 unchanged); the registry is just an out-of-tree index of which projects this user has opened.

We chose this over the simpler "one process per project" model (which `npx codewiki [path]` from ADR-0008 implies) because the user explicitly asked for in-app project switching, and the simpler model forces a separate process and browser tab per project. The cost is real: server state crosses project boundaries within one process, a tab open to project A and another tab open to project B will fight over `currentPath`, and the registry adds a small persistence surface we now maintain. We accept these because (a) the registry is local, single-user, easy to wipe; (b) the dominant usage pattern is one tab at a time even when multiple projects are registered; (c) per-tab project context can be layered on later as `?project=` URL params without changing the registry model.

Bootstrap behaviour: on first ever access the registry auto-registers the current `process.cwd()` (or `CODEWIKI_TARGET` if set by the future shim) as the initial project. A user who runs `pnpm dev` from a clean clone lands directly on a working wiki without any onboarding flow.

We accept these costs:

- **Server cross-project state.** Two tabs open to two different projects will see the same `currentPath` after either tab switches. Mitigation: this is a single-user local app; if users complain, layer in per-tab project via a URL param.
- **Security surface widens.** The server can now read/write any registered project. Mitigated by being local-only — the user added every project on the list themselves. Production hardening (path-traversal checks beyond the slug validator, refusing paths outside registered projects) is straightforward when needed.
- **The `npx codewiki [path]` shim semantics change slightly.** `path` becomes "open this project (register if new) and switch to it," not "this is the only project for this process." Cleaner, not breaking.

Considered options:

- **One process per project** (the original implication of ADR-0008). Rejected: the user wants in-app switching, and per-process means a kill/restart loop or many tabs to manage. Still a fine v1 fallback if registry persistence proves brittle.
- **URL-prefixed routes** (`/p/[projectId]/wiki/[slug]`). Rejected for v1: every existing route would need re-pathing, the project id has to be stable (path hashing or persistent ids), and the gain — per-tab project context — isn't a current pain point.
- **Hosted registry.** Out of scope: no backend, no cloud.
