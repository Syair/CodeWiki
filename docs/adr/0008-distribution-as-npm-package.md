# CodeWiki ships as an npm package that starts a local Next.js server

> **Extended by [ADR-0014](0014-demand-driven-expansion.md) and [ADR-0015](0015-accumulation-triggered-consolidation.md).** The ephemeral-server model stands. ADR-0014 adds one boot step — the server writes its live URL to `~/.codewiki/server.json` so an external agent skill can find the expand endpoint. ADR-0015 leans on this ADR's "no daemon" property to make consolidation *accumulation-triggered* (offered on open) rather than scheduled.

CodeWiki v1 is distributed as an npm package with a `bin` entry that installs a `codewiki` command, invoked via `npx @syair/codewiki` (or `pnpm dlx`, `yarn dlx`, `bunx`). The CLI shim finds a free port, starts the bundled `next start` server with the target codebase path in env, and opens the user's default browser at `http://localhost:<port>`. The published bundle is the Next.js `output: "standalone"` build plus the shim and the locked component vocabulary. Users update by running `npx @syair/codewiki@latest`; we ship no auto-update mechanism.

**Package name.** The bare `codewiki` name was already claimed on the public npm registry by an unrelated package before our first publish, so we ship under the `@syair` scope as `@syair/codewiki` (`publishConfig.access: "public"`). The scope only changes the install specifier; the `bin` still installs a plain `codewiki` command, so every in-product reference and the shim's own usage string stay `codewiki`. A scope also reserves namespace for future companion packages (e.g. `@syair/codewiki-core`) without further collisions.

We chose this over a hosted web service (impossible — the app spawns the user's local CLI agents and reads the user's filesystem), over a packaged standalone binary via Node SEA / pkg (adds per-platform packaging chore on every release, while the audience already has Node installed for the CLI agents themselves), and over an Electron / Tauri wrap (real polish gain, but code signing, notarization, auto-update infrastructure, and per-platform installers add v1-blocking scope). Electron remains the intended future direction once v1 is validated — wrapping a Next.js localhost server in a native window is a well-trodden path, so A → C is an additive step, not a rewrite.

We accept the costs. The user must have Node ≥ 20 on their PATH; this is no new ask for an audience that's already running `claude` and `codex` (also Node CLIs), but it excludes non-developer users. The product feels less "real app" than an Electron build would — mitigated by the docs-site reader (ADR-0005), which is a shape users already accept in a browser tab (Stripe docs, Mintlify, Docusaurus). Port conflicts on 3000 are handled by the shim falling back to the next free port. The browser-opens-itself UX is slightly clunky on remote-dev / WSL setups, where the localhost URL is what the user wants printed, not auto-opened — the shim suppresses the open when `$DISPLAY` is unset or `CODEWIKI_NO_OPEN` is set.

Considered options:

- **Hosted web service.** Rejected outright: the app needs the user's local filesystem and PATH; there is nothing for a server to do remotely.
- **Standalone binary via Node SEA / pkg.** Rejected for v1: per-release packaging burden and no audience-reach upside (target users have Node). May revisit if we want to broaden audience past developers.
- **Electron / Tauri.** Deferred to v1.x or v2: the polish gain is real for a destination users return to daily, but the v1 work is in proving the wiki itself is worth returning to. Wrap when v1 is loved.
- **Editor extension (VS Code / JetBrains).** Rejected: locks to one editor and the locked reader shape (ADR-0005) is full-page — it does not shrink well into a webview panel.

A direct consequence of this ADR: shipped builds contain only product routes. The original routes under `src/app/prototype/*` were removed once the MDX renderer and docs-site reader shipped; their durable design decisions remain in ADR-0004 and ADR-0005.
