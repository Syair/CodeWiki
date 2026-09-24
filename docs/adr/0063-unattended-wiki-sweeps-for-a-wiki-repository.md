# ADR-0063: Unattended wiki sweeps for a wiki repository

Status: Proposed (2026-09-23)

> **Partly decided.** The rules under "Decided" hold whatever a team picks. The options under "Pending" stay open until P13, where the user chooses them; each has a recommended default, and the mechanics of the recommended PR shape are listed with it.
>
> **Depends on [ADR-0059](0059-wiki-updates-are-captured-on-the-code-trunk-and-integrated-by-review.md)** (Unattended runs, the Integrity check), **[ADR-0060](0060-evidence-commits-are-recorded-per-reference.md)** (the refresh row) and **[ADR-0062](0062-page-refresh-may-add-evidence-for-new-dependents.md)** (the dispatch lane for New-dependent items).
>
> **Amends** [ADR-0040](0040-freshness-anchors-are-trunk-only.md) (:21: the Sweep record and Attempt records are a cost memo over a sweep's inputs, and the kinds persisted and read back are listed) and [ADR-0028](0028-drift-repair-at-the-point-of-change.md) (the post-merge sweep gets a concrete runner). ADR line numbers refer to main at cba7648.

ADR-0040:21 moved drift repair to a whole-wiki sweep after merge, but nothing runs it. With protected trunks and a wiki repository (ADR-0059), an unattended sweep has to arrive as a PR in W like every other wiki update. This ADR fixes what must hold whichever options a team picks, and records those options with their recommended defaults.

## Decided

**Selection follows the verdict.** A sweep refreshes exactly the Pages whose Freshness verdict recommends refresh, minus Pages whose stale units all carry a matching Attempt record (below). A Stale Page with high Lag (the verdict says regenerate), a Page whose stale units are all Frontmatter-only (ADR-0060), a Page under a Checkout remedy, and a Page with off-line evidence are never selected, because their verdicts do not recommend refresh. Until P14, New-dependent items are offered only on a dispatch that names the Pages, the lane ADR-0059 grants Unattended runs.

**Bots never attest.** An Unattended run never writes `verified_*`, a per-Reference `verified_by`, an acknowledgement, a baseline advance or a Missing-evidence confirmation, never runs repair-anchor, and never fold-updates an existing Page. There are no PR-comment commands that carry human authority. Humans attest by committing to the PR branch, with C on its trunk. The Integrity check judges every non-merge bot commit.

**Bot branches are append-only, whatever the PR shape.** A run never rebases or force-pushes a bot branch, so reviewer commits keep their shas and a run's paid output is never overwritten. Every merge of W's trunk into a bot branch is followed by `codewiki attestations clear-void`, so a human Revalidation merged in from W's trunk cannot survive as a void stamp. A run opens or updates a PR only when its branch has file changes against W's trunk.

**Two records live on the bot branch, and only the next sweep reads them.**

- An **Attempt record** is a `CodeWiki-Attempt` trailer for each spawned Agent answer that wrote nothing, with the answer `unchanged`, `needs-full-repair`, `unaffected` or `unlocated`. A later sweep skips a stale unit only when a record matches all of: the Page, the Page revision (the Page file's blob oid in W), the unit, its captured hash, its current source hash, and the Agent configuration. So a human prose edit, or new code in the cited unit, sends the unit to an Agent again. The record also carries the Run anchor for audit, but a skip never matches on it, since every new C tip would otherwise pay again for code the unit does not cite. A record changes no verdict and clears nothing, and the PR body shows it as a checklist line.
- The **Sweep record** is a `CodeWiki-Sweep` trailer holding the run's full input key (C tip, wiki tree, policy hash, CodeWiki version, Agent configuration, caps, selection inputs and a digest of the Attempt records) and whether the run completed. Only a scheduled run may skip, on an equal key after a completed run; a `workflow_dispatch` or `repository_dispatch` run never skips.

Both decide only what a sweep pays for. No freshness surface reads them, so they are not the stored freshness claim ADR-0040:21 forbids. They are a cost memo keyed on the inputs a refresh reads, and not a proof that the result is unchanged: Agents are not deterministic, so a re-run on equal inputs could answer differently. ADR-0040:21 is amended to allow that approximation for what a sweep pays for, never for what any surface shows.

**Credentials.** The sweep job always full-clones C; ADR-0059 allows blobless only in jobs with no Agent step. Both checkouts use `persist-credentials: false`, and the W write token is minted only after the Agent step. PRs are never opened with `GITHUB_TOKEN`, since they would not trigger W's required check. When W requires signed commits, merges and commits go through the Merges and Git Data APIs. The Run anchor is C's tip, minted before any Agent call.

## Pending (chosen at P13)

| option | recommended default | alternatives |
|---|---|---|
| trigger | a schedule in W, with the Sweep-record skip and a no-cancel concurrency group | `repository_dispatch` from pushes to C (the optional, user-installed C workflow); manual `workflow_dispatch` only |
| PR shape | one rolling PR per cycle, squash-merged into W's trunk, with the mechanics below | one PR per run that skips Pages changed in any open bot PR; one PR per Category |
| token | a GitHub App: W contents, pull_requests and checks (write); C contents (read). Dispatch adds contents:write on W for `repository_dispatch`, or actions:write on W for `workflow_dispatch` | a fine-grained PAT |
| paying Agent | the DeepSeek API Agent: scoped access hard-enforced (ADR-0043), exact token usage, reads only tracked files | the `claude` or `codex` CLI: advisory scoping, estimated tokens, and an inherited environment |
| caps | per run, hard caps on Pages and Agent calls, exiting 3 when hit; per day, the schedule times the caps; a token cap only with an API Agent | values to be set |
| calibration repository | a real team repository with a wiki repository, chosen at P14 with its window and acceptable flag rate | none |

**Mechanics of the recommended PR shape.** They apply only if the rolling per-cycle PR is chosen:

- the bot branch is per cycle: after its PR merges or closes, the next run deletes it and starts from W's trunk, so a squash merge cannot leak old bot commits or their Attempt records into the next cycle;
- otherwise each run merges W's trunk into the branch; a conflict labels the PR and stops the run;
- before pushing, the run fetches and merges its own remote branch, with at most 3 retries, so a reviewer's push during a run is merged, not lost.

## We accept these costs

- **Agent spend.** Every scheduled run may pay for up to its caps, and the daily ceiling is the schedule times the caps. Attempt records avoid paying twice for the same inputs within a cycle, but a new cycle, a prose edit or new code in a cited unit pays again.
- **Review load.** Each cycle's PR carries refreshed prose, per-Reference checklists and Attempt lines that a human must read before merging; an unread PR simply grows.
- **Merge-forward stops.** Under the recommended shape, a conflict between W's trunk and the bot branch stops the run until someone resolves it, so a busy wiki can leave the sweep idle.
- **Skips are an approximation.** An Agent might have answered differently on a re-run with equal inputs; a skipped unit keeps its last answer for the rest of the cycle.

## Considered and rejected

- **PR-comment attestation.** A bot-authored commit cannot carry human authority past the Integrity check's per-commit rule.
- **Rebasing or force-pushing the bot branch.** Reviewer commits would lose their shas, and a run's paid output could be overwritten.
- **Skipping dispatched runs on the Sweep record.** A human-named dispatch is the only pre-P14 lane for New-dependent items; skipping it would change the result.
- **Keying Attempt records on the Run anchor.** Every new C commit would re-pay for units whose code did not change; the unit's current source hash is the input that matters.
- **A stored "last sweep" cursor.** It would be a freshness claim that can outlive the code it describes.
