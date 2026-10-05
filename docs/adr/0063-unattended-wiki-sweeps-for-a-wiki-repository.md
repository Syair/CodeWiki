# ADR-0063: Unattended wiki sweeps for a wiki repository

Status: Deferred by ADR-0065 (2026-10-05; accepted 2026-10-05, proposed 2026-09-23)

> **Deferred by [ADR-0065](0065-a-single-writer-wiki-needs-no-review-gate.md).** The wiki has one writer, so no bot sweeps it by PR. The design stands as written for a deployment that grants write access to a second writer or a bot.

> **Partly decided.** The rules under "Decided" hold whatever a team picks; each "Pending" option has a recommended default and waits for the user's choice at P13, the calibration repository at P14.
>
> **Depends on [ADR-0059](0059-wiki-updates-are-captured-on-the-code-trunk-and-integrated-by-review.md)** (Unattended runs), **[ADR-0064](0064-the-integrity-check-guards-wiki-prs.md)** (the Integrity check, the CI templates), **[ADR-0060](0060-evidence-commits-are-recorded-per-reference.md)** (the refresh row) and **[ADR-0062](0062-page-refresh-may-add-evidence-for-new-dependents.md)** (the dispatch lane for New-dependent items).
>
> **Amends** [ADR-0040](0040-freshness-anchors-are-trunk-only.md) (:21: the Sweep record and Attempt records are a cost memo over a sweep's inputs, added to [ADR-0064](0064-the-integrity-check-guards-wiki-prs.md)'s list of kinds persisted and read back), [ADR-0028](0028-drift-repair-at-the-point-of-change.md) (the post-merge sweep gets a concrete runner) and CONTEXT.md (new terms Sweep record and Attempt record). The amendments land with P13. ADR line numbers refer to main at cba7648.

ADR-0040:21 moved drift repair to a whole-wiki sweep after merge, but nothing runs it. With protected trunks and a wiki repository (ADR-0059), that sweep must arrive as a PR in W like any other wiki update.

## Decided

**Selection follows the verdict.** A sweep refreshes exactly the Pages whose Freshness verdict recommends refresh, minus Pages whose stale units all carry a matching Attempt record. Pages sent to regeneration (high Lag, or only Frontmatter-only stale units, ADR-0060), under a Checkout remedy or with off-line evidence are never selected, since their verdicts do not recommend refresh. Until P14, New-dependent items are offered only on a dispatch that names Pages (ADR-0062).

**Bots never attest.** A sweep has only an Unattended run's permissions (ADR-0059): it never Revalidates, acknowledges (ADR-0061's three rows), confirms missing evidence, runs repair-anchor or fold-updates an existing Page. No PR-comment command carries human authority. Humans attest by committing to the PR branch with C on its trunk, and the Integrity check judges every non-merge bot commit.

**Bot branches are append-only, whatever the PR shape.** A run never rebases or force-pushes a bot branch. Every merge of W's trunk into it is followed by `codewiki attestations clear-void`, so a human Revalidation merged in cannot survive as a void stamp. A run opens or updates a PR only when its branch has file changes against W's trunk.

**Two records live on the bot branch, and only the next sweep reads them.**

- An **Attempt record** is a `CodeWiki-Attempt` trailer for each spawned Agent answer that wrote nothing: `unchanged`, `needs-full-repair`, `unaffected` or `unlocated`. A later sweep skips a stale unit only when a record matches the Page, the Page revision (its blob oid in W), the unit, its captured hash, its current source hash and the Agent configuration. Its Run anchor is audit-only, never matched by a skip; the record changes no verdict, clears nothing, and is a checklist line in the PR body.
- The **Sweep record** is a `CodeWiki-Sweep` trailer holding the run's full input key (C tip, wiki tree, policy hash, CodeWiki version, Agent configuration, caps, selection inputs and a digest of the Attempt records) and whether the run completed. Only a scheduled run may skip, on an equal key after a completed run; dispatched runs never skip.

Both decide only what a sweep pays for and no freshness surface reads them, so neither is the stored freshness claim ADR-0040:21 forbids. Agents are not deterministic, so a skip may change the result; ADR-0040:21 is amended to allow that for spending, never for what a surface shows.

**Credentials.** The sweep job always full-clones C, since ADR-0064 allows blobless only in jobs with no Agent step, and both checkouts use `persist-credentials: false`. The W write token is minted only after the Agent step. `GITHUB_TOKEN` never opens a PR, since its PRs do not trigger W's required check. When W requires signed commits, merges and commits use the Merges and Git Data APIs. The Run anchor (ADR-0060) is C's tip.

## Pending (chosen at P13 and P14)

| option | recommended default | alternatives |
|---|---|---|
| trigger | a schedule in W, with the Sweep-record skip and a no-cancel concurrency group | `repository_dispatch` from pushes to C (the optional, user-installed C workflow); manual `workflow_dispatch` only |
| PR shape | one rolling PR per cycle, squash-merged into W's trunk, with the mechanics below | one PR per run that skips Pages changed in any open bot PR; one PR per Category |
| token | a GitHub App: W contents, pull_requests and checks (write); C contents (read); a dispatch adds W contents:write (`repository_dispatch`) or actions:write (`workflow_dispatch`) | a fine-grained PAT |
| paying Agent | the DeepSeek API Agent: scoped access hard-enforced (ADR-0043), exact token usage, reads only tracked files | the `claude` or `codex` CLI: advisory scoping, estimated tokens, an inherited environment |
| caps | hard per-run caps on Pages and Agent calls, exiting 3 when hit; the daily ceiling is the schedule times the caps; a token cap only with an API Agent | values to be set |
| calibration repository | a real team repository with a wiki repository, chosen at P14 with its window and acceptable flag rate (ADR-0061) | none |

**If the recommended PR shape is chosen:**

- the bot branch is per cycle: after its PR merges or closes, the next run deletes it and starts from W's trunk, so a squash merge leaks no old bot commits or Attempt records into the next cycle;
- otherwise each run merges W's trunk into the branch; a conflict labels the PR and stops the run;
- before pushing, the run fetches and merges its own remote branch, with at most 3 retries, so a reviewer's push during a run is merged, not lost.

## We accept these costs

- **Agent spend.** Every scheduled run may spend up to its caps. Attempt records avoid paying twice for equal inputs within a cycle; a new cycle, a prose edit or new code in a cited unit pays again.
- **Review load.** Each cycle's PR carries refreshed prose, per-Reference checklists and Attempt lines a human must read before merging; unread, it grows.
- **Merge-forward stops.** Under the recommended shape, a conflict merging W's trunk forward idles the sweep until a human resolves it.
- **Skips are an approximation.** A skipped unit keeps its last answer for the rest of the cycle.

## Considered and rejected

- **PR-comment attestation.** A bot-authored commit cannot carry human authority past the Integrity check's per-commit rule.
- **Rebasing or force-pushing the bot branch.** Reviewer commits would lose their shas, and a run's paid output could be overwritten.
- **Skipping dispatched runs on the Sweep record.** A human-named dispatch is the only pre-P14 lane for New-dependent items; skipping it would change the result.
- **Keying Attempt records on the Run anchor.** Every new C commit would pay again for units whose code did not change.
- **A stored "last sweep" cursor.** It would be a freshness claim that can outlive the code it describes.
