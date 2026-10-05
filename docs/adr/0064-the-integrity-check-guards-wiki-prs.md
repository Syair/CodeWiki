# ADR-0064: The Integrity check guards wiki PRs

Status: Deferred by ADR-0065 (2026-10-05; accepted 2026-10-05, proposed 2026-09-23)

> **Deferred by [ADR-0065](0065-a-single-writer-wiki-needs-no-review-gate.md).** With one writer, Publication already enforces at write time everything this check would re-judge. The design stands as written for a deployment that grants write access to a second writer or a bot.

> **Depends on [ADR-0059](0059-wiki-updates-are-captured-on-the-code-trunk-and-integrated-by-review.md)** (stamps, I2, I6, Evidence placement, `code.root`, Unattended runs, the Missing-evidence confirmation) and **[ADR-0060](0060-evidence-commits-are-recorded-per-reference.md)** (Commit carries, I7).
>
> **Amends** [ADR-0039](0039-incremental-page-refresh-and-explicit-revalidation.md), [ADR-0040](0040-freshness-anchors-are-trunk-only.md) (:21), [ADR-0047](0047-page-writes-flow-through-one-publication-module.md) (the `clear-void-attestation` row) and CONTEXT.md, listed at the end. The amendments land with P7. ADR line numbers refer to main at cba7648.

Under ADR-0059 every wiki update reaches W's trunk by PR, and Publication enforces I2, I6 and the authority rules in the writer's own clone. Nothing re-judges the write where it is integrated: a hand edit, a bot commit or a stale clone's stamp reaches review as an ordinary diff, and git can merge two individually sound commits into a result neither author wrote.

## Decision

**A wiki PR is judged on write integrity, never on freshness, by recomputing what Publication would have written.**

### `codewiki check-writes`

`codewiki check-writes --source C --wiki W --wiki-base <rev> --mode pr|push` is the **Integrity check**. A shallow C and a `code.root` mismatch are configuration errors. With C it checks, for each changed Page in each commit, that every stamp (Location commits included) lies on C's tracking line and passes I6, and that every Commit carry equals Publication's recomputation from the parent, except link-rebind's Dependents baseline, which it judges by admissibility (ADR-0060); that `index.json` equals a rebuild; and that in the net result (the merge ref in pr mode, head in push mode) no attestation is newly void through a bot commit. An attestation that only human-identity commits voided is a warning, not a failure: it already reads "captured at" on every surface and claims nothing it no longer covers. At P7 the check judges stamps, `index.json`, digests and authority; the Commit-carry and I7 rules join it as P8 introduces them (ADR-0060).

Absent values are proven off-trunk under `--code-clone fresh`, which the shipped templates pass (ADR-0059's placement). A local run needs its last fetch to follow the judged W commit, or it reports the configuration error "fetch the code repository first". In pr mode it also judges each non-merge bot commit's authority, and merge commits only by `--remerge-diff` (git 2.36+), so human attestations merged in from W's trunk are not attributed to a bot. It never fails on Stale, Broken, Lag or Checkout behind, and never reads audit trailers.

### Attestation digests and the net-result rule

**The net-result rule exists because per-commit checks compose badly.** A human Revalidation merged to W's trunk and a bot section added on a branch merge cleanly, with an empty `--remerge-diff`, yet the result says `verified_by: human` over prose the human never saw. So attestations become checkable from file state. The Page-level `verified_*` stamp gains an **Attestation digest**, `verified_digest`: the `contentHash` (`drift/hash.ts:11-21`) of the body's prose projection, in which each Citation and CrossLink element is reduced to a fixed marker and its children. Re-pointing an element, as link-rebind and repair-anchor do, keeps the digest valid; adding or removing one changes it. Subset Revalidation's per-Reference `verified_by` carries its own digest, over the `##` sections holding that Reference's body Citations (ADR-0060).

A stamp whose digest no longer matches is void on every surface ("captured at", never "verified at") while its evidence stands, and a mechanical row, `clear-void-attestation`, open to any authority, removes it after materializing (ADR-0060). A digest-less legacy stamp counts as newly void only if the body projection changed between base and head, and then fails or warns by the same bot-or-human rule.

### Without C's token

Fork PRs, W's own Dependabot and a missing or expired secret leave the check without C. It then runs the W-only rules: index rebuild, net-result digests, bot authority, and the full `dependents_withdrawn` recomputation, which needs only each Page's frontmatter diff (ADR-0061). It fails when the PR changes any CodeWiki-owned commit-valued, hash or attestation field, or any `dependents_*` field other than as that recomputation produces, so a hand-pruned withdrawn list cannot clear New-dependent items without a human acknowledgement the full check can judge. It is neutral otherwise, and its message tells a fork apart from a missing secret. Push mode on W's trunk fails without the token, so an expired key surfaces at the next merge. An optional `pull_request_target` template runs the base branch's pinned CodeWiki against PR files read as data, installing and executing nothing from the PR and compiling no MDX.

### CI templates

The templates check W and C out as siblings (`path: wiki`, `path: code`), so neither nests in the other. The registry refuses only a wiki dir that is or contains the project root (`registry.ts:407-411`); a W nested inside C is allowed there, and ADR-0059's shape rule classes it as a wiki repository, never in-repo. Both checkouts use `persist-credentials: false`, and the job then runs `git -C code checkout -B <trunk> origin/<trunk>`. C is a full clone by default. A blobless C is allowed only in a job with no Agent step, where the read token reaches CodeWiki's step alone as step-scoped `GIT_CONFIG_*` `http.<url>.extraheader` env, and CodeWiki's commands pass `--fetch-blobs` (ADR-0061). This repository's e2e job (`ci.yml:66`, depth 1) moves to `fetch-depth: 0` so the fixture reads real verdicts.

### The Measurement record

CI also publishes `codewiki status --json` as a neutral **Measurement record**, keyed `{codeHead, basis {ref, tip}, wikiSha, codewikiVersion, policyHash, clone, gitVersion}`. It is never read back and never required: it explains why two clones differ and makes no number canonical, so ADR-0041:45's ban on stored freshness numbers stands.

## We accept these costs

- **A human's edit can land a void attestation on W's trunk.** The net-result rule only warns for it, so the Page reads "captured at" until someone Revalidates or runs `codewiki attestations clear-void`; which commit voided it is judged by commit identity, the same limit as the next item.
- **Human authority is enforced at the surfaces, not proven from the file.** Human-only rows are absent from the Live endpoint, and the Integrity check fails bot-identity commits that write an attestation or acknowledgement. It cannot tell a Publication-minted attestation or acknowledgement from a hand edit, or from one a local direct Agent committed under the human's git identity: both pass I2 and I6. The wiki PR's reviewer is the boundary.

## Considered and rejected

- **Attesting through PR comments.** A bot-authored commit cannot carry human authority past the per-commit authority rule.
- **Blaming attestation lines and diffing the prose since.** Heavier than a digest, and it does not survive a squash.
- **Failing every same-repo PR whose C secret is missing.** W's own Dependabot PRs are same-repo, get no secrets and change no Page field, so failing them guards nothing.
- **A freshness gate in the Integrity check.** A hard freshness gate gets routed around (ADR-0041, ADR-0028).
- **Failing every newly void attestation, human-caused included.** A human editing prose after a Revalidation is ordinary review work, and the void is already visible, so a failure would only force a `clear-void` commit. The user chose the warning, 2026-09-24.
- **Only warning, bot commits included.** A bot has no business writing into attested prose; failing there catches a sweep that does.

## What this amends

- **ADR-0039**: `verified_digest` joins the Revalidation stamp.
- **ADR-0040**: :21 the Measurement record is never read back, and this ADR owns the list of kinds persisted and read back. Persisted in Page frontmatter: attestations (Page stamps with their digest, Evidence commits with their hash, per-Reference `verified_by` with its digest, Location commits, acknowledgements, baseline advances) and Commit carries, `dependents_withdrawn` included; `policy.json`; and, from ADR-0063, the Sweep record and Attempt records as bot-branch trailers, read only by the next sweep's selection. Never persisted: Lag, placement, Checkout behind, the Checkout remedy, New-dependent items, verdicts, summaries, an Agent's why, and the Measurement record. Audit only, never read: `CodeWiki-Evidence-Replaced` trailers.
- **ADR-0047**: the `clear-void-attestation` row (in ADR-0060's table) is open to any authority.
- **CONTEXT.md**: :238 (`verified_*` gains its digest and the void state). New terms: Integrity check, Attestation digest, Measurement record.
