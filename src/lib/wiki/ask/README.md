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
must be nonempty. An id that is no current member's returns `scope-changed`,
as for a selected project that has since left the Workspace.

Every response carries `authority`: an opaque digest of every member of the
Workspace, selected or not, the Project id each is searched under, and the
source and wiki directories behind it (null when the turn ended before its
members were read). It is the same for every subset. Send it back as
`scope.authority`: the last answer's with a follow-up, or, on a conversation's
first turn, the one `readWorkspaceAskRoster` read together with the roster
the caller showed, from the same read of the membership and every checkout. When the members or their checkouts no longer match it (a
member added or removed, a shared Project id rebound, a checkout moved), the
turn returns `scope-changed` before retrieval, the transcript or an Agent.
Callers that never send it keep the earlier behaviour. The optional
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
Each Page has the `memberId` of the member that supplied it, since two
checkouts can hold one Project id, the opaque `checkout` token of the very
checkout it was read from, a storage `slug`, title and canonical
`/p/<projectId>/wiki/…` URL. Quotes carry the same Page identity and a whitespace-folded verbatim
check against both the supplied passage and the owning Page's prose. A caller
can resend earlier turns with their questions and namespaced Page references.
The Agent receives the last six questions and the references that resolve in
the current retrieval snapshot. Earlier answer prose stays with the caller.
Completed turns can also return `insufficient-evidence` or a structured
`failed` reason with coverage. Malformed requests return HTTP errors.

## In the app

The Workspace shell offers Workspace Ask as a panel over every Workspace
screen and as the full page at `/w/<id>/ask` (COD-305). Both read one
in-memory store (`src/components/wiki/ask-store.ts`) that holds one
conversation per scope. A scope is a project, by the Project id its reader
URL names, or a Workspace, by its id, each member id with the Project id that
opens its own checkout, and the explicit Project id subset. A turn sends only
the answered turns of its own scope, with the `authority` of the last answer,
or before one the authority the shell read with its roster. The shell enables
asking only once it holds that authority. A reply whose authority is null (the
server could not read the scope) is shown with its own message; only an
explicit `scope-changed`, or a computed authority that differs, restarts the
conversation.
Each request freezes its scope and context. Changing the selection, the member
list or a member's opening id cancels the old scope's pending request, and a
late answer to a cancelled or cleared turn is discarded.

When the server returns `scope-changed`, or an answer's coverage, authority
or citation owners do not match the conversation (a Page from a member whose
checkout the shell did not read its Project id opening), the conversation
restarts. Its earlier turns
stay on screen and are no longer sent. The shell reads the members again, and
the question goes back to the field. The shell's layout supplies the members
with `readWorkspaceAskMembers`.

A citation is named by the member that supplied it. It links only where the
shell read that its Project id opens that member's checkout. The link goes
through `/w/<id>/ask/open`, which checks the owner again when the link is
followed (`resolveWorkspaceAskCitation`). It redirects to the Page only while
the id still opens that member's checkout and that checkout's token still
equals the token the citation saved when the answer was grounded. A copy
registered at the member's former path, or a wiki the project was repointed
to, is the same member id but another token, and is refused. The redirect adds
`checkout=<token>`: an opaque digest of the Project id and the file identities
of that checkout's source and wiki directories (`checkout-token.ts`). The Page reader, given the token,
serves the Page only when the checkout it is about to read has that token, and
otherwise shows the same refusal, so a rebinding between the two requests
cannot open another checkout. Without the token the reader serves as before.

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
