# ADR-0065: A single-writer wiki needs no review gate

Status: Accepted (2026-10-05)

> **Amends** [ADR-0059](0059-wiki-updates-are-captured-on-the-code-trunk-and-integrated-by-review.md) (review becomes optional), [ADR-0060](0060-evidence-commits-are-recorded-per-reference.md) (no Attestation digests), [ADR-0061](0061-new-dependents-are-an-import-bound-facts-first-signal.md) and [ADR-0062](0062-page-refresh-may-add-evidence-for-new-dependents.md) (no Integrity check enforcement, no CI dispatch lane).
>
> **Defers** [ADR-0063](0063-unattended-wiki-sweeps-for-a-wiki-repository.md) and [ADR-0064](0064-the-integrity-check-guards-wiki-prs.md) in full. Both stay as written, for a deployment that ever has a second writer.

ADR-0059 through ADR-0064 were designed around the user's decisions of 2026-09-23: team repositories with branch-protected trunks, several people and a CI bot all writing the wiki, and a separate wiki repository as the team shape. Under those assumptions a wiki commit can come from someone the reviewer has to re-judge, and two sound commits can merge into a result neither author wrote. ADR-0064's Integrity check and Attestation digests guard against both, and ADR-0063's unattended sweeps feed that review.

On 2026-10-05 the user changed the premise. CodeWiki is used by its author, and even a team deployment would give GitHub write access to one person. With one writer, nobody else's wiki commits need re-judging. There are no bot commits, and no two independently authored wiki branches to merge. Everything the Integrity check proves, Publication already enforces when the one writer writes.

## Decision

**Review is optional. The capture rules stay.**

- **A wiki update may reach the wiki's trunk by a direct commit and push.** `codewiki pr` stays as an optional helper for anyone who wants a branch and a PR. It does not change what is stamped, so ADR-0059's sentence "reaches the wiki's trunk only through a reviewed PR" now reads "may reach it through a reviewed PR". The /wiki/drift "Open PR" helper planned in P6 is dropped.
- **Capture is unchanged.** I2, I6, the Trunk basis, both deployment shapes, `code.root`, the Missing-evidence confirmation and Unattended authority all stay. They protect the one writer from their own stale checkout, a squash-stranded branch sha and a mis-pointed `CODEWIKI_TARGET`. None of these depends on review.
- **ADR-0064 is deferred.** That means no `codewiki check-writes`, no wiki-repository CI templates, no Attestation digest (`verified_digest`), no `clear-void-attestation` row or `codewiki attestations clear-void`, and no Measurement record. The command names `check-writes` and `attestations` stay reserved, so a directory with either name never changes meaning if they ship.
- **ADR-0063 is deferred.** That means no scheduled or dispatched sweep PRs, no Sweep record and no Attempt records. ADR-0059's refusal of `codewiki sweep --unattended --refresh` still lifts at P10, for local or self-run use.
- **ADR-0060 drops the digests.** These stay:
  - per-Reference Evidence commits (`at`) and `verified_by`;
  - the refresh row;
  - `revalidate-references`;
  - every Commit carry.

  These go: Page-level and per-Reference `verified_digest`. I7 stays a Publication rule: an intent not entitled to attest clears the attestations its write invalidates. It is no longer claimed to be checkable from file state.
- **ADR-0061 enforcement rests on the surfaces.** Rules that ADR-0061 says the Integrity check enforces are now enforced only where writes happen: acknowledgement stays human-only, and the `dependents_withdrawn` list is recomputed only by Publication. ADR-0061:85 already conceded the surfaces are the boundary.
- **ADR-0062 keeps only the human opt-in path.** The human opt-in to offer New-dependent items is unchanged. The CI dispatch lane, and unattended offering after P14, are deferred with ADR-0063. P14's calibration, when it happens, uses the author's own repositories.
- **The in-repo shape is the default deployment.** The wiki-repository shape stays supported as built, with no further investment.

## The phase plan that follows

| Phase | Becomes |
| --- | --- |
| P7 | Only the history and blob read timeout with its "git timed out" reason. The Integrity check, templates, digests and Measurement record are deferred. |
| P8 | Per-Reference Evidence commits, without `verified_digest`. |
| P9 | The one-time regeneration, committed in batches; no `--onto` stacking. |
| P10, P11, P12 | Unchanged in substance. Mentions of the Integrity check, Attempt records and bot branches drop out. |
| P13 | Dropped. |
| P14 | Deferred until calibration data exists. |
| P15 | Optional, as before. |

## We accept these costs

- **A hand edit after a Revalidation keeps the "verified" label.** Without a digest nothing notices that the prose changed under the attestation. The one writer knows they edited it, and the next refresh or Revalidation clears or replaces the stamp.
- **Nothing re-judges a write after it is made.** A hand edit to a stamp, a hash or `index.json` reaches the trunk unchecked, though `codewiki index --check` still catches the Routing map.
- **Refresh attribution is best-effort.** Refresh never writes `generated_*` (ADR-0060). A direct commit records who refreshed what only if the writer runs `codewiki pr --no-push` or adds the trailer themselves.
- **Adding a second writer reopens this decision.** ADR-0063 and ADR-0064 would need to come back first, which is about P7's original size.

## Considered and rejected

- **Keeping the Integrity check as a local pre-commit check.** It would re-run Publication's rules over the writer's own writes, which Publication just enforced. That is most of P7's cost for the one case it cannot catch, a hand edit, which the writer made on purpose.
- **Keeping only the Attestation digests.** Digests matter when another author's edit merges cleanly under a human's Revalidation. One writer has no such merges.
- **Deleting ADR-0063 and ADR-0064.** Their designs are complete, and a deployment that grants write access to a second writer or a bot needs them as written. Deferral keeps them available.
