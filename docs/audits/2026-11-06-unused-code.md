# Unused-code audit — 2026-11-06

Baseline: `d576143d583b4841c2536d9dcfadf94b08fcca2d` (`claude/review-v1`).
Work branch: `codex/proven-unused-cleanup`. No push or merge.

## Scope and evidence standard

Enumerated all 930 tracked JS/TS source and configuration files. Built a local
TypeScript import/re-export graph and symbol-reference inventory, including
literal dynamic imports and the `@/` alias. Used that inventory only to find
candidates: computed imports and destructuring can evade symbol matching.
Confirmed each proposed change with tracked-repository text searches and its
actual callers. Generated output, dependencies and historical benchmark data
are not treated as executable source roots.

Roots include Next pages, layouts, error/loading boundaries, route handlers and
proxy; CLI `src/cli/main.ts`; MCP `src/lib/mcp/main.ts`; bin launchers; development,
build and benchmark scripts; config files; Vitest tests/setup and Playwright
specs. Documented experiment commands were checked separately. Declaration files
are included by tsconfig rather than by runtime imports.

Package contract: `package.json` publishes `bin`, `dist` and `skills`, with three
executable `bin` entries and no library `main` or `exports`. `next.config.ts`
excludes `src` from the standalone artifact. The seven declarations below are
internal source-module details, not executable entry points, route exports, MDX
registry entries, or a published source API.

## Batch 1 — remove seven unused export modifiers

**All seven implementations remain live and must stay.** Only their unused
module exports are removed. No test imports or accesses any of these seven
exports. Tests still exercise the implementations through their callers.

The following are the code-line matches at the baseline for
`git grep -n -w <symbol> d576143 -- .`. Line numbers are unchanged by this batch.
The additional prose/data matches are listed explicitly below.

| Export | Complete code match locations | Entry-point path; test use |
| --- | --- | --- |
| `internalError` | `src/app/api/http-errors.ts:102,131` (also JSDoc at 34) | API route → `handle` → `toResponse` → `internalError`; `http-errors.test.ts` tests `handle`, no direct export use |
| `ReviewHttpError` | `src/components/review/review-client.ts:19,29,34` | Review page → workbench → client `call` / `isSessionGone`; workbench tests exercise client behavior, no direct export use |
| `MAX_DIFF_CHARS` | `src/lib/review/context.ts:30,53` | Review diff route → `reviewFileDiff`; `session.test.ts` calls `reviewFileDiff`, no direct constant use |
| `MAX_PAGE_BODY_CHARS` | `src/lib/review/context.ts:32,199,200` | Review wiki route → `candidateWikiContext`; `session.test.ts` calls that function, no direct constant use |
| `verifyRefs` | `src/lib/review/explain.ts:306,398,399,418` | Explain/ask routes → `explainCandidate` / `askAboutCandidate` → `verifyRefs`; `session.test.ts` calls the public operations, no direct helper use |
| `REVIEW_IDLE_MS` | `src/lib/review/session.ts:19,50` | Review routes → create/get session → `sweep`; session tests use session operations, no direct constant use |
| `ALLOWED_SOURCE_EXTENSIONS` | `src/lib/source/window.ts:58,253` | Source route / MCP tools → source read operations → `resolveSourcePath`; source-window tests use the operations, no direct constant use |

Additional whole-repository search matches:

- `internalError`: historical text in
  `bench/experiments/review-v1/explain-run/explanations.json` at lines
  245, 292, 304, 1494, 1541, 1553, 1938, 1939, 1997, and
  `bench/experiments/review-v1/triage.jsonl:117`. These record older snapshots;
  they do not import or invoke the current export.
- `ALLOWED_SOURCE_EXTENSIONS`: documentation in
  `.codewiki/source-window-primitive.mdx:71,135`, a benchmark question in
  `bench/experiments/cod-214/qa-manifest.yaml:886`, and a historical explanation
  in `bench/experiments/review-v1/explain-run/explanations.json:24019`.
  The declaration and its behavior remain, so these references remain meaningful.
- The other five names have no matches outside their defining source files.

Module-specifier searches also found no namespace enumeration or string-name
dispatch depending on these exports. The three computed module imports found
are the CLI/MCP launchers and MCP dev launcher; they load generated bundles,
whose source entry points were included explicitly above.

## Kept: special entry points, test uses, and uncertain API intent

- Next default exports, `GET`/`POST`/`PUT`/`DELETE`, `metadata`, `dynamic`,
  `runtime`, `generateMetadata`, and proxy/config exports are framework contracts.
  No ordinary import is needed to call them.
- `src/components/wiki/graph/graph-canvas.tsx` is loaded by Next `dynamic` in
  `graph-view.tsx:31`. MDX components are registered in
  `src/components/mdx/index.ts` and used by string names in wiki content.
- `clearCategorizeRuns` is dynamically imported and called by
  `src/app/api/categorize/route.test.ts:29,70`. Similarly,
  `MAX_BODY_RESULTS`, `MAX_SEARCH_INDEX_PAYLOAD_BYTES` and `citationUnits` are
  used by dynamic-import tests. They are false positives from symbol matching.
- `src/lib/review/test-repo.ts` is a fixture used by review tests; absence from
  production roots does not make it unused.
- `src/types/jsdom.d.ts` supplies the `jsdom` ambient declaration through
  tsconfig's `**/*.ts` inclusion. It requires no runtime importer.
- `bench/experiments/review-v1/{build-inventory.mjs,build.mjs,mine-candidates.mjs,replay.ts}`
  are manual experiment entry points. Their headers and `inventory.md:15,61,111,116`
  document commands; `build.mjs` bundles `replay.ts`. `README.md:175` links the
  experiment. They are not orphan modules.
- `scripts/planning-decision-eval.ts` is a documented manual command
  (`docs/evaluations/2026-09-20-jev-planning.md:37,38` and ADR-0055), despite
  lacking a package-script entry. Its fixture module is imported by that command.
- Kept exported types that participate in live exported signatures:
  `AgentSetters`, review-eval's `ReviewGoldLocation`, `LocationScore`, `ArmSummary`,
  `PairedCase`, `PageDriftSummary`, `WikiReference`, `DiscoverOptions`,
  `ReviewToolCall`, test-repo's `Repo`, and `ReviewComparison`.
  No external named import was found, but these describe active contracts;
  export intent is less certain than for the private runtime helpers above.
- Kept three unused parameter names reported by extra compiler diagnostics:
  `input` in `project-switcher.test.tsx:93`, `areaId` in
  `planning-slices.test.ts:677`, and `slug` in
  `routing-map-readonly.test.ts:13`. Their functions are called by tests; deleting
  those functions would be wrong. Positional signature cleanup is outside this batch.

## Branches, flags and comments

Searched tracked source for literal constant conditions, boolean flag
declarations, and commented-out import/declaration/return/JSX patterns. No
removable disabled feature block was established. Boolean matches in production
were mutable lifecycle/state variables, not hard-coded feature switches.
The two `while (true)` loops in `code/graph/cluster.ts` and `util/async.ts` have
reachable `break`/`return` exits. The commented function in
`code/symbol-index.test.ts:46` is parser fixture input. JSX comment matches are
explanatory comments, not disabled components. No such blocks were deleted.

An additional compiler pass with `--noUnusedLocals --noUnusedParameters
--allowUnreachableCode false` reported only the three test parameters above,
and no unreachable-code diagnostics. This is bounded static evidence, not a
claim to prove every data-dependent branch of the program reachable.

## Validation and accounting

- Baseline `pnpm test`: 352 files passed; 4,408 tests passed, 6 skipped.
- Baseline `pnpm build`: passed.
- Batch `pnpm test`: 352 files passed; 4,408 tests passed, 6 skipped (92.69s).
- Batch `pnpm lint`, `pnpm typecheck`, `pnpm typecheck:compat`: passed.
- Batch `pnpm build:dist`: passed (Next production build, standalone assembly,
  CLI bundle, MCP bundle and distribution completeness gate).
- `git diff --check`: passed. The single batch passed; no restoration was needed.
- Playwright E2E was not run; the change only removes module export modifiers.
- Source delta: seven removed `export` modifiers across six files.
  Zero whole files, zero function/class bodies and zero complete source lines
  removed. Git will display seven line replacements, not seven deleted bodies.

Local scan output and full validation logs live in ignored
`.bench/dead-code-audit/`. The report records findings independently of those
temporary artifacts. No application or wiki state was intentionally edited.
