# Annotator brief

Each annotator got this text, with its own checkout path, repository name and output file. `<id>` is the case id and `<x>` is `a` or `b`.

---

You are an independent annotator for a measurement study. Your job: read ONE repository checkout and list its **external dependencies**. Another annotator is doing the same job separately; do not look for or read anyone else's output.

**The checkout:** `bench/local/dependency-repos/<id>` (the public repository at a pinned commit).

**Hard rules**

- Read only files inside that checkout directory. Do NOT read, list or search anything else under the CodeWiki checkout (it holds the tool under test and other annotations; seeing them would spoil the study). No web access. Do not run the repository's code, install anything, or modify the checkout.
- Work from what the files prove, not from what you remember about the project.

**The question:** what does this repository's own runtime code talk to that it does not own?

**In:** third-party services (hosted APIs, sign-in providers, telemetry, email/SMS providers, payment, AI model APIs, and separate server products the operator runs beside the app); cloud products (AWS, GCP, Azure, Cloudflare, Vercel … products); databases, caches and search engines; queues, brokers and job services. Optional integrations count if their code ships in the repository.

**Out:** libraries and frameworks; development, test, CI and deployment tooling; generic protocols with no named vendor (SMTP, IMAP, OAuth, LDAP, generic webhooks to a user-supplied URL); anything that appears only in tests, fixtures, examples or documentation; links shown to users that the code never calls.

**How to look (be thorough — a second annotator's list will be compared with yours):** manifests (package.json, pyproject.toml, requirements, lockfile names only if needed); imports of client packages; calls with a generic HTTP client (fetch, axios, requests, httpx, urllib, curl) and the URL/host literals they use; settings, env examples, docker-compose and other configuration; integration/provider directories.

**For each dependency record:**

- `name`: the product's usual name (e.g. "Amazon S3", "Stripe", "PostgreSQL").
- `id`: lowercase kebab-case. Name the product, not just the vendor. Cloud products take a vendor prefix: `aws-s3`, `aws-ses`, `gcp-storage`, `azure-blob-storage`, `cloudflare-r2`. Others take the plain common name: `postgresql`, `redis`, `stripe`, `github`, `openai`, `sentry`. Use the vendor alone (`aws`) only when no product can be named.
- `aliases`: other ids the same thing could reasonably be given by someone else (e.g. for `google-sign-in`: `google-oauth`, `google-identity`). Be generous here.
- `kind`: one of `service` | `cloud` | `database` | `queue`.
- `vendor`: for a cloud product, the vendor id (`aws`, `gcp`, `azure`, `cloudflare`, `vercel`, …); otherwise omit.
- `reach`: how the code reaches it — `import` (application code imports a client package made for it), `declared` (a client package is in a manifest but never imported directly), `http` (called with a generic HTTP client), `config` (named only in configuration, settings or infrastructure files).
- `evidence`: 1–4 entries of `{ "path": "repo/relative/path", "line": N, "what": "short quote or description" }` proving runtime use.
- `confidence`: `high` | `medium` | `low` that this is a real runtime external dependency under the In/Out rules.
- `note`: one short sentence.

Also record borderline things you decided to leave out, in `excluded`: `{ "name", "reason" }`.

**Output:** write one JSON file at `bench/experiments/dependency-naming/annotations/<id>-<x>.json` with the shape `{ "repository": "<owner/name>", "annotator": "<x>", "dependencies": [...], "excluded": [...] }`. Validate that it parses as JSON.

**Your final reply must be exactly one line:** `done: N dependencies, M excluded → <path>`. Do NOT include the list or any dependency names in your reply — the coordinator must not see the answers yet.
