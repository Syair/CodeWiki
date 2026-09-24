# ADR-0064: The Integrity check guards wiki PRs

Status: Proposed (2026-09-23)

> **Depends on [ADR-0059](0059-wiki-updates-are-captured-on-the-code-trunk-and-integrated-by-review.md)** (stamps, I2, I6, Evidence placement, `code.root`, Unattended runs, the Missing-evidence confirmation) and **[ADR-0060](0060-evidence-commits-are-recorded-per-reference.md)** (Commit carries, I7).
>
> **Amends** [ADR-0039](0039-incremental-page-refresh-and-explicit-revalidation.md), [ADR-0040](0040-freshness-anchors-are-trunk-only.md) (:21), [ADR-0047](0047-page-writes-flow-through-one-publication-module.md) (the `clear-void-attestation` row) and CONTEXT.md, listed at the end. The amendments land with P7. ADR line numbers refer to main at cba7648.

Under ADR-0059 every wiki update reaches W's trunk by PR, and Publication enforces I2, I6 and the authority rules in the writer's own clone. Nothing re-judges the write where it is integrated: a hand edit, a bot commit or a stale clone's stamp reaches review as an ordinary diff, and git can merge two individually sound commits into a result neither author wrote.

## Decision

**A wiki PR is judged on write integrity, never on freshness, by recomputing what Publication would have written.**

### `codewiki check-writes`

`codewiki check-writes --source C --wiki W --wiki-base <rev> --mode pr|push` is the **Integrity check**. A shallow C and a `code.root` mismatch are configuration errors. With C it checks, for each changed Page in each commit, that every stamp (Location commits included) lies on C's tracking line and passes I6, and that every Commit carry equals Publication's recomputation from the parent, except link-rebind's Dependents baseline, which it judges by admissibility (ADR-0060); that `index.json` equals a rebuild; and that the net result (the merge ref in pr mode, head in push mode) newly voids no attestation.

Absent values are proven off-trunk under `--code-clone fresh`, which the shipped templates pass (ADR-0059's placement). A local run needs its last fetch to follow the judged W commit, or it reports the configuration error "fetch the code repository first". In pr mode it also judges each non-merge bot commit's authority, and merge commits only by `--remerge-diff` (git 2.36+), so human attestations merged in from W's trunk are not attributed to a bot. It never fails on Stale, Broken, Lag or Checkout behind, and never reads audit trailers.

### Attestation digests and the net-result rule

**The net-result rule exists because per-commit checks compose badly.** A human Revalidation merged to W's trunk and a bot section added on a branch merge cleanly, with an empty `--remerge-diff`, yet the result says `verified_by: human` over prose the human never saw. So attestations become checkable from file state. The Page-level `verified_*` stamp gains an **Attestation digest**, `verified_digest`: the `contentHash` (`drift/hash.ts:11-21`) of the body's prose projection, in which each Citation and CrossLink element is reduced to a fixed marker and its children. Re-pointing an element, as link-rebind and repair-anchor do, keeps the digest valid; adding or removing one changes it. Subset Revalidation's per-Reference `verified_by` carries its own digest, over the `##` sections holding that Reference's body Citations (ADR-0060).

A stamp whose digest no longer matches is void on every surface ("captured at", never "verified at") while its evidence stands, and a mechanical row, `clear-void-attestation`, open to any authority, removes it after materializing (ADR-0060). A digest-less legacy stamp fails only if the body projection changed between base and head.

### Without C's token

Fork PRs, W's own Dependabot and a missing or expired secret leave the check without C. It then runs the W-only rules: index rebuild, net-result digests, bot authority, and the full `dependents_withdrawn` recomputation, which needs only each Page's frontmatter diff (ADR-0061). It fails when the PR changes any CodeWiki-owned commit-valued, hash or attestation field, or any `dependents_*` field other than as that recomputation produces, so a hand-pruned withdrawn list cannot clear New-dependent items without a human acknowledgement the full check can judge. It is neutral otherwise, and its message tells a fork apart from a missing secret. Push mode on W's trunk fails without the token, so an expired key surfaces at the next merge. An optional `pull_request_target` template runs the base branch's pinned CodeWiki against PR files read as data, installing and executing nothing from the PR and compiling no MDX.

### CI templates

The templates check W and C out as siblings (`path: wiki`, `path: code`), so neither nests in the other. The registry refuses only a wiki dir that is or contains the project root (`registry.ts:407-411`); a W nested inside C is allowed there, and ADR-0059's shape rule classes it as a wiki repository, never in-repo. Both checkouts use `persist-credentials: false`, and the job then runs `git -C code checkout -B <trunk> origin/<trunk>`. C is a full clone by default. A blobless C is allowed only in a job with no Agent step, where the read token reaches CodeWiki's step alone as step-scoped `GIT_CONFIG_*` `http.<url>.extraheader` env, and CodeWiki's commands pass `--fetch-blobs` (ADR-0061). This repository's e2e job (`ci.yml:66`, depth 1) moves to `fetch-depth: 0` so the fixture reads real verdicts.

### The Measurement record

CI also publishes `codewiki status --json` as a neutral **Measurement record**, keyed `{codeHead, basis {ref, tip}, wikiSha, codewikiVersion, policyHash, clone, gitVersion}`. It is never read back and never required: it explains why two clones differ and makes no number canonical, so ADR-0041:45's ban on stored freshness numbers stands.

## We accept these costs

- **The net-result rule can fail a human's clean merge** until someone Revalidates or runs `codewiki attestations clear-void`.
- **Human authority is enforced at the surfaces, not proven from the file.** Human-only rows are absent from the Live endpoint, and the Integrity check fails bot-identity commits that write an attestation or acknowledgement. It cannot tell a Publication-minted attestation or acknowledgement from a hand edit, or from one a local direct Agent committed under the human's git identity: both pass I2 and I6. The wiki PR's reviewer is the boundary.

## Considered and rejected

- **Attesting through PR comments.** A bot-authored commit cannot carry human authority past the per-commit authority rule.
- **Blaming attestation lines and diffing the prose since.** Heavier than a digest, and it does not survive a squash.
- **Failing every same-repo PR whose C secret is missing.** W's own Dependabot PRs are same-repo, get no secrets and change no Page field, so failing them guards nothing.
- **A freshness gate in the Integrity check.** A hard freshness gate gets routed around (ADR-0041, ADR-0028).

## Open questions

- **Human-voided attestations.** Keep failing a PR whose net result newly voids an attestation even when a human commit did it, or warn for human-authored changes and fail only bot commits?

## What this amends

- **ADR-0039**: `verified_digest` joins the Revalidation stamp.
- **ADR-0040**: :21 the Measurement record is never read back.
- **ADR-0047**: the `clear-void-attestation` row (in ADR-0060's table) is open to any authority.
- **CONTEXT.md**: :238 (`verified_*` gains its digest and the void state). New terms: Integrity check, Attestation digest, Measurement record.
