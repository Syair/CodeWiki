# ADR-0059: Wiki updates are captured on the code trunk and integrated by review

Status: Accepted (2026-10-05; proposed 2026-09-23)

> **Amended by [ADR-0065](0065-a-single-writer-wiki-needs-no-review-gate.md) (2026-10-05): review is optional for a single writer.** A wiki update may reach the trunk by a direct commit and push; `codewiki pr` is an optional helper. The capture rules (I2, I6, the Trunk basis, both shapes, `code.root`, the Missing-evidence confirmation, Unattended authority) are unchanged. The Integrity check ([ADR-0064](0064-the-integrity-check-guards-wiki-prs.md)) and unattended sweeps ([ADR-0063](0063-unattended-wiki-sweeps-for-a-wiki-repository.md)) are deferred, so every mention of them below describes a deployment with a second writer.

> **Amended (2026-11-14): the unshipped reservations are released.** `check-writes`, `attestations`, `acknowledge` and `normalize` are no longer reserved names. The first two belong to the deferred Integrity check, and `normalize` served a one-time regeneration. A command that ships later reserves its name when it lands.

> **Builds on [ADR-0040](0040-freshness-anchors-are-trunk-only.md)** and keeps its rule: new evidence is captured only on the trunk. This ADR adds what that rule needs once the trunk is protected and a team's wiki lives in a repository of its own; [ADR-0064](0064-the-integrity-check-guards-wiki-prs.md) holds the check that guards the resulting wiki PRs.
>
> **Amends** [ADR-0040](0040-freshness-anchors-are-trunk-only.md), [ADR-0041](0041-lag-is-the-page-level-trust-signal.md), [ADR-0047](0047-page-writes-flow-through-one-publication-module.md), [ADR-0048](0048-role-decides-the-coarse-drift-roll-up.md), [ADR-0039](0039-incremental-page-refresh-and-explicit-revalidation.md), [ADR-0023](0023-wiki-output-location-override.md), [ADR-0020](0020-live-agent-endpoint-is-a-stdio-mcp-server.md), [ADR-0025](0025-capability-reuse-index.md), [ADR-0027](0027-direct-authoring-replaces-expansion-on-the-live-endpoint.md), [ADR-0028](0028-drift-repair-at-the-point-of-change.md), [ADR-0008](0008-distribution-as-npm-package.md) and CONTEXT.md, listed at the end. Each amendment lands with the phase that implements it (P5, P5b, P6, P7); until then those ADRs read as written. ADR line numbers refer to main at cba7648.

ADR-0040 assumed one clone holding both the code and the wiki. Two decisions of 2026-09-23 break that for teams: **trunks are branch-protected, so every wiki update arrives by PR**, and **the team deployment is a separate wiki repository**, the shape CONTEXT.md:10 already calls ordinary. A clone's code checkout (C) and wiki checkout (W) then move independently, and a teammate can pull W past the code their C holds. Today's checks were written for neither case:

- Capture checks only the *local* trunk's first-parent line (`publication.ts:285-349`, through `git.ts:333-351`), so an unpushed commit passes and a squash merge strands it.
- Stamping is unconditional (`publication.ts:518-535`), so an older C can move a Page's evidence backward.
- Drift reads the working tree, so an older checkout reports Stale or Broken for code the trunk has since changed.
- Lag reads only `refs/heads/<trunk>` (`lag-trunk.ts:53-72`) and `resolveTrunk` refuses a clone without it (`policy.ts:169`), so a stale local `main` reads Lag Unknown and recommends revalidating a healthy Page (`lag.ts:131-137`; `freshness-verdict.ts:127-140`).

## Decision

**Every wiki write is captured on the code trunk, never behind the evidence it replaces, and reaches the wiki's trunk only through a reviewed PR.** CodeWiki reads git state: it never fetches refs or commits, never fetches lazily, and fetches historical blobs only when a caller explicitly asks ([ADR-0061](0061-new-dependents-are-an-import-bound-facts-first-signal.md)).

### Two deployment shapes, derived rather than configured

- **In-repo shape**: the wiki dir belongs to C's own repository (`git -C <wikiDir> rev-parse --show-toplevel` equals C's top level, no path component is a gitlink, and `git check-ignore` does not ignore it), so Pages travel with the code commits; lying inside C's work tree is not enough. It stays the single-user default and ADR-0023's fallback: capture on the trunk, then `git switch -c` and a PR. CodeWiki's own `.codewiki/`, the worked example and e2e fixture, stays in it and attests and acknowledges on the trunk before branching.
- **Wiki repository**: every other wiki dir, including a W cloned inside C's work tree without an ignore rule or added as a submodule (both allowed with a soft warning, ADR-0023:59). It is the team shape: a repository W with its own protected trunk, located per clone through `outputPath`, `CODEWIKI_WIKI_DIR` or `--wiki`. Its PRs never touch C, so a W merge adds 0 Lag.

The shape is derived from the **WikiTarget** in each operation, never passed or declared. **There is no CodeWiki configuration in C**: a C→W dispatch workflow is optional and user-installed, and ADR-0023:70 stands.

A wiki repository's `policy.json` records C's identity as `code.root`, the full sha of the first-parent root of C's trunk, written by the first interactive stamping write, never an unattended one. Every read and write checks it after the shallow test (`merge-base --is-ancestor <code.root> <basis tip>` behind a non-fetching presence check, memoized per tip), so a mis-pointed `CODEWIKI_TARGET` is one configuration error naming it, not every Page reading as missing evidence; a shallow clone gets the basis fact "unverifiable (shallow)". An in-repo wiki cannot be mis-pointed and never gains the key. Where a wiki repository lacks it (only unattended writes so far, or an existing ADR-0023 `outputPath` wiki), reads carry the basis fact "code identity not recorded", `check-writes` warns rather than fails, a mis-pointed target goes uncaught, and the migration runbook commits the key.

**W is bound to C's clone, not to one checkout.** A call or process cwd in any linked worktree sharing `CODEWIKI_TARGET`'s `git rev-parse --git-common-dir` uses the same W, with that worktree's top level (`git rev-parse --show-toplevel`), never the cwd itself, as the source root; Drift, `check_drift`'s dirty default (`health-tools.ts:175-177`), placement and I2 then run in the caller's worktree. This relaxes the per-call cwd rejection in the agent adapter and drift nudge (`wiki/target.ts:142-149`; `bin/codewiki-drift-nudge.mjs:56-61`; ADR-0020:7; CONTEXT.md:126) and ADR-0023:57's hard error for a second project on the same wiki dir (`registry.ts:539-549`); the wiki-dir write lock serializes writes across worktrees.

### Stamps, Commit carries and the Trunk basis

Only named Publication intents write commit-valued fields. A **stamp** is the commit a write attests and must pass I2 and I6; a **Commit carry** copies or deterministically derives a value the Page, or a Page it dissolves, already holds; it moves no effective Evidence commit forward, gets no trunk check and may be unplaceable ([ADR-0060](0060-evidence-commits-are-recorded-per-reference.md) lists them).

The **Tracking ref** is resolved per clone: the trunk on the remote `CODEWIKI_TRUNK_REMOTE` names, when set (the ref must exist); else the upstream of `refs/heads/<trunk>`; else `refs/remotes/origin/<trunk>`; else none. A per-clone fact, it never lives in `policy.json`, and the env var is an explicit first-rank override, not one side of a precedence chain (ADR-0040:30). A fork contributor points it at the canonical remote; a stamp from a fork's own `main` fails I2 in CI. P3 ships an interim read-only order (upstream, `CODEWIKI_TRUNK_REMOTE`, origin) under its own ADR-0041 amendment; P5 flips it to this one.

The **Trunk basis**, the first-parent line Lag and New dependents project on, is the Tracking ref when `refs/heads/<trunk>` is absent, equals it or is its ancestor, else the local trunk labelled with its unpushed count. Every figure carries the label `<ref>@<sha>`, and `resolveTrunk` accepts a trunk that exists only as its Tracking ref.

**I2: stamps lie on the trunk that will survive**, by exact membership on the Tracking ref's first-parent line when one exists, else the local trunk's; a HEAD detached at `origin/main` over a stale local `main` may therefore write. PR-branch and wiki-repository commits are never stamps; code-trunk merge commits on the first-parent line are. Merge-base anchoring stays rejected (ADR-0040:35). New stamps are 12-character shas, and history walks pass `--diff-merges=first-parent` behind a runtime git-version floor.

### Evidence placement

Every commit value a Page holds is placed per clone: an Evidence commit, a Location commit, the Page anchor, a Dependents baseline or an acknowledgement. Only the first three, the Page's **evidence values**, feed Drift, the Checkout remedy and I6 for evidence and Location stamps; baselines and acknowledgements feed only ADR-0061's New-dependents state. A read places a value relative to HEAD, a write relative to its stamp S. **"In clone" means reachable from a local ref or reflog**, never merely present or lazily fetchable. Placement never hands git an unplaced sha and sets `GIT_NO_LAZY_FETCH=1` (git honours it from 2.45), so full, blobless and treeless clones classify alike. Three calls that take stored shas as given today get placed values only: the hashless baseline diff (`changedFilesSince`, `git.ts:244-248`), repair's `git show` (`showFileAtSha`, `git.ts:281-284`) and repair's rename hints (`renamedFilesSince`, `git.ts:255-278`, fed the stored `generated_at_sha` at `drift/repair.ts:419-428`). The Lag walk takes none: it walks `refs/heads/<trunk>` (`git.ts:353-370`) and matches Page anchors by string (`lag.ts:102-111`). The memoized steps:

1. `rev-parse --is-shallow-repository` and partial-clone detection;
2. exact first-parent membership on the tracking and local lines, by one unbounded `rev-list --first-parent` per tip;
3. containment in HEAD for values on a line: an index comparison when HEAD is on that line, else one `merge-base --all HEAD <tip>` per line, whose single on-line base splits the line (a value at or past it is contained); per-value `merge-base --is-ancestor` only in a shallow clone or when a base lies off the line;
4. only when some value is on neither line, one `rev-list --all --reflog`.

Placement never reads a tree, but the Lag walk does: `log --first-parent --name-only` lists each trunk commit's files. In a treeless (`tree:*`) or unrecognised partial clone that walk could answer only by fetching trees lazily, so Lag reads Unknown there (cause `history-unreadable`: re-clone blobless or full) on every git version. The gate is the clone's filter, not git's version, so the reading and the sweep's cacheability are the same whether or not git is new enough to refuse the lazy fetch.

One table drives Drift, Lag, New dependents and write refusals:

| class | Drift | Lag | as a Dependents baseline or acknowledgement | as a pre-write value in its I6 set |
|---|---|---|---|---|
| contained, on a line | compared | numeric | measured | allowed when on S's first-parent history |
| contained, off-line | compared | Unknown: off-trunk (ADR-0040:19) | Unknown: reset required | allowed |
| newer: in clone, not contained, on a line | not compared: **Checkout behind** | numeric | Unknown: "measured past your checkout" | refused: pull |
| off-line: in clone, on neither line | compared | Unknown: off-trunk | Unknown: reset required | allowed |
| absent, proven off-trunk | as off-line | as off-line | as off-line | allowed |
| absent, wiki repository | compared; Broken stays loud, its reason adds "fetch the code repository first" | Unknown: "fetch first; if still missing it was never on `<trunk>`" | Unknown: fetch, then reset | refused: fetch; a human Missing-evidence confirmation permits it |
| absent (shallow) | compared | Unknown: fetch full history | Unknown | refused: fetch full history |

An absent value is **proven off-trunk** only in the in-repo shape, where a clone holding the Page file holds every trunk stamp on it because the Page arrived with the code (acknowledgements too, since ADR-0061 requires HEAD to equal them), and in the Integrity check's fresh C clone, which holds every trunk commit pushed before the judged W commit ([ADR-0064](0064-the-integrity-check-guards-wiki-prs.md)). Elsewhere the value may simply be newer than the last fetch. The accepted default, that a missing value is replaced only after a fetch and an interactive human confirmation, therefore applies in a wiki repository only (confirmed by the user, 2026-09-24). A Location commit feeds only the Drift and pre-write columns. For an acknowledgement, that column covers only its own item, with the reasons ADR-0061 gives; an off-line acknowledgement, or an absent one proven off-trunk, stops counting and its item reopens instead of reading "reset required". In a shallow clone only the positional test on a read-basis line can yield "newer".

### Checkout behind is decided inside the drift classifier

A Reference whose Evidence commit or Location commit is placed newer than HEAD is **Checkout behind** and is not compared: `checkReferenceWithMetadata` (`drift/check.ts:155`) returns status unknown with a checkout-older detail. Both paths share it, `checkReferencesBounded` (`:205`) for a Page and the exported `checkReference` (`:240-252`) for capability search, with `rollUpPageState` (`classify.ts:273`) unchanged, so the reader, `/wiki/drift`, refresh, repair, the sidebar dots and the graph overlay (`sidebar-residents.ts:53-58`; `graph-drift.ts:14-20`) all agree. `check_drift` (`affected.ts:41`) reports "N Pages hold evidence newer than this checkout" instead of listing them as affected. Capability search passes each scored hit's placement, read from its Page frontmatter, to `checkReference` (`capability-search.ts:166-177`) and returns such a hit as unverifiable, not suppressed. The drift sweep cache key (`sweep-cache.ts`) adds the tracking and local tips.

This is not a softening under ADR-0048:23: a Checkout-behind Reference is not compared at all, and Broken is still computed over every Reference the checkout can compare.

### The verdict never recommends what the checkout cannot do

The **Freshness verdict** gains the Page's placement summary as an input and derives a **Checkout remedy** from its evidence values alone, naming exactly what I6 would refuse: *pull `<trunk>`* when one is newer; *fetch full history* when one is absent in a shallow clone or `code.root` is unverifiable; *fetch, then a human confirms* when one is absent in a wiki repository; otherwise none. The branch order becomes:

1. **broken**: investigate, with alternates filtered by the remedy, which the reason names;
2. **pull** or **fetch full history**: a note, with no recommendation and no alternates;
3. **fetch then confirm**: no recommendation; stamping alternates listed as human-only, after a fetch;
4. **Lag unknown or partial** (off-line or timed-out values): ADR-0040:19's revalidate-or-regenerate rule, unchanged;
5. **drift unknown**; 6. **fresh**; 7. **stale**.

This restores the contract `freshness-verdict.ts:67` states, "every other action that remains permitted". `get_page` maps a blocked stamping action to no tool and names the remedy; the Wiki freshness summary counts Pages under each remedy apart.

### I6, Monotone capture

I6 judges a stamp S against the pre-write values of its own kind on the Page, replaced or not: for an evidence or Location stamp, S is HEAD and the set is the evidence values; for an acknowledgement, S is the Trunk basis tip T, which ADR-0061 requires HEAD to equal, and the set is the Dependents baseline and the acknowledgements. The write is refused when a value in its set is placed newer than S ("pull `<trunk>` in the code repository"), absent (shallow) ("fetch full history"), or absent in a wiki repository ("fetch the code repository first") unless a human Missing-evidence confirmation names it. Replacing off-line values, and absent values proven off-trunk, is ADR-0040:19's recovery. A Checkout-behind Page therefore accepts no evidence stamp, which is what makes every stamp clone-independent. The built batch refresh runs I6 per Page in its preflight, after minting the Run anchor and before that Page's Agent call (`page-refresh.ts:1008`).

A **Missing-evidence confirmation**, `{shas, readAt}`, is human-only authority data on a stamping intent in a wiki repository; `readAt`, the time of the refused read being answered, comes from the refusal and is never persisted. Prepare checks human authority, that each named sha is still absent, and that `<git-common-dir>/FETCH_HEAD` holds an entry for the Tracking ref's own remote and branch written at or after `readAt`; the file's age alone proves nothing, since a fetch of any other remote, a fork's for instance, rewrites it. The confirmation is never a policy flag (ADR-0047:10, :52). Its `CodeWiki-Evidence-Replaced` trailer and PR-body line are an audit record only: a fresh CI clone proves absence by itself, so the Integrity check never reads them and a squash merge that drops them changes nothing.

### Location commits for repairs in a wiki repository

Repair-anchor re-points a Reference against the working tree (from P8 its body Citations too, [ADR-0060](0060-evidence-commits-are-recorded-per-reference.md)) and carries its old hash with no trunk check (`publication.ts:127`; ADR-0047:19; `drift/repair.ts:16-19`). In the in-repo shape, where the Page and the rename share commits, that stays sound and unchanged, as does ADR-0028's branch repair. In a wiki repository a reader whose C sits between the Evidence commit and the rename would read a false Broken, and a repair made on a C feature branch would pin a location that exists only there.

So in a wiki repository repair-anchor is trunk-checked (I2 on HEAD, and I6) and stamps a **Location commit**, `references[].located_at` = HEAD. It is placement-only: a newer one makes the Reference Checkout behind and it joins I6's pre-write set, but it never feeds Lag or a Drift git baseline and never moves the hash or Evidence commit, so COD-140's carried hash stands. A write that recaptures the Reference deletes it; carries keep it. Prepare derives the shape; no caller flag selects it (ADR-0047:10).

### Unattended runs and the CLI

An **Unattended run** is a CLI, CI or MCP invocation with neither human nor direct authority (`CODEWIKI_AUTHORITY` or `CODEWIKI_MCP_AUTHORITY=unattended`). Authority fails closed: the CLI has human authority only on an interactive TTY without `--unattended`, so with no TTY and no authority variable it runs Unattended, and the Live endpoint, which keeps direct authority for the Agent that spawns it, runs Unattended when `CI` is set and no authority variable is.

An Unattended run may refresh Pages whose verdict recommends refresh (once located refresh lands, P10: until then `codewiki sweep --refresh` refuses an Unattended run, 2026-10-05, because a refresh still recaptures the evidence of every Reference on the Page, including those the Agent did not change), create Pages, write Commit carries and clear void attestations (ADR-0064). Until P14 it may also serve the human-named dispatch lane of [ADR-0062](0062-page-refresh-may-add-evidence-for-new-dependents.md): it offers the named Pages' New-dependent items, and a named Page whose verdict recommends nothing takes additions only. It never Revalidates, acknowledges, confirms missing evidence, fold-updates an existing Page, persists auto-detected policy (neither the trunk, ADR-0047:31, nor `code.root`), or runs repair-anchor in either shape, because choosing among a repair's ranked proposals is a human's call. Its cited paths must be clean against HEAD. In unattended MCP mode the Live endpoint drops `revalidate_page` and refuses `save_page` updates; creates remain.

The headless CLI ships as a bundled binary (ADR-0008) reserving `status`, `sweep`, `index`, `check-writes`, `attestations`, `pr-body`, `pr`, `revalidate`, `acknowledge`, `normalize` (temporary, for ADR-0060's one-time P9 regeneration) and `serve`; `codewiki <dir>` still launches the app, with an error on a name collision. `codewiki pr` stages an allowlist (Pages, `index.json`, `policy.json`, hygiene files, committed audit trails) and commits with a `CodeWiki-Anchor` trailer.

### Integration by review: the Integrity check

> Deferred by [ADR-0065](0065-a-single-writer-wiki-needs-no-review-gate.md); a single writer integrates without it.

A wiki update reaches W's trunk only through a PR, guarded by the **Integrity check**, `codewiki check-writes` ([ADR-0064](0064-the-integrity-check-guards-wiki-prs.md)): it re-judges stamps by I2 and I6 against C, recomputes Commit carries and the Routing map, and fails a net result in which a bot commit newly voids an attestation (a human's edit that voids one only warns). It judges write integrity, never freshness.

### Moving an in-repo wiki to a wiki repository

An unconfigured clone falls back to `<C>/.codewiki` (`wiki/target.ts:93`, `:156`; `bin/codewiki-drift-nudge.mjs:65-66`): the app adapter, like any CLI command that initializes a wiki, would silently recreate it on the next write (`wiki/target.ts:93`), and the agent adapter, which refuses a missing wiki dir (`wiki/target.ts:165-174`), would silently read a stale one in a clone that has not pulled C's deletion. The runbook:

1. In the in-repo shape, resolve every Page holding an off-trunk evidence value by a trunk Revalidation or regeneration (P9's run covers the Pages it selects); `codewiki status` counts those left.
2. On C's trunk, `git subtree split --prefix=.codewiki` creates W with per-Page history; `policy.json` keeps its trunk and gains `code.root`.
3. W's trunk is protected and its templates installed.
4. A C PR only deletes `.codewiki/`.
5. Every clone sets `outputPath` or the env pair.

Two guards need no configuration in C. Surfaces warn when the effective wiki dir is outside C while `<C>/.codewiki` exists, which catches the unpulled deletion. The first write that would recreate `<C>/.codewiki` in a repository whose history deleted it (`git log -1 --diff-filter=D -- .codewiki`) asks an interactive human; unattended callers refuse, naming `CODEWIKI_WIKI_DIR`.

## We accept these costs

- **A code feature branch reads Checkout behind.** In a wiki repository, evidence newer than the branch reads as not compared rather than possibly Stale; since Drift reads the working tree, the alternative is a false reading.
- **Missing evidence in a wiki repository needs a human.** Direct and unattended Agents cannot recover such a Page.
- **Placement costs git calls**: an unbounded first-parent walk per tip, containment per HEAD, rarely a reflog walk, all memoized; P5 reports the cost on a feature branch.
- **Two clones can report different numbers.** Each labels its basis; nothing reconciles them, and the Measurement record (ADR-0064) is no arbiter.
- **Shallow clones are second-class.** Reads work, stamping waits for full history, and the Integrity check refuses a shallow C.
- **Repairs made before a migration carry no Location commit**, so a reader whose C predates one may read Broken until they pull.
- **Migrating may cost confirmations.** Off-trunk evidence left unresolved past the split reads "absent, wiki repository": no recommendation, no sweep, and a human Missing-evidence confirmation for every stamping write on the Page. Runbook step 1 avoids this.
- **An unpushed trunk commit cannot be stamped, even single-user.** Wherever a Tracking ref exists I2 refuses it, in the in-repo default too; the user must push, fetch and retry.
- **Refresh authorship leaves the frontmatter.** Refresh never writes `generated_*` (ADR-0060) and records attribution in commit trailers and the PR body, so the web app and the in-repo flow, which make no commit, lose it unless `codewiki pr` or the user records it.
- **Partial clones degrade hashless Drift and repair rename hints**, which need historical blob content: under `GIT_NO_LAZY_FETCH` a blobless clone reads such References as unknown and offers no rename hint.

## Considered and rejected

- **Checkout behind whenever HEAD does not contain a value.** It over-catches: unplaceable carries, acknowledgements at a newer tip, historical off-trunk values and every value in a shallow clone would hide Drift and every recommendation. Only a value positively placed newer suppresses comparison.
- **Treating an absent value as newer.** "Newer" cannot be decided for a commit the clone lacks, and a squash-merged branch sha is exactly the absent case ADR-0040:19 recovers.
- **Fetching on the reader's behalf.** Every read would become a network operation that moves the clone under its owner; CodeWiki names the remedy instead.
- **`trunkRemote` in `policy.json`, or a `git config codewiki.wikiDir` locator.** The first stores a per-clone fact as shared policy; the second adds a location for the wiki-dir key (ADR-0040:30; CONTEXT.md:258).
- **A missing-evidence override flag.** A call-site flag that lifts I6 is the policy override ADR-0047:52 rejected.
- **An overlay command for review-time attestation in the in-repo shape.** Attesting on the trunk before branching serves the dogfood wiki; teams use a wiki repository, where W sits on a PR branch while C stays on its trunk.
- **A human Missing-evidence confirmation in the in-repo shape too.** An in-repo clone already proves the value never reached the trunk, as the Integrity check's fresh clone does; requiring a confirmation there would cost one per dogfood Page stamped with a squashed branch sha before P9 or any Revalidation touches it, and change the dogfood verdict golden, for no added certainty.

## What this amends

- **ADR-0040**: :3's note is superseded by the Trunk basis; :13 `code.root`, and unattended runs never persist auto-detection; :15 the Trunk basis for reads, the tracking line for stamps; :19 split by shape; :21's list of kinds persisted and read back is ADR-0064's; :35 PR-branch and merge commits; "never fetches" covers refs, commits and lazy fetches, ADR-0061's explicit blob batch aside.
- **ADR-0041**: the seven branches keyed on the Checkout remedy (:26 reasons by remedy; :30 no alternates under pull or fetch full history, by I6); :5 tool mapping for blocked stamps and unattended mode; :3's local-trunk counting and :45's parsed trunk history move to the Trunk basis.
- **ADR-0047**: :19 repair-anchor in a wiki repository; :31 I2 on the Tracking ref's first-parent line, and no unattended persistence; the Missing-evidence confirmation as per-call data.
- **ADR-0048**: :23, checkout-older decided per Reference inside the one classifier, not a softening.
- **ADR-0039**: :9 direct Agents cannot recover absent evidence in a wiki repository, and an Unattended run cannot authorize Revalidation; :15 `verified_source_clean` excludes an in-repo wiki dir, which `dirtyFiles` counts today (`git.ts:250-252`).
- **ADR-0023**: the two derived shapes (:59's wiki dir inside a source repo is in-repo only within C's own repository); the runbook and guards; :57 no longer refuses worktrees of one clone. **ADR-0020**: :7's per-call cwd rejection becomes the common-dir rule. **ADR-0025**: a note to :25. **ADR-0028**: the repair skill for both shapes; branch repair in-repo only. **ADR-0027**: unattended MCP mode. **ADR-0008**: the CLI bundle and reserved names.
- **CONTEXT.md**: :10, :106, :126, :197, :218, :227, :238, :246, :250, :254, :262. New terms: In-repo shape, Wiki repository, Tracking ref, Trunk basis, Evidence placement, Checkout behind, Checkout remedy, Monotone capture, Missing-evidence confirmation, Location commit, Unattended run. A Flagged ambiguity for "behind": Checkout behind is a checkout relative to a Page's evidence, never a Page relative to the Trunk (:246).
