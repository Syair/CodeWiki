# Workspace impact V1

Import summarizeWorkspaceImpact, explainWorkspaceImpact and their schemas from
this directory. They use the local registry to resolve the explicit Workspace
and member. HTTP and CLI callers can invoke them from wiki/operations. This
layer can read Workspace relationships, the COD-210 symbol comparison and the
EvidencePack selector. These layers do not depend on it.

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
  Reference evidence pointers include their match precision.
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

These are unmeasured defaults. Request overrides are bounded by the schemas.

| Bound | Default |
| --- | --- |
| Expansion depth, candidate nodes, examined edges, retained paths | 3 / 128 / 256 / 256 |
| Changed paths or seeds analyzed | 64 |
| Source and Page file attempts, directory entries, bytes | 768 / 12,000 / 12 MiB |
| Operation deadline | 15 seconds |
| Summary items and serialized size | 30 / 48 KiB |
| Detail evidence records and serialized size | 30 / 24 KiB |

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
