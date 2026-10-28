# Review v1 — delivery report

Date: 2026-10-28. Branch `claude/review-v1`, from `d503b53`. Plan: `docs/plans/review-v1-implementation-plan.md`. Decision: ADR-0070.

This report answers the six questions the plan asks of the delivery. Every number here comes from the 11 **development** cases. They are Agent-confirmed, not human-confirmed, and there is no held-out set. No number below is evidence that Review helps a real PR review.

## 1. What was implemented

| Stage | What exists | Where |
| --- | --- | --- |
| 0 | Inventory of all 520 non-merge commits, 11 confirmed missed-change cases, an exploratory replay | `inventory.md`, `cases.json`, `gold.json` |
| 1 | **Review snapshot**: refs resolved once; detached worktrees for `before` and `head`; wiki at `before` (In-repo shape) or the Wiki repository's pinned HEAD; never fetches; typed errors. **Candidate discovery** from three sources (Shared Page, Import mention, Occurrence), merged per Citation unit with every reason kept, in the frozen order `review-1`. | `src/lib/review/{snapshot,discover,types}.ts`, ADR-0070, CONTEXT "Review" |
| 2 | Frozen pre-registration; a separate scorer; `pnpm bench:review` with two arms plus the fan-out comparison; development run | `preregistration.md`, `src/lib/bench/review-eval.ts`, `scripts/bench-review.ts`, `dev-run/` |
| 3 | In-memory sessions (3 at most, 30 min idle); read routes for source at either side, one file's diff, and Pages with citation status and Page Lag; the `/review` workbench (three columns, full change list, one column at a time on narrow screens, keyboard list navigation); Sidebar link; README entry | `src/lib/review/{session,context,wire}.ts`, `src/app/api/review/*`, `src/components/review/*` |
| 4 | Agent explanation (top 3 automatically, the rest on click) and follow-up questions, reading only the pinned `head` worktree; every cited location checked against the snapshot; tool trace; cancellation; a session-scoped memo; `pnpm bench:review --explain` | `src/lib/review/explain.ts`, `/api/review/{explain,ask}`, `stage4-config.md`, `explain-run/` |
| — | Orphan recovery: worktrees carry their owner's pid, and the next snapshot removes those a killed server left | `src/lib/review/worktrees.ts` |

Read-only by test: the route journey checks that an uncommitted edit, the branches, HEAD and the wiki dir are unchanged after a full review (`src/app/api/review/routes.test.ts`). The e2e journey checks the same against this repository (`e2e/review.spec.ts`).

Not built (v1 scope, per the plan): persisted judgments or notes, re-review across pushes, GitHub write-back, running tests, wiki updates, a call graph.

## 2. Which real missed changes were found

Counted gold locations (outside the diff): 12 of 16. Four sit inside a declaration the diff itself changed (R02, R08, R10 ×2) and are reported, not counted.

| Case | Gold location | `all` rank | `no-shared-page` rank | Sources |
| --- | --- | --- | --- | --- |
| R01 | `commit.ts#commitChange` | 144 | 90 | import |
| R01 | `http.ts#toResponse` | — | — | |
| R03 | `capture.ts#capture` | 72 | 29 | import, occurrence |
| R03 | `save-page.ts#resolveCapabilityAnchors` | 40 | 81 | import, occurrence, Shared Page |
| R03 | `save-page.ts#resolveReferencesStrictly` | 41 | 82 | import, occurrence, Shared Page |
| R03 | `repair.ts#proposeForSymbol` | 79 | 34 | import, occurrence |
| R04 | `save-page.ts#savePage` | 12 | 16 | import, occurrence, Shared Page |
| R05 | `read.ts#RESERVED_SLUGS` | — | — | |
| R06 | `treesitter.ts#appNodeModules` | — | — | |
| R07 | `treesitter.ts#appNodeModules` | — | — | |
| R09 | `git.ts#resolveTrackingRef` | 241 | 189 | occurrence |
| R11 | `check.ts#probeSymbol` | 76 | — | Shared Page only |

- **Found anywhere in the list: `all` 8/12, `no-shared-page` 7/12.** The difference is R11, the one location only a Page connects.
- **Found in the top 10: 0/12 in every arm**, including the fan-out re-sort. Today a reviewer reads past rank 10 before reaching any gold location.
- The 4 never found relate through a route directory and a reserved-slug list (R05), a build output path (R06, R07) and an error class mapped at the HTTP boundary (R01 `toResponse`). None of the three sources sees those relations.
- Discovery is deterministic: two repeats gave identical ids and order.

## 3. How long the lists are

| Arm | Min | Median | Max | Cases over 300 |
| --- | --- | --- | --- | --- |
| `all` | 23 | 267 | 679 | 5 of 11 |
| `no-shared-page` | 7 | 180 | 498 | 3 of 11 |

Median ratio `all` / `no-shared-page`: 1.48 (per case 1.12 to 3.29). Median discovery time ratio: 1.03 (per case 0.87 to 1.52). Discovery takes 3 to 34 s per case, including checking out both worktrees.

## 4. Does Shared Page help, relative to the baseline?

**Not shown.** The pre-registration's rule needs at least 10 human-confirmed held-out cases. There are none, so the rule cannot be applied.

What the development cases do show:

- one gain in recall (R11) and no loss;
- in rank, Shared Page moved three found locations up (R03 ×2 by about 40 places, R04 by 4) and four down (R01, R03 ×2, R09, by 50 to 54 places). Its candidates push others down the list. None of these moves crosses the top-10 line;
- the list is about 1.5× longer at a negligible time cost.

The fan-out order was tried on these cases and rejected before the freeze (6 of 8 ranks worse). It stays a separate comparison.

## 5. Which transports were tested for real

| Transport | How | Result |
| --- | --- | --- |
| DeepSeek API Agent, `deepseek-v4-flash`, effort `high`, repository tools | HTTP routes on the dev server (R04 snapshot): explain + follow-up + close | Explained in 205 s with 60 tool calls (526k input tokens, 94% cached), 0/10 references unverified; follow-up answered in 170 s with 53 calls, 0/8 unverified |
| Same, packaged app (`pnpm build:dist`, `bin/codewiki.mjs`) | Same flow on the built standalone server | Explained in 260 s, 67 tool calls, 0/8 references unverified; Page Lag computed on `origin/main` |
| Claude Code CLI (default model) over the MCP channel (Live endpoint read tools) | HTTP routes on the dev server | Explained in 35 s; follow-up in 60 s; all 11 references verified. Its tool calls are not visible to CodeWiki, so there is no trace. |
| Codex CLI (degraded: no tools) | Not run against a real model | Covered only by the fake-Agent test of the degraded path |

The e2e journeys use an intercepted Agent. They prove the workbench's behaviour, not any provider's.

### The explanation run (pre-registered measures)

Configuration named before the run: `stage4-config.md` (DeepSeek `deepseek-v4-flash`, `high`, API repository tools). Each arm's top 3 was explained once on each of the 11 cases. Output: `explain-run/`.

| Measure | `all` | `no-shared-page` |
| --- | --- | --- |
| Explanations run / completed | 33 / 33 | 33 / 32 |
| Explanation hit (gold problem named) | 0, not measurable: no gold location in any top 3 | same |
| Concrete questions (unlabelled claims) | 14 | 12 |
| Cited references / unverified | 258 / 0 | 242 / 0 |

- **Hits.** The pre-registered explanation hit needs a counted gold location in the top 3, and there is none on any development case. Rule 6 of the decision rule therefore cannot be tested here.
- **Claims.** 26 explanations ended in a concrete question about a non-gold candidate. Nobody has read them against the code, so they are counted, not judged. Some may name real problems the gold set does not hold.
- **Reference checks.** All 500 cited locations resolved at the pinned revision or snapshot wiki. That shows the Agent cites real code, not that its reading is right.
- **Stability.** 16 candidates were explained in both arms. 6 of them got opposite verdicts. The two prompts can differ by the Shared Page reason and which Pages are shown, so with one run each, model variance and the prompt difference cannot be told apart.
- **Failure.** One explanation failed: twice the Agent sent `unknowns` as a single string. Like the reference cap before the run, this was a schema too strict for a valid answer. A lone string is now accepted as one unknown; this change came after the run, so the run's count stands.
- **Cost.** 1,667 tool calls (25 per explanation on average). Each explanation took 13 to 298 s, median 76 s. A review explains its top 3 in parallel, so the reviewer waits a median of 105 s and at most 298 s. Tokens over 66 explanations: 19.9M input, 91.5% served from the provider's cache, and 0.65M output. Per review that is about 900k input (77k uncached) and 30k output. No price is computed here.

## 6. What is still unknown

- **Whether any of this helps on real reviews.** All 11 cases are development cases, Agent-confirmed, from one repository. A held-out set needs ≥10 human-confirmed cases mined after `d503b53` (or from another repository), with gold written before discovery.
- **Whether the order is any good.** No gold location reached the top 10 in any arm, so "explain the top 3" is not yet aimed at the right candidates. A better order is a new policy version, measured on its own.
- **Whether the explanations are right.** The 26 concrete questions are unlabelled. Nobody has read them against the code to say which are real problems, and 6 of 16 verdicts flipped between the two arms.
- **Whether the wait is acceptable.** A reviewer waits a median of 105 s for the first three explanations. No reviewer has used the workbench yet.
- **Codex** was not run, and the Claude CLI was run once with its default model.
- **Wiki repository shape** is covered by one unit test (pinned HEAD; uncommitted Pages ignored). Every real run used the In-repo shape.
- **Recall of the stage-0 scan** is unknown: fixes whose subject has no cue word were never seen.
