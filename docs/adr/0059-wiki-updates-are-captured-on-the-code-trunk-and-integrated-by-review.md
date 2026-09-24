# ADR-0059: Wiki updates are captured on the code trunk and integrated by review

Status: Proposed (2026-09-23)

> **Builds on [ADR-0040](0040-freshness-anchors-are-trunk-only.md)** and keeps its rule: new evidence is captured only on the trunk. This ADR adds what that rule needs once the trunk is protected and a team's wiki lives in a repository of its own.
>
> **Amends** [ADR-0040](0040-freshness-anchors-are-trunk-only.md), [ADR-0041](0041-lag-is-the-page-level-trust-signal.md), [ADR-0047](0047-page-writes-flow-through-one-publication-module.md), [ADR-0048](0048-role-decides-the-coarse-drift-roll-up.md), [ADR-0039](0039-incremental-page-refresh-and-explicit-revalidation.md), [ADR-0023](0023-wiki-output-location-override.md), [ADR-0025](0025-capability-reuse-index.md), [ADR-0027](0027-direct-authoring-replaces-expansion-on-the-live-endpoint.md), [ADR-0028](0028-drift-repair-at-the-point-of-change.md) and [ADR-0008](0008-distribution-as-npm-package.md), listed at the end. Each amendment lands with the phase that implements it (P5, P5b, P6, P7); until then those ADRs read as written. ADR line numbers refer to main at cba7648.

ADR-0040 made the trunk the only place a Page may be stamped, and quietly assumed one clone holding both the code and the wiki. Two decisions taken on 2026-09-23 break that assumption for teams: **mains are branch-protected, so every wiki update arrives by PR**, and **the team deployment is a separate wiki repository**, the shape CONTEXT.md:10 already calls ordinary. A clone's code checkout (C) and wiki checkout (W) then move independently, and a teammate can pull W past the code their C holds. Today's checks were written for neither case:

- Capture checks only that HEAD is on the *local* trunk's first-parent line (`publication.ts:285-349`, through `git.ts:333-351`). An unpushed commit on local `main` is accepted, and becomes unplaceable once its PR is squash-merged.
- Stamping is unconditional (`publication.ts:518-535`). Nothing compares a new stamp with the value it replaces, so a clone with an older C can move a Page's evidence backward.
- Drift reads the working tree, so a checkout older than a Page's evidence reports Stale or Broken for code that has since changed on the trunk, and a reader or Agent acts on it.
- Lag reads only `refs/heads/<trunk>` (`lag-trunk.ts:53-72`), and `resolveTrunk` refuses a clone without that branch (`policy.ts:169`). A developer on `git switch -c feat origin/main` with a stale local `main` reads Lag Unknown and is told to revalidate a healthy Page (`lag.ts:131-137`; `freshness-verdict.ts:127-140`).

## Decision

**Every wiki write is captured on the code trunk, never behind the evidence it replaces, and reaches the wiki's trunk only through a reviewed PR.** CodeWiki reads git state. It never fetches refs or commits, and never fetches lazily.

### Two deployment shapes, derived rather than configured

- **In-repo shape**: the wiki dir lies inside the source root's work tree and is not ignored there (`git check-ignore`), so each Page travels with the code commits. It stays the single-user default and ADR-0023's fallback: capture on the trunk, then `git switch -c` and a PR. CodeWiki's own `.codewiki/` stays in this shape as the worked example and e2e fixture; its Revalidation and Dependent acknowledgement happen on the trunk before branching, with no overlay command.
- **Wiki repository**: every other wiki dir. It is the team shape, a repository W with its own protected trunk, located per clone through `outputPath`, `CODEWIKI_WIKI_DIR` or `--wiki`. Its PRs never touch C, so a W merge adds 0 Lag by construction.

The shape is derived from the **WikiTarget** inside each operation; no caller passes it and no file declares it. **There is no CodeWiki configuration in C**: a C→W dispatch workflow is optional and user-installed, and ADR-0023:70 stands.

A wiki repository's `policy.json` also records the code repository's identity, `code.root`: the full sha of the first-parent root of C's trunk. The first interactive stamping write records it, never an unattended one. Every read and write checks it after the shallow test, with `merge-base --is-ancestor <code.root> <basis tip>` behind a non-fetching presence check, memoized per tip. A mismatch is one configuration error naming `CODEWIKI_TARGET`, instead of every Page reading as if its evidence were missing; in a shallow clone it is the basis fact "unverifiable (shallow)". An in-repo wiki cannot be mis-pointed and never gains the key.

**W is bound to C's clone, not to one checkout.** A call cwd, or the process cwd, in any linked worktree whose `git rev-parse --git-common-dir` equals `CODEWIKI_TARGET`'s uses the same W and becomes the source root, so Drift, `check_drift`'s dirty default (`health-tools.ts:175-177`), placement and I2 run in the caller's own worktree. The agent adapter and drift nudge refuse such a cwd today (`wiki/target.ts:142-149`; `bin/codewiki-drift-nudge.mjs:56-61`), as the registry refuses a second project with the same wiki dir (`registry.ts:539-549`). Both relax to the common-dir rule, and the wiki-dir write lock serializes writes from different worktrees.

### Stamps, Commit carries and the Trunk basis

Only named Publication intents write commit-valued fields, in one of two ways. A **stamp** is the commit a write attests, and must pass I2 and I6 below. A **Commit carry** copies, or derives deterministically, a value the Page (or a Page it dissolves) already holds: it moves no effective Evidence commit forward, gets no trunk check and may be unplaceable. [ADR-0060](0060-evidence-commits-are-recorded-per-reference.md) lists the carries.

The **Tracking ref** is resolved per clone: the trunk on the remote named by `CODEWIKI_TRUNK_REMOTE` when that is set (the ref must exist); else the upstream of `refs/heads/<trunk>` when that branch exists; else `refs/remotes/origin/<trunk>`; else none. It is a fact about one clone, so it never lives in `policy.json`, and the env var is an explicit first-rank override rather than one side of a precedence chain (ADR-0040:30). A fork contributor points it at the canonical remote; a stamp taken from a fork's own `main` fails I2 in CI.

The **Trunk basis** is the first-parent line Lag and New dependents project on: the Tracking ref when `refs/heads/<trunk>` is absent, equals the Tracking ref, or is an ancestor of it; otherwise the local trunk, labelled with its unpushed count. Every figure carries the label `<ref>@<sha>`, and `resolveTrunk` accepts a trunk that exists only as its Tracking ref. This amends ADR-0040:15 for reads: a local `main` that is merely behind no longer hides numbers the clone already has.

**I2: stamps lie on the trunk that will survive.** A stamp must lie on the Tracking ref's first-parent line when one exists, else on the local trunk's, by exact membership. A HEAD detached at `origin/main` with a stale local `main` may write; an unpushed local commit may not. PR-branch and wiki-repository commits are never stamps; code-trunk merge commits on the first-parent line are. Merge-base anchoring stays rejected (ADR-0040:35). New stamps are 12-character shas, and history walks pass `--diff-merges=first-parent` behind a runtime git-version floor.

### Evidence placement

Every commit value a Page holds is placed per clone: an Evidence commit, a Location commit, the Page anchor, a Dependents baseline or an acknowledgement. A read places it relative to HEAD, a write relative to its stamp S. **"In clone" means reachable from a local ref or reflog**, never merely present: an object a partial clone could fetch lazily is not in clone. Placement never hands git a sha it has not placed, and sets `GIT_NO_LAZY_FETCH=1` on git 2.44 or newer, so full, blobless and treeless clones classify alike. The calls that take stored shas as given today (the hashless baseline diff, `git.ts:244-246`; repair's `git show`, `git.ts:281-283`; the Lag walk) receive placed values only. The steps, each memoized:

1. `rev-parse --is-shallow-repository`, and partial-clone detection;
2. exact first-parent membership on the tracking and local lines: one unbounded `rev-list --first-parent` per tip;
3. containment in HEAD for values on a line: an index comparison when HEAD is on that line, else `merge-base --is-ancestor`;
4. only when some value is on neither line, one `rev-list --all --reflog`.

One table then drives Drift, Lag, New dependents and write refusals:

| class | Drift | Lag | as a Dependents baseline or acknowledgement | as a pre-write value in a stamping write |
|---|---|---|---|---|
| contained, on a line | compared | numeric | measured | allowed when on S's first-parent history |
| contained, off-line | compared | Unknown: off-trunk (ADR-0040:19) | Unknown: reset required | allowed |
| newer: in clone, not contained, on a line | not compared: **Checkout behind** | numeric | Unknown: "measured past your checkout" | refused: pull |
| off-line: in clone, on neither line | compared | Unknown: off-trunk | Unknown: reset required | allowed |
| absent, proven off-trunk | as off-line | as off-line | as off-line | allowed |
| absent, wiki repository | compared; Broken stays loud, its reason adds "fetch the code repository first" | Unknown: "fetch first; if still missing it was never on `<trunk>`" | Unknown: fetch, then reset | refused: fetch; a human Missing-evidence confirmation permits it |
| absent (shallow) | compared | Unknown: fetch full history | Unknown | refused: fetch full history |

An absent value is **proven off-trunk** in two places only. In the in-repo shape, a clone holding the Page file holds every trunk stamp on it, because the Page arrived with the code. In the Integrity check on a fresh C clone, the clone holds every trunk commit pushed before the judged W commit. Anywhere else absence proves nothing: the value may be newer than the last fetch. A Location commit feeds only the Drift and pre-write columns. In a shallow clone only the positional test on a read-basis line can yield "newer".

### Checkout behind is decided inside the drift classifier

A Reference is **Checkout behind** when its Evidence commit or its Location commit is placed newer than HEAD. The classifier does not compare it: `checkReferencesBounded` (`drift/check.ts:205`) returns status unknown with a checkout-older detail, and `rollUpPageState` (`classify.ts:273`) is unchanged. Because the decision sits under `checkPageDrift` and `checkReference`, every surface agrees: the reader, `/wiki/drift`, refresh, repair, the sidebar dots and graph overlay (`sidebar-residents.ts:53-58`; `graph-drift.ts:14-20`), and `check_drift` (`affected.ts:41`), which reports "N Pages hold evidence newer than this checkout" instead of listing them as affected. Capability search reads each scored hit's Page frontmatter and passes the placement to `checkReference` (`capability-search.ts:166-177`); such a hit is returned as unverifiable, not suppressed. The sweep cache key adds the tracking and local tips.

This is not a softening under ADR-0048:23: a Checkout-behind Reference is not compared at all, and Broken is still computed over every Reference the checkout can compare. Absent, off-line and shallow values are never Checkout behind, and Dependents baselines never feed it ([ADR-0061](0061-new-dependents-are-an-import-bound-facts-first-signal.md)), so a New-dependents fact cannot move the verdict before calibration.

### The verdict never recommends what the checkout cannot do

The **Freshness verdict** gains one input, the Page's placement summary, and derives a **Checkout remedy** from it: *pull `<trunk>`* when a value is newer; *fetch full history* when a value is absent in a shallow clone or `code.root` is unverifiable; *fetch, then a human confirms* when a value is absent in a wiki repository; otherwise none. The branch order becomes:

1. **broken**: investigate, with the alternates filtered by the remedy and the remedy named in the reason;
2. **pull** or **fetch full history**: a note, with no recommendation and no alternates;
3. **fetch then confirm**: no recommendation; the stamping alternates are listed as human-only, after a fetch;
4. **Lag unknown or partial**, for off-line or timed-out values: ADR-0040:19's revalidate-or-regenerate rule, unchanged;
5. **drift unknown**; 6. **fresh**; 7. **stale**.

This restores the contract `freshness-verdict.ts:67` states, "every other action that remains permitted". `get_page` maps a blocked stamping action to no tool and names the remedy, and the Wiki freshness summary counts Pages under each remedy apart. A direct or unattended Agent cannot recover a Page whose evidence is missing from a wiki-repository clone; that takes a human.

### I6, Monotone capture

A stamping write is refused when any pre-write commit value on the Page, replaced or not and Location commits included, is placed newer than S ("pull `<trunk>` in the code repository"), absent (shallow) ("fetch full history"), or absent in a wiki repository ("fetch the code repository first") unless a human Missing-evidence confirmation names it. Off-line values, and absent values proven off-trunk, may be replaced: that is ADR-0040:19's recovery. S is HEAD for evidence and Location commits, and the Trunk basis tip for acknowledgements (ADR-0061). A Checkout-behind Page therefore accepts no stamping write, which is what makes every stamp clone-independent. The built batch refresh runs I6 per Page in its preflight, after minting the Run anchor and before that Page's Agent call (`page-refresh.ts:1008`).

A **Missing-evidence confirmation** is human-only authority data on a stamping intent in a wiki repository, `{shas, fetchedAt}`. Prepare validates it: human authority, each named sha still absent, the last fetch later than the refusal. It is never a policy flag (ADR-0047:10, :52). It is written as a `CodeWiki-Evidence-Replaced` trailer and a PR-body line, as an audit record only: the Integrity check never reads it, because a fresh CI clone proves absence by itself, so a squash merge that drops it changes nothing.

### Location commits for repairs in a wiki repository

Today repair-anchor re-points a Reference against the working tree and carries its old hash with no trunk check (`publication.ts:127`; ADR-0047:19; `drift/repair.ts:16-19`). In the in-repo shape the Page and the rename share commits, so that stays sound and unchanged, and ADR-0028's branch repair stays valid. In a wiki repository it is not: a reader whose C sits between the Evidence commit and the rename reads a false Broken, and a repair made on a C feature branch pins a location that exists only there.

So in a wiki repository repair-anchor is trunk-checked (I2 on HEAD, and I6) and stamps a **Location commit**, `references[].located_at` = HEAD. It is placement-only: a newer one makes the Reference Checkout behind, and it counts as a pre-write value for I6, but it never feeds Lag or a Drift git baseline and never moves the hash or Evidence commit, so COD-140's carried hash stands. A write that recaptures the Reference deletes it; carries keep it. Prepare derives the shape from the WikiTarget; no caller flag selects it (ADR-0047:10).

### Unattended runs and the CLI

An **Unattended run** is a CLI, CI or MCP invocation with neither human nor direct authority (`CODEWIKI_AUTHORITY` or `CODEWIKI_MCP_AUTHORITY=unattended`). It may refresh Pages whose verdict recommends refresh, create Pages, write Commit carries and clear void attestations. It never Revalidates, acknowledges, confirms missing evidence, repairs across a Checkout remedy, fold-updates an existing Page, or persists auto-detected policy (neither the trunk, ADR-0047:31, nor `code.root`). Its cited paths must be clean against HEAD. In unattended MCP mode the Live endpoint drops `revalidate_page` and refuses `save_page` updates; creates remain.

The headless CLI ships as a bundled binary (ADR-0008) reserving `status`, `sweep`, `index`, `check-writes`, `attestations`, `pr-body`, `pr`, `revalidate`, `acknowledge`, `normalize` (temporary: the one-time regeneration of Pages with Frontmatter-only References) and `serve`; `codewiki <dir>` still launches the app, with an error on a name collision. `codewiki pr` stages an allowlist (Pages, `index.json`, `policy.json`, hygiene files, committed audit trails) and commits with a `CodeWiki-Anchor` trailer.

### Integration by review: the Integrity check

`codewiki check-writes --source C --wiki W --wiki-base <rev> --mode pr|push` judges write integrity, never freshness. A shallow C and a `code.root` mismatch are configuration errors. With C it checks, for each changed Page in each commit, that every stamp (Location commits included) lies on C's tracking line and passes I6; that every Commit carry equals Publication's recomputation from the parent; that `index.json` equals a rebuild; and that the net result (the merge ref in pr mode, head in push mode) newly voids no attestation. Absent values are proven off-trunk under `--code-clone fresh`, which the shipped templates pass; a local run needs its last fetch to follow the judged W commit, or it reports the configuration error "fetch the code repository first". In pr mode it also judges each non-merge bot commit's authority, and merge commits only by `--remerge-diff` (git 2.36+), so human attestations merged in from W's trunk are not attributed to a bot. It never fails on Stale, Broken, Lag or Checkout behind, and never reads audit trailers.

**The net-result rule exists because per-commit checks compose badly.** A human Revalidation merged to W's trunk and a bot section added on a branch merge cleanly, with an empty `--remerge-diff`, yet the result says `verified_by: human` over prose the human never saw. So attestations become checkable from file state. The Page-level `verified_*` stamp gains an **Attestation digest**, `verified_digest`: the `contentHash` (`drift/hash.ts:11-21`) of the body's prose projection, with CrossLink elements reduced to their children so a link-rebind keeps it valid. A stamp whose digest no longer matches is void on every surface ("captured at", never "verified at") while its evidence stands, and a mechanical row, `clear-void-attestation`, open to any authority, removes it after materializing (ADR-0060). A digest-less legacy stamp fails only if the body projection changed between base and head.

Without the C token (fork PRs, W's own Dependabot, a missing or expired secret) the check runs the W-only rules: index rebuild, net-result digests, bot authority and the withdrawn-file summary. It fails when the PR changes any CodeWiki-owned commit-valued, hash or attestation field, and is neutral otherwise; the message tells a fork apart from a missing secret. Push mode on W's trunk fails without the token, so an expired key surfaces at the next merge. An optional `pull_request_target` template runs the base branch's pinned CodeWiki against PR files read as data, installing and executing nothing from the PR and compiling no MDX.

The CI templates check W and C out as siblings (`path: wiki`, `path: code`; the registry already forbids nesting, `registry.ts:407-411`), both with `persist-credentials: false`, then run `git -C code checkout -B <trunk> origin/<trunk>`. C is a full clone by default; a blobless C is allowed only in a job with no Agent step, where the read token reaches CodeWiki's step alone as step-scoped `GIT_CONFIG_*` `http.<url>.extraheader` env. This repository's e2e job (`ci.yml:66`, depth 1) moves to `fetch-depth: 0` so the fixture reads real verdicts.

CI also publishes `codewiki status --json` as a neutral **Measurement record**, keyed `{codeHead, basis {ref, tip}, wikiSha, codewikiVersion, policyHash, clone, gitVersion}`. It is never read back and never required: it explains why two clones differ and makes no number canonical, so ADR-0041:45's ban on stored freshness numbers stands.

### Moving an in-repo wiki to a wiki repository

An unconfigured clone falls back to `<C>/.codewiki` (`wiki/target.ts:93`, `:156`; `bin/codewiki-drift-nudge.mjs:65-66`) and would silently recreate it. The runbook: on C's trunk, `git subtree split --prefix=.codewiki` creates W with per-Page history; `policy.json` keeps its trunk and gains `code.root`; W's trunk is protected and its templates installed; a C PR only deletes `.codewiki/`; every clone sets `outputPath` or the env pair. Two guards need no configuration in C: surfaces warn when the effective wiki dir is outside C while `<C>/.codewiki` exists, and the first write that would recreate `<C>/.codewiki` in a repository whose history deleted it (`git log -1 --diff-filter=D -- .codewiki`) asks an interactive human, while unattended and MCP callers refuse, naming `CODEWIKI_WIKI_DIR`.

## We accept these costs

- **A code feature branch reads Checkout behind.** In a wiki repository, a developer whose C branch forked before recent evidence sees those References as not compared rather than possibly Stale. Drift reads the working tree, so the alternative is a false reading.
- **Missing evidence in a wiki repository needs a human.** Direct and unattended Agents cannot recover such a Page.
- **Placement costs git calls**: one unbounded first-parent walk per tip, containment per HEAD, rarely a reflog walk. All are memoized, and P5 reports the cost on a feature branch.
- **Two clones can report different numbers.** Each labels its basis; nothing reconciles them, and the Measurement record is no arbiter.
- **Shallow clones are second-class.** Reads work, stamping waits for full history, and the Integrity check refuses a shallow C.
- **The net-result rule can fail a human's clean merge** until someone Revalidates or runs `codewiki attestations clear-void`.
- **Repairs made before a migration carry no Location commit.** A reader whose C predates such a repair may read Broken until they pull.

## Considered and rejected

- **Checkout behind whenever HEAD does not contain a value.** It over-catches: unplaceable carries, acknowledgements stamped at a newer tip, historical off-trunk values and every value in a shallow clone would hide Drift and every recommendation. Only a value positively placed newer suppresses comparison.
- **Treating an absent value as newer.** "Newer" cannot be decided for a commit the clone lacks, and a squash-merged branch sha is exactly the absent case ADR-0040:19 recovers.
- **Fetching on the reader's behalf.** Every read would become a network operation that moves the clone under its owner. CodeWiki names the remedy instead.
- **`trunkRemote` in `policy.json`, or a `git config codewiki.wikiDir` locator.** The first stores a per-clone fact as shared policy; the second is one more location for the wiki-dir key (ADR-0040:30; CONTEXT.md:258).
- **A missing-evidence override flag.** A call-site flag that lifts I6 is the policy override ADR-0047:52 rejected.
- **An overlay command for review-time attestation in the in-repo shape.** Attesting on the trunk before branching serves the dogfood wiki; teams use a wiki repository, where W sits on a PR branch while C stays on its trunk.
- **Attesting through PR comments.** A bot-authored commit cannot carry human authority past the per-commit authority rule.
- **Blaming attestation lines and diffing the prose since.** Heavier than a digest, and it does not survive a squash.
- **Failing every same-repo PR whose C secret is missing.** W's own Dependabot PRs are same-repo, get no secrets and change no Page field, so failing them guards nothing.
- **A freshness gate in the Integrity check.** A hard freshness gate gets routed around (ADR-0041, ADR-0028).

## Open questions

- **Absence in the in-repo shape.** This ADR treats a value absent from an in-repo clone as proven off-trunk and replaceable without a confirmation, which is today's ADR-0040:19 behaviour and what the Integrity check does on a fresh clone. That narrows the accepted default (a missing value is replaced only after a fetch, with an interactive human confirmation) to the wiki-repository shape. Requiring it in-repo too would need one confirmation per dogfood Page stamped with a squashed branch sha before P9 or any Revalidation touches it, and would change the dogfood verdict golden. Pending the user's confirmation.
- **Human-voided attestations.** Keep failing a PR whose net result newly voids an attestation even when a human commit did it, or warn for human-authored changes and fail only bot commits?

## What this amends

- **ADR-0040**: the :3 note is superseded (Lag projects on the Trunk basis); :13 gains `code.root` for a wiki repository, and unattended runs never persist auto-detection; :15 reads on the Trunk basis and stamps on the tracking line; :19 splits by shape; :21 lists the kinds persisted and read back and says the Measurement record is never read; :35 covers PR-branch and merge commits; "never fetches" covers refs, commits and lazy fetches, with ADR-0061's blob batch as the one explicit fetch.
- **ADR-0041**: the seven branches keyed on the Checkout remedy; :30 no alternates under pull or fetch full history, justified by I6; :26 reasons by remedy; :5 tool mapping for blocked stamps and unattended mode.
- **ADR-0047**: :19 repair-anchor in a wiki repository; :31 unattended runs never persist; the Missing-evidence confirmation as per-call data; the `clear-void-attestation` row.
- **ADR-0048**: checkout-older decided per Reference inside the one classifier, not a softening.
- **ADR-0039**: :9 direct Agents cannot recover absent evidence in a wiki repository; :15 `verified_source_clean` excludes an in-repo wiki dir, which `dirtyFiles` counts today (`git.ts:250-252`); `verified_digest` joins the stamp.
- **ADR-0023**: the two shapes, the migration runbook and guards, W bound to C's clone. **ADR-0025**: a note to :25. **ADR-0028**: the repair skill for both shapes; branch repair valid in-repo only. **ADR-0027**: unattended MCP mode. **ADR-0008**: the CLI bundle and reserved names.
- **CONTEXT.md**: :10, :106, :197, :218, :227, :238, :246, :250, :254, :262. New terms: In-repo shape, Wiki repository, Tracking ref, Trunk basis, Evidence placement, Checkout behind, Checkout remedy, Monotone capture, Missing-evidence confirmation, Location commit, Attestation digest, Unattended run, Integrity check, Measurement record. A Flagged ambiguity for "behind": Checkout behind is a checkout relative to a Page's evidence, never a Page relative to the Trunk (CONTEXT.md:246).
