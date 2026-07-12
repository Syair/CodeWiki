# Cloud preserves the local execution plane and receives immutable wiki snapshots

**Status:** Accepted on 2026-07-12 in COD-74.

CodeWiki Cloud is an optional collaboration plane for the local CodeWiki engine. It does not replace the npm package, the configured local wiki store, or the local generation model. This ADR fixes the boundary required for the first hosted product slice while leaving later synchronization and hosted execution decisions open.

## Identity model

Three identities remain independent:

1. **Source root** — a machine-local directory containing the codebase being documented. Local CodeWiki uses it for source reads, Git operations, Drift, Coverage, and Agent execution. A filesystem path is not uploaded and is never Cloud identity.
2. **Wiki dir** — a machine-local directory containing the canonical editable MDX Pages, Routing map, and permitted assets. It may be inside the source repository, inside another repository, in a synced directory, or outside Git. It is not required to be beneath the source root.
3. **Cloud project** — a stable server-assigned identifier inside one Cloud workspace. It holds access control, immutable published snapshots, and collaboration state. Multiple machines may bind different local paths to the same Cloud project.

A local **Cloud binding** associates one Cloud project id with one `WikiTarget` (source root plus wiki dir). The paths remain only in the user's machine-local registry. Rebinding changes local locations; it does not create a new Cloud project or change Cloud identity.

Local CodeWiki remains fully usable while signed out, offline, or unbound. The wiki dir remains the canonical editable Page store. The MVP Cloud never edits or overwrites it.

## Wiki content write boundary

Canonical wiki content can be created or changed only through the local CodeWiki execution plane and the configured local wiki dir. Cloud teammates may read published immutable snapshots and use separate collaboration state such as comments and review marks, but they cannot create or revise Page content in Cloud.

The Hosted Team Workspace does not include browser editing, a Cloud-to-local proposal queue, or any other path that applies Cloud-authored content to the wiki dir. A future proposal feature would require a new product decision and project, and it must preserve one writable master: the local wiki dir.

## Revision and snapshot vocabulary

A **source revision** describes the source code cited by a publication. For a Git-backed source it contains a normalized repository identity when the user elects to share it, the source ref, and the exact commit SHA. The local absolute source-root path is never part of the value. A non-Git source cannot be published in the initial MVP because it lacks the stable source anchor required by current References.

A **wiki revision** is a deterministic digest of the publication manifest. The manifest contains:

- snapshot schema version;
- sorted Page entries, each identified by Page id and a digest of its validated MDX bytes;
- a digest of the canonical Routing map;
- sorted permitted asset entries with media type, byte length, and content digest; and
- the locked hosted-component vocabulary version.

The manifest uses one specified canonical serialization and digest algorithm. Machine paths, timestamps, uploader identity, source ref, and source revision are not inputs to the wiki revision: identical wiki content has the same revision across machines and retries. The source revision is recorded independently on every snapshot.

An **immutable snapshot** is the tuple `(cloudProjectId, sourceRevision, wikiRevision, manifest, content)`. Published content is content-addressed and never updated in place. A unique constraint on `(cloudProjectId, sourceRevision, wikiRevision)` makes retries idempotent.

Publication has two phases:

1. Upload and validate missing content into a non-current candidate identified by an idempotency key.
2. In one server transaction, verify the candidate is complete, insert the immutable snapshot if absent, and advance the Cloud project's current-snapshot pointer.

Readers resolve only committed snapshots. A failed or interrupted publication cannot expose a partial candidate or disturb the previous current snapshot. Unreferenced candidates and blobs may be garbage-collected after a bounded grace period.

## MVP data boundary

Publication is explicit and opt-in. Before the first upload, the local client presents the destination Cloud project, source identity/ref/commit, Page and asset counts, total bytes, and the categories below.

| Category | Uploaded in the MVP | Boundary |
| --- | --- | --- |
| Account and device-auth metadata | Yes | User id, session/device identifiers, issuance and expiry metadata; never a password or service-role secret. |
| Workspace and Cloud project metadata | Yes | Server ids, display names, membership, roles, binding verification value, and publication state. |
| Validated Page content | Yes | Complete MDX frontmatter and body for Pages included in the explicit publication. Page content may contain prose and selected source excerpts in CodeEmbed components, so it is treated as sensitive project content. |
| Routing map | Yes | Page ids, titles, slugs, hierarchy, References, Capabilities, and link metadata required by the hosted reader. |
| Permitted assets | Yes | Only assets referenced by the manifest, using an allowlist of supported media types and enforced per-file and per-publication size limits. Active formats such as HTML and SVG are excluded initially. |
| Source revision metadata | Yes | Optional normalized repository identity, source ref, exact commit SHA, and provider link metadata when configured. |
| Wiki revision and publication metadata | Yes | Manifest, digests, schema/component versions, created-at time, uploader id, idempotency key, and validation results. |
| Collaboration state | Yes | Invitations, membership, comments, review state, activity, and notification preferences, stored outside Page MDX. |
| Local filesystem paths | No | Source-root and wiki-dir paths remain in the machine-local registry and are never shown to workspace members. |
| Raw source repository or working tree | No | No repository archive, checkout, unreferenced file, Git object database, diff, or environment file is uploaded. |
| Local credentials and process state | No | Agent credentials, provider tokens, SSH keys, Git credentials, environment variables, logs, lock files, and local registry content are excluded. |
| Unreferenced wiki files | No | Drafts, temporary files, locks, caches, and assets absent from the manifest are excluded. |

The local publisher constructs the manifest from the resolved wiki dir, rejects path escapes and symlink escapes, validates every Page with CodeWiki's page schema, validates the Routing map against those Pages, and uploads only manifest-addressed bytes. No general directory-upload API exists in the MVP.

## Authentication and credential boundary

The local npm client uses a public OAuth/OIDC client with authorization-code plus PKCE and a browser-based sign-in. It receives only user-scoped, short-lived access credentials and a rotatable refresh credential stored through an operating-system credential store when available. Tokens never enter the wiki dir, source repository, project config committed to Git, command-line arguments, logs, analytics, or snapshot content.

The client is not trusted with a Supabase service-role key, database password, provider installation token, or signing key. Privileged credentials exist only in controlled server or worker environments. Logout and device revocation invalidate the corresponding refresh credential. Publication credentials are scoped to a user, workspace, Cloud project, and operation; later CI publishing uses a separate narrow credential rather than reusing an interactive session.

The redirect target is loopback or an app-owned callback with state, nonce, PKCE verification, and a short expiry. Local-only CodeWiki routes remain protected by their existing localhost boundary and do not accept Cloud bearer tokens as authority over the filesystem.

## Tenant isolation and authorization

Every tenant-owned table and object carries a workspace id; project-owned rows also carry a Cloud project id. Authorization is deny-by-default and evaluated server-side for every read and write. Database row-level security is defense in depth, not a substitute for application authorization. Object-storage keys are server-derived from workspace/project ids and content digests; clients do not choose arbitrary bucket paths. Downloads use short-lived authorized URLs or an authenticated proxy.

The MVP roles are owner, editor/publisher, and viewer. Only owners manage membership and deletion; owners and permitted publishers publish; viewers read and comment when the project policy allows it. Invitations grant nothing until accepted by the intended authenticated principal. Revocation must block new reads and invalidate newly requested download URLs immediately; already-delivered bytes cannot be recalled.

Cross-project identifiers are treated as untrusted input. Tests must prove that changing workspace, project, snapshot, Page, comment, invitation, or object ids cannot cross a tenant boundary, including through search, activity, and background jobs.

## Hosted MDX safety

Published MDX is untrusted input even when uploaded by a project owner. Cloud does not evaluate arbitrary JSX, JavaScript expressions, imports, exports, inline event handlers, raw HTML, or remote components. Publication parses and validates the document against a versioned locked component vocabulary and strict per-component props. The hosted renderer compiles through that constrained pipeline or renders a safe intermediate representation; it never executes publisher-supplied code.

Links and asset URLs are scheme-allowlisted. CodeEmbed text is escaped. Mermaid uses a sandboxed, pinned renderer with security mode enabled. Images are content-type checked, decoded defensively where practical, served from a separate asset origin with `nosniff`, and cannot become executable same-origin documents. The reader uses a restrictive Content Security Policy and no unsafe dynamic evaluation. Snapshot and component-schema versions let the reader reject content it cannot safely render.

## Retention, export, and deletion

The MVP retains committed snapshots until a project owner deletes the Cloud project; a later quota policy may bound non-current history but cannot silently remove the current readable snapshot. Failed candidates and unreferenced uploads have a short documented garbage-collection window. Security and audit events use a separately documented minimum retention and contain identifiers and outcomes, not Page bodies or credentials.

Project deletion is an explicit owner-only operation with reauthentication and confirmation. It immediately revokes access, disables publication credentials, and queues tenant-scoped data and objects for deletion. The product reports deletion progress and the bounded backup-expiry window. Before destructive deletion, an owner can export Pages, the Routing map, permitted assets, snapshot metadata, and collaboration data in documented formats. The local wiki dir is never deleted by a Cloud action.

## Lightweight threat model

| Threat | MVP control |
| --- | --- |
| A malicious or compromised client asks for another tenant's data | Deny-by-default server authorization, workspace/project scoping, RLS, derived object keys, and negative cross-tenant tests. |
| A leaked user token publishes or reads private content | Short-lived scoped access, protected refresh storage, device/session revocation, audit events, and no service-role credential in the npm package. |
| A crafted wiki path escapes the configured wiki dir | Resolve and validate manifest paths and symlinks locally; the server accepts named content objects, not filesystem paths or directory traversal. |
| Uploaded MDX executes code in a reader's browser | AST/schema allowlist, no arbitrary JSX/JS/imports/raw HTML, sandboxed diagrams, escaped code, restrictive CSP, and separated asset serving. |
| Retry or concurrency exposes a partial/corrupt snapshot | Content addressing, idempotency constraint, server-side manifest validation, and transactional current-pointer advancement. |
| Tampered upload differs from the manifest | Digest and byte-length verification before commit; reject unknown or missing entries. |
| Shared links or revoked invitations retain access | Private-by-default projects, accepted-principal membership, authorization on every read, short-lived asset URLs, and immediate revocation for future requests. |
| Sensitive local data is uploaded accidentally | Explicit preview/consent, category allowlist, manifest-only upload, no raw-repository API, secret-pattern warnings, and local paths excluded from payloads and telemetry. |
| Deletion leaves accessible data or backups indefinitely | Immediate authorization tombstone, tenant-scoped deletion job, bounded backup retention, observable completion, and audit trail. |
| Logs or analytics become a shadow content store | Structured redacted logging; no tokens, local paths, Page bodies, source excerpts, or signed URLs. |

## Deferred decisions

This ADR does not choose an implementation for:

- bidirectional synchronization or browser editing of canonical local Pages (excluded from the Hosted Team Workspace);
- conflict resolution between local and Cloud content;
- Cloud-to-local proposals (deferred to a separate future product decision and project);
- hosted generation, repository checkout, sandboxing, or Agent execution;
- raw source ingestion or semantic indexing across repositories;
- Git-provider installation permissions and CI credentials;
- snapshot-history limits, paid quotas, billing, or legal retention by plan;
- public sharing or anonymous access;
- end-to-end encryption or customer-managed keys;
- multi-region residency, disaster-recovery objectives, and regulated-compliance programs.

Each requires its own evidence and ADR. None may silently weaken the local-first boundary, make Cloud availability a prerequisite for local use, or turn the Cloud copy into an equal writable master.

## Consequences

- The first Cloud tracer can be thin but must exercise real user auth, project-scoped authorization, content validation, immutable persistence, and a safe reader.
- Source-root and wiki-dir paths stay machine-local; reconnecting another machine binds new paths to the same Cloud project.
- Publication code is a separate adapter over existing wiki-domain reads. Existing local routes, MCP tools, generation, Coverage, Drift, and filesystem writes remain operational without Cloud configuration.
- The Cloud database and object store are collaboration infrastructure, not the canonical authoring store.
- Later features build on snapshot ids and collaboration state rather than mutating published MDX in place.

## Considered and rejected

- **Cloud as the new canonical wiki store.** Rejected: it breaks offline/local-only use and creates two writable masters before conflict semantics exist.
- **Require the wiki dir inside the source repository.** Rejected: contradicts `WikiTarget` and ADR-0023; users may keep the wiki anywhere.
- **Upload the source repository to enable hosted features.** Rejected for the MVP: unnecessary for publish/read/comment and materially enlarges the security boundary.
- **Ship a service-role credential in the npm package.** Rejected: public clients cannot keep a privileged secret.
- **Render published MDX with the local unrestricted build pipeline.** Rejected: hosted content crosses a tenant and browser trust boundary and must use the locked safe subset.
- **Mutable snapshot rows and Pages.** Rejected: retries, readers, history, and auditability all require immutable revisions and atomic pointer changes.
