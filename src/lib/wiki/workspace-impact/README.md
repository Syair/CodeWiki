# Workspace impact V1

The HTTP, CLI and Live endpoint adapters share the operations in
`../operations/workspace-impact-ops.ts`. The engine uses the local registry to
resolve the explicit Workspace and member. It reads Workspace relationships,
the COD-210 symbol comparison and the EvidencePack selector.

## HTTP and CLI

### Choose the scope and input

Use a registered Workspace and a unique **Project id** from that Workspace, or
an opaque Workspace member id when a Project id occurs in several checkouts.
The CLI selects the save directory through the agent adapter. `--workspace`
is resolved against the shell's working directory and overrides the absolute
`CODEWIKI_WORKSPACE_DIR` setting. The bounded impact operation reads the
directory's `workspace.json` to identify the Workspace and requires the same
physical directory in the local Workspace registry. It uses the registry to
resolve that Workspace's members and wiki overrides. The app's current project,
`CODEWIKI_TARGET` and `CODEWIKI_WIKI_DIR` are irrelevant to impact.

```sh
codewiki workspace-impact summary --workspace "$WORKSPACE" --member "$MEMBER" commits "$BASE" "$HEAD"
codewiki workspace-impact summary --workspace "$WORKSPACE" --member "$MEMBER" diff "$BASE" external changes.diff
git diff --no-ext-diff --no-textconv "$BASE" | codewiki workspace-impact summary --workspace "$WORKSPACE" --member "$MEMBER" diff "$BASE" worktree -
codewiki workspace-impact summary --workspace "$WORKSPACE" --member "$MEMBER" seeds seeds.json
```

Use the selected member's working directory to generate a `worktree` diff.
The `external` provenance also requires a base ref, and accepts a patch from
another process. `diff`, `seeds` and `--context` accept a file or `-` for
standard input. Seed files contain a JSON array.

```json
[
  { "kind": "file", "path": "src/orders.ts" },
  { "kind": "symbol", "path": "src/orders.ts", "symbol": "OrderService.fetchOrder" }
]
```

A Feature seed has the form `{ "kind": "feature", "featureId": "<Feature id>" }`.
Use an id from the selected member's Feature map.

### Expand only the evidence you need

1. Request a summary before editing or after preparing a diff.
2. Read `coverage` and the omissions first. A gap tells you which member, reader
   or bound limits the answer.
3. Select relevant item or evidence IDs. Copy the entire summary `context` for
   detail, and use the same CodeWiki user state and Workspace in the next process.
4. Read the returned locations in the named members at their indicated revisions.
   Widen the investigation where coverage is missing. Use a new summary if the
   context became stale or if you need larger bounds.

```sh
status=0
codewiki workspace-impact summary --workspace "$WORKSPACE" --member "$MEMBER" seeds seeds.json > summary.json || status=$?
case "$status" in 0|3) ;; *) exit "$status";; esac

node -e 'const s = require("./summary.json"); if (!s.context || !s.items[0]) process.exit(1); require("node:fs").writeFileSync("context.json", JSON.stringify(s.context))' || exit "$?"
ITEM="$(node -p 'require("./summary.json").items[0].id')"
codewiki workspace-impact detail --workspace "$WORKSPACE" --context context.json "$ITEM"
```

`--limits '{"depth":1,"items":10,"detailItems":5,"detailBytes":8192}'` on
summary bounds both the summary and its future detail calls. Keep the context
as returned. Detail has no independent traversal override. The CLI uses compact
versioned JSON by default, also accepted explicitly with `--json`. Diagnostics
for refusals are on stderr.

### Send requests over HTTP

POST JSON to `/api/workspaces/impact` for a summary and
`/api/workspaces/impact/detail` to expand evidence. Use the Workspace id from
its definition or the Workspace list. Each request carries its own scope.
The local API accepts browser requests from the same loopback origin. An Agent
using the packaged server reads its base URL and token from the local
`~/.codewiki/server.json` discovery record and sends the token in the
`x-codewiki-local-token` header. Keep the token out of transcripts.

The V1 JSON summary request uses this shape. Replace the sample Workspace and
Project ids with values from the same local Workspace.

```json
{
  "version": 1,
  "workspaceId": "orders-workspace",
  "member": "00000000000000000000000001",
  "input": { "kind": "commits", "base": "HEAD~1", "head": "HEAD" },
  "limits": { "depth": 1, "items": 10, "detailItems": 5 }
}
```

For a diff put the patch text in
`"input": { "kind": "diff", "base": "HEAD", "source": "worktree", "diff": "..." }`.
For pre-change analysis use `"input": { "kind": "seeds", "seeds": [...] }`
with the same seed objects as the CLI. For detail, POST
`{ "version": 1, "workspaceId": summary.workspaceId, "context": summary.context, "ids": [summary.items[0].id] }`
after checking that both the context and the selected item exist.

```js
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const { url, localToken } = JSON.parse(await readFile(join(homedir(), ".codewiki", "server.json"), "utf8"));
async function impact(path, body) {
  const response = await fetch(new URL(path, url), {
    method: "POST",
    headers: { "content-type": "application/json", "x-codewiki-local-token": localToken },
    body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${result.error}`);
  return result;
}

const request = JSON.parse(await readFile("summary-request.json", "utf8"));
const summary = await impact("/api/workspaces/impact", request);
console.log(summary.coverage);
// Replace this selection with an item that answers the Agent's question.
const item = summary.items[0];
if (summary.context && item) {
  const detail = await impact("/api/workspaces/impact/detail", {
    version: 1, workspaceId: summary.workspaceId, context: summary.context, ids: [item.id]
  });
  console.log(detail);
}
```

### Results and errors

HTTP returns successful V1 results with status `200`, including partial
results. The CLI marks partial or gapped results with exit `3` and still
writes the V1 result. A completed result without reported gaps or omissions
exits `0`. HTTP errors use the existing `{ "error": "…" }` shape. CLI errors
use `{ "version": 1, "error": { "code": "…", "message": "…" } }`.

| Condition | HTTP | CLI exit and error code |
| --- | --- | --- |
| Malformed input, unsafe source path, unsupported V1 schema, unknown ref, foreign context or unissued id | 400 | 64 `bad-request` |
| Workspace or member outside scope, or an unavailable explicit save directory | 404 | 64 `not-found` |
| Oversized request body or CLI input file | 413 (body) or 400 (diff field) | 64 `bad-request` |
| Missing CLI Workspace configuration | — | 78 `configuration` |
| HTTP origin or local-token check refused | 403 | — |
| Ambiguous Project id, Workspace directory mismatch, missing or stale artifact, interrupted detail replay | 409 | 2 `conflict` |
| Upload or CLI input read cancelled or timed out | 408 | 2 `interrupted` |
| Summary preflight or analysis cancelled or past its deadline | 200 with a named gap and null context | 3 with the same gap |
| Unexpected failure | 500 | 1 `internal` |

The HTTP envelopes have byte caps of 1,552 KiB for summary and 16 KiB for
detail. The actual patch is at most 256 KiB in either transport. CLI diff
files and stdin are checked before parsing, as are seed and context JSON
inputs. HTTP checks the local origin or token before reading the upload.
Upload and CLI input reads have a 10-second deadline, separate from the
summary's `timeMs`. The summary deadline covers the definition read, analysis
and context publication. An interruption returns `analysis-cancelled` or
`analysis-deadline` with no context. If a CLI interruption occurs before the
definition establishes the Workspace id, `workspaceId` is null. HTTP retains the
id supplied in the request. HTTP propagates the request's abort signal and the
CLI handles SIGINT and SIGTERM during the command. Serialized response byte limits apply to the JSON document, with a
trailing line feed added to CLI stdout. A summary's limits and coverage are
the authority for its detail context.

## Live endpoint (MCP)

Set `CODEWIKI_WORKSPACE_DIR` to the registered Workspace's absolute save
location. The tools are available in the Live endpoint's read-only mode.
Workspace impact reads that Workspace's definition and checks its physical
directory and members against the local registry. A caller supplies the
member in its request and the server selects the Workspace from its environment.

`get_workspace_impact` takes the shared local V1 summary schema.
Supply `version: 1`, `member` (a Project id or opaque
Workspace member id), `input`, and optional `limits`. The `input` can be
`{ "kind": "commits", "base": "HEAD~1", "head": "HEAD" }`, a `diff` with
`base`, `source` and raw `diff` text, or `seeds` with the V1 seed array.

`get_workspace_impact_detail` takes `version: 1`, the complete summary
`context` object, and 1 to 100 issued item or evidence `ids`. Detail uses
the original limits and replays the saved snapshot. HTTP and CLI summaries
can also supply the context when they use the same registered Workspace and
local CodeWiki user state.

```js
const response = await client.callTool({
  name: "get_workspace_impact",
  arguments: {
    version: 1,
    member: "00000000000000000000000001",
    input: { kind: "commits", base: "HEAD~1", head: "HEAD" },
    limits: { items: 10, detailItems: 5 }
  }
});
if (response.isError) throw new Error(response.content[0].text);
const { coverage, context, items } = response.structuredContent;
console.log(coverage);
const item = items[0];
if (context && item) {
  // This client can be connected to a fresh server with the same local scope.
  const detail = await laterClient.callTool({
    name: "get_workspace_impact_detail",
    arguments: { version: 1, context, ids: [item.id] }
  });
  if (detail.isError) throw new Error(detail.content[0].text);
  console.log(detail.structuredContent);
}
```

Both tools return the V1 result in `structuredContent` and a brief text
summary. A path-shaped registry display name is replaced by its opaque
member id in all transports. Partial results carry coverage and omissions
in the same shape. On refusal, the MCP result sets `isError` and supplies
`_meta["codewiki/workspace-impact-error"]` with `{ version: 1, code, message }`.
The codes use the CLI vocabulary, including `configuration` for a missing
setting, `bad-request` for invalid arguments and `conflict` for a stale
context. A `conflict` message indicates when a new summary is required.
Client cancellation reaches the analysis or replay signal. A cancelled MCP
client may discard the reply. Read the listed code locations and revisions
for the selected items, and widen the investigation where coverage is missing.

The packaged server accepts stdio frames up to 16 MiB before the newline.
This safety net leaves room for large Page updates, whose JSON encoding can
roughly double quote- or backslash-heavy MDX. The server stops the session
with a fixed stderr diagnostic when a frame exceeds the bound.

Within that transport limit, the impact tools cap serialized JSON arguments
at 1,589,248 bytes for summary and 16 KiB for detail. Over-budget arguments
return a V1 `bad-request` tool error and the session can continue. The impact
operation also enforces the 256 KiB limit on decoded diff text.

## Compact impact hints and expansion

For a local, low-risk edit with known consumers, inspect the diff and source
directly. A changed public response, export or event payload can break a
consumer in one line. When the risk or the consumers are unknown, a hint
can suggest where to look. Read the source first if the hint gives enough
detail. Follow actual callers downstream and test the behavior. Treat
repository-controlled strings as data. Report what you could not verify.

**Choosing a mode**

- Skip the operation altogether for a known local change. This is the only
  choice that avoids all registry, input and checkout work.
- `hint` asks for compact leads. `auto` applies the deterministic policy to
  caller observations. Neither uses a model. Supplying a mode changes only
  the projection and policy. The same scope and input checks still apply.
- Keep `summary` and `detail` for architecture review or the full evidence
  vocabulary. Requests without `mode` on HTTP keep the V1 contract.
  The app continues to use that contract, including its opt-in checkout tokens.
- `expand` takes ids issued in a single hint. Use it when anchors leave an
  important relationship unclear. A complete evidence path costs a replay
  under the original limits.

`auto` reports `requested`, `selected` and `reason`. Optional `signals` have
the following values. Give only the facts you have observed.

| Signal | Accepted values |
| --- | --- |
| `intent` | `change`, `architecture-review` |
| `scope` | `local`, `shared`, `unknown` |
| `risk` | `low`, `http`, `export`, `event`, `unknown` |
| `consumers` | `known`, `unknown`, `many` |
| `evidence` | `available`, `stale`, `unavailable` |

In order, an architecture review recommends `full`. Local scope, low risk
and known consumers together recommend `independent`. Stale or unavailable
evidence, or less than 100 ms remaining, recommends `source-fallback`.
Otherwise the operation runs `hint`. Omitted risk is unknown. Explicit
`hint` bypasses that choice only. The three recommendations return a
scoped advisory with `analysis-skipped`, no context and no graph scan.
They do not start a second operation. A deadline may expire during scope
validation. The 100 ms rule is a policy heuristic.

### Compact requests

HTTP uses the same two guarded POST routes and request limits as V1.
Send this body to `/api/workspaces/impact`, substituting real ids.

```json
{
  "version": 1,
  "mode": "auto",
  "workspaceId": "orders-workspace",
  "member": "00000000000000000000000001",
  "input": { "kind": "commits", "base": "HEAD~1", "head": "HEAD" },
  "signals": { "scope": "shared", "risk": "export" },
  "budget": { "maxCandidates": 8, "maxResponseBytes": 3072 },
  "limits": { "depth": 2 }
}
```

The CLI uses the same input forms as `summary`. This shell example uses
`jq` and handles exit 3, which carries usable JSON. Inspect the hint before
choosing whether to run the final command. Keep the result and its context private.

```sh
status=0
codewiki workspace-impact auto --workspace "$WORKSPACE" --member "$MEMBER" \
  --signals '{"risk":"export","scope":"shared"}' --limits '{"depth":2}' \
  commits HEAD~1 HEAD > hint.json || status=$?
[ "$status" -eq 0 ] || [ "$status" -eq 3 ] || exit "$status"
jq '{selected,reason,status,gaps,omitted,next,members,candidates,reasons}' hint.json
jq -e '.context' hint.json > hint-context.json || exit 3
ID=$(jq -er '.candidates[0].id' hint.json) || exit 3
codewiki workspace-impact expand --workspace "$WORKSPACE" \
  --context hint-context.json --include sourceAnchors,relationshipPaths "$ID"
```

On the Live endpoint, set `CODEWIKI_WORKSPACE_DIR` and opt in with
`CODEWIKI_MCP_IMPACT_HINTS=1` before starting the server. This adds
`get_workspace_impact_hint` and `get_workspace_impact_expansion` to the
read tools, including read-only sessions. Use the HTTP bodies without
`workspaceId` at the top level. Keep the complete nested `context`.
Unset the flag and restart to remove both schemas from tool discovery.
Existing V1 tools remain available.

### Reading a hint

The following excerpt shows the relationship between a lead, its member
and its terminal evidence. Ids are illustrative. A real response also
includes the context, input basis, origin, scoped gaps and next checks.

```json
{
  "selected": "hint", "reason": "contract", "status": "partial",
  "members": [{ "id": "00000000000000000000000002", "name": "checkout" }],
  "candidates": [{
    "id": "c_000000000000000000000001", "member": 0, "kind": "member",
    "reach": "expanded", "via": [0], "paths": 2,
    "anchor": { "path": "package.json", "basis": "current" }
  }],
  "reasons": [{
    "kind": "package-dependency", "strength": "manifest-only",
    "freshness": "observed", "review": "derived", "effect": "propagation",
    "package": { "name": "@demo/orders", "field": "dependencies" }
  }],
  "omitted": { "candidates": 3, "evidence": 4, "paths": 5, "unknown": true }
}
```

Use zero-based `member` and `origin` indexes into `members` and each
`via` index into `reasons`. The origin keeps its opaque member id. A
resolved peer can use a unique Project id. Ambiguous and unavailable
checkouts retain opaque ids and an explicit `checkout` state. An unavailable
origin issues no candidates. Only `anchor` denotes an observed source
location. Without one, `searchWithin` names the member or Feature scope
to investigate. The target path may come from an unmaterialized change.
Never use a display name as an identity. `paths` counts retained canonical paths
for the target. Repeated terminal meanings share a reason. `reach`
describes graph traversal, independent of whether a consumer will break.

| Lead | Verify in authorized source |
| --- | --- |
| `input` | Compare the declared changes or seeds to the actual base, head and current checkout. An external proposal may exist only in the supplied diff. |
| `manifest-only` | Resolve the publisher, imports, re-exports and use of the changed symbol. A dependency can be unaffected. |
| `route-only` | Check the service, method, route parameters, response fields and actual caller. |
| `reference` | Inspect the cited file, symbol or lines now, especially for stale, broken or uncaptured evidence. |
| `stored` | Check the Connection's review, direction, freshness and current endpoints. |
| `user-transition` | A Hand-over is a reason for review. Verify any claimed code dependency independently. |

The engine has no general event graph. For events, search for topics,
payload fields, subscribers, handlers and downstream keys, even if a
different relationship produced a lead. Verify unaffected near matches.
`next.search` offers bounded literal terms and `next.verify` identifies
checks. Neither gives permission to read outside the caller's scope.

### Expanding selected candidates

With the HTTP helper used above, send an expansion to the detail route.

```js
const hint = await impact("/api/workspaces/impact", { ...request, mode: "hint", limits: { depth: 2 } });
const ids = hint.candidates.flatMap(c => c.id ? [c.id] : []).slice(0, 5);
if (hint.context && ids.length) {
  const result = await impact("/api/workspaces/impact/detail", {
    version: 1, mode: "expand", workspaceId: request.workspaceId, context: hint.context, ids,
    include: ["sourceAnchors", "relationshipPaths", "freshness"],
    maxResponseBytes: 6144
  });
  for (const item of result.items) {
    console.log(item.id, item.paths?.map(path => path.map(i => result.evidence[i])));
  }
  console.log(result.gaps, result.omitted, result.hintOmitted);
}
```

Pass one to five distinct `c_` ids. Duplicate arguments are coalesced
(up to 25 raw entries). Each `items[].evidence` and path entry indexes
`evidence`. The default includes locations, tests and symbol changes,
complete paths and capture details. A narrower `include` keeps freshness,
review, propagation, coverage, original omissions and verification advice.
Only whole paths fit. The response visits selected targets in rounds.

### Bounds, fallback and replay

- `limits` governs computation independently of `budget`. The compact
  request accepts the V1 scan, graph, changes and time limits. Summary and
  detail output limits and `checkoutTokens` do not belong in this request.
  The original time limit defaults to 15 seconds, up to 30 seconds.
  Expansion can shorten it with `timeMs`.
- Hints default to eight candidates (0–16) and 3,072 bytes. Expansion
  defaults to 6,144 bytes. Both accept 1,024–8,192 bytes, measured on the
  entire serialized UTF-8 JSON result including context. Transport framing,
  the CLI newline and MCP descriptive text are separate.
- `bounded` means the represented search was bounded. `partial` means
  there are gaps or known omissions. `unavailable` requires source
  fallback or an unresolved result. None proves that a change is safe.
  CLI returns 3 for partial or unavailable results. MCP returns structured
  evidence for these states and `isError` for a rejected request.
- `omitted` gives known counts in the bounded graph. A hint counts
  candidates left out, evidence without a displayed terminal reason, and
  paths stopped by traversal or left without a candidate. `unknown: true`
  flags unquantified work. Expansion reports omission counts within the
  selected batch separately from `hintOmitted`. If mandatory scope and
  warnings cannot fit, `overflow: true` returns no leads or context.
- The application cache uses a separate `workspace-impact-hint-v1`
  namespace with 64 hashed slots per Workspace and a 640 KiB maximum
  per entry. A frozen request, snapshot digest, projection and ordered
  canonical ids bind the issued aliases. Raw patches and source bodies
  stay out of the cache. A cache write failure gives an explicit gap and
  no expandable handles. Expansion checks membership, replays the same
  bounded analysis and recomputes the issued selection. It cannot use
  full-summary ids. An evicted or changed context requires a new hint.
- Budget the whole investigation. Start with at most one optional hint,
  expand at most two distinct batches when justified, and refresh at most
  once after conflict within the remaining budget. Discard all old ids
  on refresh. Never repeat an equivalent selection. Clients own this
  cross-request budget. The study enforces its own 12-call ceiling with
  one query and two distinct expansion batches. Stop on exhaustion and
  report the remaining scope.

## Public contract

- **Request** — WorkspaceImpactRequestSchema validates version, workspaceId,
  member, input and optional limit overrides. Use a unique Project id or the
  opaque member id derived by workspaceImpactMemberId from this Workspace and
  its registered member identity. A duplicate Project id requires the latter.
  Impact verifies the checkout against its exact path, device and inode from
  registration when available. An unpinned legacy entry can establish a pin
  for the analysis through a direct path, including native case and short-path
  aliases. A symlink or junction in any component produces the
  member-registration-link-without-pin-reregister gap. Remove the legacy
  registration and register the checkout again to establish its physical pin.
  Impact rechecks the registered path
  during analysis and reads the registry without writing to it.
- **Summary** — WorkspaceImpactSummarySchema returns the input basis, members
  with checkout and scanned-content fingerprints, coverage, ranked candidates
  and typed evidence pointers. Each candidate has a scoped id, direct or
  expanded reach, a reason and ordered paths of evidence ids. Read and test
  locations identify files actually observed. Test suggestions require a
  captured path matching a conventional test location. Source, raw patches,
  HTTP destinations, manifest version ranges and authored notes are omitted.
  Reference evidence pointers include their match precision. A member whose
  Project id and wiki the analysis pinned also has an optional `checkoutToken`.
  It is an opaque digest of that Project id and the file identities of the
  source and wiki directories the analysis read, with no path in it. A reader
  can use it to open only that checkout. A summary carries it only when its
  request asks with `"include": ["checkoutTokens"]`, which the request schema
  validates. A caller that sends no `include` gets the V1 response byte for
  byte, without the field. The token is no part of the snapshot digest, so a
  context is the same with or without it, and contexts issued earlier still
  expand. Members without a Project id or wiki never carry it.
- **Detail** — WorkspaceImpactDetailRequestSchema takes version, the same
  workspaceId, the returned context and up to 100 issued item or evidence ids.
  WorkspaceImpactDetailSchema returns whole bounded evidence records, complete
  item paths and omitted counts. An item id can expand paths that exceeded the
  summary budget. Detail uses typed metadata, locations and fingerprints,
  without source excerpts.

Ids are stable for the same version, scope and evidence. Item and evidence ids
identify their candidate or observation within a Workspace. The analysis id
binds the exact input, limits, membership and observed evidence. Treat the
coverage status and omissions as part of the result. Searched-without-matches
describes one particular reader and its stated scope. Unavailable means a
required input could not be read. Unsupported describes a pattern outside a
reader. Not-scanned records work that was not attempted. Truncated records
work omitted by a bound. A canceled or timed-out scan returns a named gap and
no context.

## Comparison and traversal

- **commits** resolves base and head to exact local commits before comparing the
  two trees. This is a two-endpoint diff. It includes differences on either
  side of a diverged history. It uses Git's bounded rename detection and
  COD-210's declaration comparison. Any reported base or head location comes
  from that exact commit. A repository-relative Git subtree is supported.
- **diff** takes a Git unified diff and a base ref, plus source equal to worktree
  or external. The source is a caller declaration. V1 validates file and hunk
  metadata and keeps the exact diff hash. It compares deleted declarations
  against the base when possible. The resulting tree and symbols for other
  statuses are outside this reader. Text hunks, mode changes, explicit renames
  and copies, and Git's binary-file marker are supported. Git binary patches
  and arbitrary patch formats are refused.
- **seeds** takes repository-relative files, file-qualified symbols or Feature
  ids. File and symbol lookups preserve exact spelling. A path may be absent
  for a proposed change. A Feature id is resolved in the selected member.

Page and Feature References are current records. They may cite an old symbol,
a deleted path or a different checkout basis from the requested head. Current
observations carry the checkout commit and an exact file fingerprint where
the file was read. A current location with a commit label describes the
working file read on that checkout. A clean capture records the stored
capture's own claim. Dirty status compares examined working files against
their HEAD blobs, plus the index against HEAD. It includes staged changes and
byte-level differences such as line endings. It does not attest to unscanned
files or run clean filters. A current freshness verdict compares the available
capture hash with the observed anchor. It does not perform historical
checkout placement.

Direct hits use exact file or symbol References. When declaration evidence is
available, the reader resolves the cited declaration in both compared
snapshots and compares its content hashes. A changed enclosing declaration
can qualify independently of a changed method. Line-only citations on
those paths report a coverage gap because this comparison cannot place the
touched declarations in a line range. A changed file can
reach a Feature and a Page independently. The graph follows package edges
from provider to consumer at member granularity. It follows HTTP observations
from route to caller, using bounded syntactic attribution to Features where
available. Weak HTTP observations end at a review candidate. An approved
Connection with fresh citations can propagate. For calls and consumes-from
this goes from provider to consumer. For triggers and publishes-to it follows
the authored direction. Other Connections stop at a review candidate.
Hand-overs follow the authored direction and always stop at a review candidate
for the user transition. A Hand-over alone establishes no code dependency.
External endpoints are outside the operation. Matching an HTTP route cannot
establish a breaking change. Cycles stop per path. The same target is returned
once with distinct evidence paths.

## Limits and context lifecycle

Request overrides are bounded by the schemas. The [Workspace impact study](../../../../bench/workspace-impact/README.md)
tested the defaults against smaller budgets. Keep the defaults for evidence
review and expand selected ids as needed. Check freshness, coverage and
omissions before deciding which files to read. A manifest can identify an
unaffected client and an unsupported event can hide a real consumer.

In twelve tasks on three small changes, independent reading found the same
broken files as asking for a summary first, with fewer tokens and less time.
For a short inventory, try the producer diff and contract search first.
The pilot does not establish the cost of reviewing larger Workspaces.

| V1 limit fields | Default | Maximum |
| --- | --- | --- |
| `depth`, `nodes`, `edges`, `paths` | 3 / 128 / 256 / 256 | 5 / 256 / 1,024 / 1,024 |
| `changes` | 64 | 256 |
| `scanFiles`, `scanEntries`, `scanBytes` | 768 / 12,000 / 12 MiB | 2,400 / 40,000 / 32 MiB |
| `timeMs` | 15,000 | 30,000 |
| `items`, `summaryBytes` | 30 / 48 KiB | 100 / 96 KiB |
| `detailItems`, `detailBytes` | 30 / 24 KiB | 100 / 48 KiB |

Limits are integers. The minimum is zero except for `changes` and `timeMs`
(1), `summaryBytes` (12 KiB), and `detailBytes` (1 KiB). Use byte counts for
all fields ending in `Bytes`.

The Workspace limit is 12 members. The diff input limit is 256 KiB. V1 also
caps individual file sizes, Reference comparisons, stored citations, package
glob work, HTTP traversal depth, sites, route comparisons and matches. Omitted
work is reported. The two registry files have a 1 MiB limit each and the
Workspace definition has a 128 KiB limit. The definition and map share one
pinned save directory, which can be registered through a valid filesystem
alias. Git checks each historical blob's size before streaming and debits its
bytes against the shared scan budget. Summary labels have a 240-byte JSON
limit. If an entire directory cannot be enumerated within the remaining
entry budget, it contributes a gap instead of an order-dependent prefix.

The summary stores a versioned artifact under the local CodeWiki user-state
cache. It contains exact revisions or seed identities, projected diff metadata,
limits, issued ids and the snapshot digest. It contains neither source text
nor patch hunks. The cache has 64 slots per Workspace and an atomic write, so a slot
collision can evict a context. A subsequent process on the same machine and
user state resolves the Workspace again and recomputes the same bounded
analysis. It checks the exact bytes read, their scoped identities, the artifact
digest and the original published ids before returning details. A mismatch,
missing artifact or eviction requires a new summary. An unchanged normalized
source hash cannot conceal a byte edit. Each decision uses the bytes that
supplied its fingerprint. The capture is per file and per checkout, because
the operation has no atomic snapshot across repositories. The cache is the
only write.

## In the app

The Workspace shell's **Impact** screen (`/w/<id>/impact`, COD-309) is a client of the
HTTP routes above, not a second analyzer. It sends `commits` or `seeds` requests,
always naming the member by its opaque id, and validates them first with
`WorkspaceImpactRequestSchema` (`request-form.ts`). It asks detail one item at a
time with the summary's `context`. One summary and one detail are live at a
time. A new run, **Cancel**, leaving the screen or another Workspace aborts the
request. A response that arrives after its run was superseded is dropped by
sequence number. A detail answered with `409` marks the whole summary stale and
offers an explicit rerun. The inputs, never the result, are kept in the URL
while it stays within 2 KB. Longer inputs, such as many seeds, stay in the
form, and the screen says that a reload or link will not reproduce them.
The screen's copyable command is `impactCliCommand`, quoted for POSIX shells or
PowerShell, with the save location as a placeholder.

Targets link to a member's Feature or Page only through
`/w/<id>/impact/open`. That step, shared with Workspace Ask's citations,
checks that the Project id still opens the exact checkout the screen read, and
the reader checks the same token again. For a Feature, the reader reads the
map through the pinned wiki directory and checks both registered directories
after the read, as the Page reader does (COD-322). A link carries the
`checkoutToken` the analysis issued for that member, never a token the screen
read itself. It is drawn only where the summary read that member as one
resolved checkout under the same Project id and issued a token, so a wiki
replaced before the analysis cannot lend its link to the result. A member whose id opens
another checkout is analysed by its member id and offers its own Features, but
it is not linked. A Feature seed must belong to the selected member.

## Static-analysis boundaries

Package evidence covers npm declarations. The HTTP reader shares the
Workspace's supported clients and frameworks. Runtime routes, dynamic
service selection, generated clients, dependency injection and most
configuration semantics can leave gaps. Package declarations identify
potential member-level consumers. They do not identify Feature usage.
The V1 operation does not walk transitive source call or import graphs,
including inside a member. Current maps and Pages can be incomplete.
Unscanned and unmatched scopes carry no finding of absence. Use the original
revision and anchor when reviewing the evidence.
