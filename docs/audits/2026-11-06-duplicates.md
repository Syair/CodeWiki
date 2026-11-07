# Duplicate implementation consolidation — 2026-11-06

Base: `6935533` (the previous, committed unused-export cleanup).
Branch: `codex/consolidate-duplicate-implementations`. Local only; no push or merge.

## Method and result

Compared function bodies across 565 tracked non-test JS/TS source and configuration
files, including identifier-normalized candidates. Checked candidate bodies,
imports, captured state and callers before editing; matching text alone was not
treated as equivalent behavior. Follow-up searches covered inline variants of
the selected operations. Existing tests were kept independent of the implementation.

Consolidated **15 groups**, retaining the implementation described below and
redirecting the duplicate call sites to it. Public domain wrappers such as
`revision`, `wikiDirExists` and `digestText` retain their signatures while
delegating to the shared implementation. Different payload construction,
normalization, bounds, error policy and state ownership remain at the callers.

Source accounting against the base, including all new helpers under `src/` and
`scripts/`: **309 lines removed, 224 added, 85 net lines saved**. This counts
physical source lines, including comments and imports. This audit document is
excluded from the savings; documentation makes the total repository diff larger.

## Groups merged and tests run immediately afterward

Every listed focused test command completed successfully. Full commands and
outputs are retained locally under ignored `.bench/duplicates/group-*.log`.

| Group | Retained implementation and why | Replaced implementations / callers | Tests passed |
| --- | --- | --- | ---: |
| 1. UTF-8 SHA-256 | Existing `util/hash.ts::sha256Hex` / `shortSha`, already pinned by known-digest tests | Evidence pack; scout cache; routing-map digest; wiki lock path; refresh revision; page-graph memo key; benchmark fingerprint/trace; Review snapshot/candidate ids; Impact ids; area-refresh token. Original serialization and each truncation length remain unchanged. | 246 / 14 files |
| 2. Record guard | `util/is-record.ts::isRecord`, the unchanged non-null, non-array object predicate | Credentials parser, import-graph config parser, versioned artifacts | 108 / 3 files |
| 3. Process liveness | `util/process-alive.ts::processAlive`, preserving `kill(pid, 0)` and EPERM-as-alive | Cross-process locks' `pidAlive`, Review worktrees' `processAlive` | 15 / 2 files |
| 4. Intersection count | Existing loop from `util/text-match.ts`, now exported as `intersectionSize` | `sharedCount`, parent-by-references' local `intersectionSize`, inline overlap-coefficient loop. Scoring formulas and empty-set guards stay distinct. | 18 / 2 files |
| 5. Integer limits | `util/numbers.ts::boundedInteger`, unchanged integer-only acceptance and [1,max] clamp | Repository tools' `integer`, symbol tools' `limitOf`; all six calls redirected | 53 / 2 files |
| 6. Whole-number options | `util/numbers.ts::wholeOrDefault`, unchanged finite check, floor, minimum and fallback | Identical `whole` closures in native runtime policy and evidence configuration | 34 / 2 files |
| 7. Bare symbol names | `code/symbol.ts::bareSymbolName`, alongside the existing dependency-free symbol vocabulary | Review's `bareOf`, Impact's `bareName`, Impact I/O's inline extraction, ambiguity guidance | 178 / 5 files |
| 8. Optional text reads | `fs/read-text.ts::readTextIfExists`, UTF-8 with ENOENT-only absence | Planning's `readPreviousSurvey`, routing-map's `readRoutingMapSource`; all four calls redirected | 73 / 4 files |
| 9. Access checks | `fs/path-exists.ts::pathExists`, F_OK with every access error returning false | Publication's `fileExists`, slug minting's `exists`, Review discovery's inline access check | 126 / 3 files; then 12 / 1 file for the inline call |
| 10. Add-project handlers | Local `ProjectSwitcher` helpers `handleAddKeyDown` and `cancelAdd`, retaining the same component state | Both inputs' Enter/Escape handlers and the Cancel button's reset sequence | 4 / 1 file |
| 11. Set membership toggles | `util/sets.ts::toggleSet`, always copying before add/delete | Refresh Areas, Standard Consolidation, graph type filters, sidebar collapse, Planning review page/group toggles | 56 / 6 files |
| 12. Directory checks | `fs/path-exists.ts::pathIsDirectory`, catch-all around `stat().isDirectory()` | Migration's local helper, policy's public `wikiDirExists` wrapper | 45 / 2 files |
| 13. Terminal CLI errors | `scripts/exit-with-error.ts::exitWithError`, preserving Error formatting, raw non-Error output and exit 1 | analyze-ask-default, analyze-routing, bench-impact, bench-retrieval, bench-seed, bench-trace | 15 / 2 files |
| 14. Graph edge packing | Existing local edge lookup in `reader/graph-payload.ts`, returning zero or one tuple directly | Ordinary-edge and overlap-edge `flatMap` callbacks | 25 / 2 files |
| 15. Planning title errors | `page/title-rule.ts::runbookTitleIssues`, preserving order and exact message text | Outline, Merge and Scout title-issue map/filter blocks | 78 / 4 files |

The per-group counts overlap; they are not a unique-test total.

## Similar code kept separate

| Candidates | Difference or unresolved contract |
| --- | --- |
| `components/review/review-client.ts::call` vs `lib/http/action-result.ts::fetchJson` | Review throws `ReviewHttpError` and parses JSON failures as null. The general transport returns `ActionResult`, handles text/error bodies and cancellation, and constructs JSON requests. Substituting one changes caller behavior. |
| `getJson` vs `getJsonIfChanged` | Conditional reads treat 304 as successful unchanged data and retain ETags; ordinary reads do neither. |
| Agent vs decision credential clients | They select different endpoint families. Both already delegate to `credentialClient`; the remaining wrappers are routing contracts. |
| Integer limits vs finite-number options vs Impact policy bounds | Integer limits reject fractions; whole-number options floor them; Impact options also impose a maximum. They intentionally remain different functions. |
| `code/hash.ts::contentHash` vs raw string digests | Content hashing normalizes line endings/trailing whitespace and trims before producing 16 characters. Raw identities must distinguish those bytes. Repository-content hashing also accepts raw Buffers and incremental hashing uses multiple updates; these were not replaced by the string helper. |
| `readTextIfExists` vs survey/cache readers with catch-all fallbacks | Missing files are not equivalent to unreadable or malformed files. Permission failures still propagate where they did before. |
| `pathExists` vs migration's `stat` existence probe | `access(F_OK)` and `stat` are different filesystem operations. The migration probe was kept. |
| Review snapshot's directory probe vs `pathIsDirectory` | `.then(success, failure)` catches a rejected stat, but a throw inside the success callback rejects the promise. The try/catch version catches both. The snapshot expression remains unchanged. |
| `scripts/prepare-standalone.mjs::exists` vs the TypeScript access helper | The standalone build script must run directly under Node before bundling. Importing a source `.ts` helper would change that runtime contract. |
| Import-graph/bootstrap/discovery/survey cache factories | Different paths, schemas, versions and identities. Storage mechanics already share `versionedArtifact`. |
| Categorization and generation run starters | Similar wrapper text captures different stores, runners, detail shapes and retention state. Lifecycle mechanics already share `createRunStore`. |
| Outline, Survey and Category output appenders | Different state fields and byte budgets; Category also substitutes an empty string when its field is absent. Their bounded append algorithm already shares `appendBoundedStdout`. |
| ReviewView title/purpose/topic edits | Title edits trim, reject blank values and use `rename`; purpose/topic edits preserve whitespace and update different fields. |
| Area/Category title validators vs Planning title errors | Area errors include Area ids; Category errors include category labels and interleave membership errors. Reusing Planning's formatted output would change messages/order. All already use `flagRunbookTitle`. |
| `scripts/bench.ts` and `bench-seed.ts` argument `need` closures | Identical-looking text captures different parser cursors and distinct module-local `UsageError` classes. Error identity and usage handling were retained. |
| GenerationProgress vs BatchProgressView auto-scroll effects | Different stream dependencies and component lifecycles; the surrounding progress UI also has different completion/retry behavior. No shared component was substituted. |
| Benchmark anchor vs Review snapshot wrappers | Different acquisition inputs, ownership and release contracts despite the shared try/finally shape. |
| Evidence-placement memo settlement callbacks | Separate generic/first-parent memo paths, identity checks and derived-result handling. Consolidating them would need additional concurrency reasoning; left unchanged. |

Small render/adapter callbacks that simply invoke an already shared operation
were not counted as independent implementations. This is a conservative
consolidation of demonstrated equivalents, not a proof that no other semantic
duplication exists anywhere in the repository.

## Final validation

- All 15 group-level checks passed before proceeding to the next group.
- Initial full suite after group 14: 350 files passed, two tests hit their
  unchanged 5-second timeouts (`scripts/cli-bundle.test.ts` status JSON and
  `outline-batch.test.ts` same-batch links). No assertion failures were reported.
- Those two suites passed serially: 38 tests in 2 files. No timeout settings or
  test expectations were changed.
- Final full suite after group 15, using `vitest run --maxWorkers=4`: **352 files
  passed; 4,408 tests passed, 6 skipped**, in 168.22 seconds.
- Benchmark command build (`node scripts/build-bench.mjs`): passed.
- Final `pnpm lint`, `pnpm typecheck`, `pnpm typecheck:compat`: passed.
- `pnpm build:dist`: passed, including Next production compilation, standalone
  assembly, CLI and MCP bundles, and the distribution completeness gate.
- `git diff --check`: passed.
- Browser E2E was not run. Existing DOM/component tests were run for UI groups.
- No credentials, account settings, wiki content, dependency versions or test
  expectations were intentionally modified.
