# Workspace Ask

Send a stateless `POST /api/ask` with a question and `scope`. Existing project
clients can omit `scope` or send `{ "kind": "project" }`. The project header
continues to select the Project Ask target.

```json
{
  "scope": { "kind": "workspace", "workspaceId": "<Workspace id>" },
  "question": "Where does the invoice approval status come from?",
  "context": { "projectId": "<Project id>", "featureId": "<Feature id>" },
  "agentId": "deepseek"
}
```

Omit `scope.projectIds` to search every eligible member. A supplied array
must be nonempty and contain only current member Project ids. The optional
`context` carries a project, an optional Feature and an optional label.
Context guides synthesis without changing the member selection. The optional
`agentId`, `model` and `effort` select a configured API Agent. CodeWiki
defaults to the first available API Agent and returns `unsupported-agent`
for CLI Agents.

`WorkspaceAskResponse` returns the explicit scope, Agent metadata when
available, and coverage for the selected members. Each member has an opaque
`memberId` independent of whether its wiki has a Project id. A member can be
`unavailable`, `not-searched`, `no-matches` or `matched`. Gaps and truncation
apply in addition to the search status. `matches` counts candidates up to the
search lookahead, and `passagesSent` counts text records sent during the turn.
`coverage.partial` also marks refused references and interrupted turns.
When bounded policy reads cannot rule out another checkout with the same
Project id, affected members report `canonical-checkout-unverified`. If that
prevents all searches, the turn returns `scope-unavailable`.

An answered turn includes an answer and Pages keyed by `{ projectId, pageId }`.
Each Page has a storage `slug`, title and canonical `/p/<projectId>/wiki/…`
URL. Quotes carry the same Page identity and a whitespace-folded verbatim
check against both the supplied passage and the owning Page's prose. A caller
can resend earlier turns with their questions and namespaced Page references.
The Agent receives the last six questions and the references that resolve in
the current retrieval snapshot. Earlier answer prose stays with the caller.
Completed turns can also return `insufficient-evidence` or a structured
`failed` reason with coverage. Malformed requests and unknown member
selections return HTTP errors.

## In the app

The Workspace shell offers Workspace Ask as a panel over every Workspace
screen and as the full page at `/w/<id>/ask` (COD-305). Both read one
in-memory store (`src/components/wiki/ask-store.ts`) that holds one
conversation per scope. A scope is a project, by the Project id its reader
URL names, or a Workspace, by its id, its member ids and the explicit Project
id subset. A turn sends only the answered turns of its own scope. Each request
freezes its scope and context. Changing the selection or the member list
cancels the old scope's pending request, and a late answer to a cancelled or
cleared turn is discarded. An answer whose coverage lists a member the frozen
scope did not have, or omits a member an all-member scope had, is set aside
rather than added to the transcript. The shell's layout supplies the member
ids with `readWorkspaceAskMembers`. Citations link only where the shell read
that the Project id opens the member's own checkout.

## Retrieval limits

These defaults have yet to be measured on real models or wikis. Server callers
can override `DEFAULT_WORKSPACE_ASK_LIMITS` per turn.

| Budget | Default per turn |
| --- | --- |
| Run duration | 90 seconds, including checkout resolution, retrieval, Agent work and publication checks |
| Wiki scans | 4,096 directory entries, 128 attempted Page reads, 8 MiB charged across members |
| Page size | 64 KiB per file |
| Agent retrieval | 8 tool calls, with batch reservation |
| Evidence payload | 24,000 serialized characters across preload and tool replies |
| Provider | 8 requests across all rounds and retries, 12,000 estimated input tokens per request, 2,048 output tokens per request |

The Workspace definition permits up to 12 members. Checkout lookup can check
up to 64 registrations on the machine, including duplicate holders outside the
Workspace. Registry and binding files are capped at 1 MiB each. Workspace
definitions are capped at 128 KiB and wiki policies at 32 KiB. Binding lookup
uses a read-only state snapshot. The endpoint accepts up to 768 KiB of JSON
and allows 15 seconds to read it.

Ask divides directory enumeration across eligible members and reads the
sorted Page filenames round-robin. A listing that hits its limit is reported
as unavailable. A large Page, failed read or missing canonical Page id leaves
a gap. The bounded scan produces an in-memory Routing map per member.
This can miss relevant Pages beyond the scanned prefix. It refuses duplicate
Page ids found in that prefix. It can also redact path-shaped text before
ranking and synthesis, including authored text that resembles an absolute path.

Lexical body search seeds the turn with up to two passages per member, up to
480 characters each. The best passage from each member goes first. An API
Agent can refine the query or read up to 12 prose sections with up to 3,200
characters from a scoped Page. A turn with no usable passage ends without an
Agent request. Workspace Ask reads Page prose and routing identity. Feature
maps, relationship graphs, git and source files supply no answer evidence.

CodeWiki pins the physical wiki directory through each Page read. Before
returning a citation, it reads the cited Page and earlier filenames in the
reader's slug order. The same directory and file-count limits apply to this
check. Its byte allowance equals eight Pages at the per-Page cap, plus eight
lookahead bytes. Each read's lookahead counts toward that allowance. It omits citations whose
canonical slug cannot be established and reports `canonical-page-unverified`.
CodeWiki also rechecks membership and Project id openings. It rereads the
registry and any binding state twice against the snapshot used to resolve
those openings. A mismatch allows one retry against that same snapshot.
If either comparison still fails, or an evidence owner has left or changed
checkout, the turn returns `scope-changed`. After the scope check, CodeWiki
rechecks the bounded filename prefix and captured file stamps before returning
surviving citations. These are read-only checks. A change after a file's last
reread and before the response is sent can go undetected.
