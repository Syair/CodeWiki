# Feature wiring and ownership audit

Base: `9983ecbb94884fff7dc12e1f03fbeb5ca6275d41`. Local branch:
`codex/untangle-feature-wiring`. No push or merge authorized.

The before diagram was generated and opened in Chromium before application edits.
It fits a 1400 × 900 viewport without document or sidebar scrolling. Selecting a feature
isolates its edges; selecting a numbered knot highlights its incoming feature
wiring; hovering a file reveals its full path. The adjacent JSON preserves every
edge and its source line. The refined diagram, rebuilt from the same pinned base,
has 33 entry-point groups, 555 files and 2,627 direct dependencies.

These are conservative **file dependencies**, not a call graph or proof that every
function runs. They include type imports, literal dynamic imports, literal and
template HTTP routes, ancestor Next layouts/error/loading files, framework proxy
and configuration links, and explicit MCP launch links. Three dynamic bundle
imports have explicit entry mappings; discovery notes also identify the proxy
declaration and a test-only helper reference. Third-party package internals,
runtime user repositories, generated bundles and assets are outside this source
map. Tests are inspected separately; they are not production entry points.

## Prioritized knots, recorded before edits

### 1. Planning run ownership is a caller protocol

- `src/lib/wiki/planning/outline-run.ts:153` captures identity and privately wraps
  writes, while `outline-batch.ts:576` separately compares `runId` and callbacks
  still mutate the project slot directly.
- `outline-batch.ts:759` awaits Categorization after its previous ownership check;
  lines 783–821 can then finalize a replacement run. Per-page callbacks at line 304
  and grouped callbacks at line 453 have the same ownership leak.
- `planning-throughput-service.ts:153` awaits disk history, then updates the current
  run's history projection. `planning-ops.ts:990` handles a late rejection by
  setting an error on the current project slot.
- Plan: capture one run handle beside the existing store and bind asynchronous
  mutations, progress callbacks and finalization to that identity. Preserve
  completed Page/backlog writes, cancellation, retention and retry semantics.
- Evidence: existing supersession tests cover generation drain and cached bootstrap;
  new regressions must cover Categorization, same-ID callbacks, history and errors.
  Consistent with ADR-0011, ADR-0034 and ADR-0036; no new storage abstraction.

### 2. Ask settlement can release another turn

- `src/components/wiki/ask-store.ts:158` conditionally clears its controller but
  unconditionally clears `pending`. `clearAskConversation` aborts and permits a new
  question before the old response settles.
- Reproduced against the actual bundled store/client/HTTP code with deferred fetch:
  submit A → clear → submit B → reject A with AbortError leaves B unanswered but
  `pending=false`; A also returns a request to restore its discarded question.
- Plan: bind post-response writes and settlement to the captured active turn;
  clearing revokes ownership, ordinary cancellation retains retry semantics.
- Tests must cover old success and failure, clear without replacement, ordinary
  cancellation, and ordinary failure. ADR-0052's shared ephemeral conversation stays.

### 3. Review imports the Ask feature for transport setup

- `src/lib/review/explain.ts:28` imports `writeAskMcpConfig` from the full Ask module.
  `src/lib/wiki/ask/ask.ts:245` owns a temporary configuration writer used by both.
- Plan: move the shared read-only MCP attachment to an independent lower module;
  keep Ask's wiki-only allowlist and Review's source-reading allowlist separate.
- Existing Ask integration tests assert endpoint environment, tool restriction and
  cleanup. Preserve dev/bundled entry selection and Unattended authority. ADR-0052
  and ADR-0070 explicitly require separate feature charters.

### 4. Retained generation logs reverse-engineer an unbounded reducer

- `src/lib/wiki/generation/gen-run.ts:41` documents a workaround for the old
  short-lived component consumer. Its `foldGenEvent` computes an unbounded result,
  detects string append by prefix/length, extracts the suffix and bounds it again.
- `reduceGenEvent` has only one production caller now; the browser imports the
  event contract and initial progress, not the reducer.
- Plan: one server-side reducer owns bounded appends. Keep the shared wire contract
  browser-safe: the byte-bounding helper uses Node Buffer.
- Preserve UTF-8 boundaries, truncation marker, 64 KiB ceiling, event phases and
  cancellation clearing the log. Existing reducer and retained-run tests apply.

### 5. Presentation callers encode Agent wire fields

- `src/components/wiki/use-generation.ts:87,110` names `GenRequest` and calls the
  separately exported encoder before the client. `createRunClient` already has an
  encoding seam; Categorization and Refresh use it.
- `src/components/review/review-workbench.tsx:147` similarly constructs wire fields;
  `review-client.ts:46` exports the encoder's return type to presentation callers.
- Plan: clients accept the selected Agent and encode internally. Preserve explicit
  empty generation agentId, omission of default model/effort, Review fallback nulls,
  callback identity, cancellation and the existing distinct error contracts.

### 6. Planning success publication leaks into the hook

- `src/lib/wiki/planning/planning-client.ts:40` exposes eight raw mutations separately
  from `publishOutlineState`; `use-planning-session.ts:175` recognizes and publishes
  their snapshots so the Sidebar receives updates.
- Plan: successful mutation reconciliation belongs inside the client. Keep failure
  display and reattachment ordering in the hook: errors appear before the re-read
  finishes. Malformed successes still trigger a read.
- Existing PlanShell tests assert successful publication without another GET and
  failed-start reattachment; add tests through every public mutation and the feed.

## Deliberately retained

- Generation, reformat and process-run adapters own different lifecycle/refusal
  behavior; deleting them would spread those responsibilities.
- ConsolidateView composes independently owned gated workflows; its size does not
  make it an empty wrapper.
- Review's HTTP transport has distinct thrown errors, JSON-null fallback, abort and
  session-loss semantics. It is not equivalent to ActionResult transport.
- Ask's overlay and full page have different interaction and promotion behavior.
- Confirmation, run-route and target adapters centralize real contracts.
- Legacy migration readers and complete regeneration remain supported behavior.
  A comment saying legacy does not establish dead code.
- Existing Publication transactions, StructuralPass, Planning contract and initial
  runAttempt consolidation were already in the base, not work from this audit.
- Authored wiki citations to the moved MCP writer and generation reducer remain
  historical evidence. They need the normal Drift/refresh workflow; this refactor
  does not rewrite their evidence stamps or `.codewiki/index.json`.

## Implemented boundaries

| Knot | Result | Local commit |
|---|---|---|
| 1 | `capturePlanningRun` owns resumed writes, callbacks, history projection and finalization; replacement/expired-run writes are ignored | `07d21c0` |
| 2 | Ask clear revokes the active turn; only its owner may publish a response or clear pending | `0d988bc` |
| 3 | Ask and Review use `agents/mcp-attachment.ts`; their different tool policies remain in their features | `3c02c1b` |
| 4 | `gen-progress.ts` bounds every log append directly; the suffix-inference wrapper is gone | `c7d45d3` |
| 5 | Generation and Review clients encode Agent selection; presentation callers no longer construct transport fields | `3b39ec3` |
| 6 | All eight Planning mutations reconcile successful responses into the shared feed; the hook retains failure display and recovery | `af155d6` |

## Validation ledger

Each numbered batch runs affected tests and the production build. Full-suite
checks cover the baseline, the broad Planning ownership change and the final
combined result. A failing batch is restored before a revised attempt.

| Stage | Result | Evidence |
|---|---|---|
| Baseline | 354 files; 4,429 passed, 6 skipped; 306.15 s | `.bench/untangle/baseline-tests.log` |
| Planning reproduction | Four new regressions fail on the original code; test-only batch restored | `.bench/untangle/ownership-before.log` |
| Planning attempt 1 | 150 passed, 1 failed: Categorization variable shadow; entire batch restored | `.bench/untangle/ownership-focused.log` |
| Planning revised attempt | 151 passed across 8 suites; native typecheck passed | `.bench/untangle/ownership-focused-2.log`, `ownership-types.log` |
| Planning final | Full suite: 4,435 passed, 6 skipped; distribution build passed; committed as `07d21c0` | `.bench/untangle/knot1-tests.log`, `knot1-build.log` |
| Planning cleanup | 151 focused tests passed; final import cleanup: 53 passed; targeted lint clean | `.bench/untangle/knot1-final-focused.log`, `knot1-import-cleanup-tests.log`, `knot1-final-lint.log` |
| Ask turn ownership | 23 tests across 4 suites passed; distribution build passed; committed as `0d988bc` | `.bench/untangle/knot2-tests.log`, `knot2-build.log` |
| Shared MCP attachment | 71 tests across 4 suites passed; distribution build passed | `.bench/untangle/knot3-tests.log`, `knot3-build.log` |
| Generation reducer | 62 tests across 6 suites passed; distribution build passed | `.bench/untangle/knot4-tests.log`, `knot4-build.log` |
| Agent encoding | 50 tests across 6 suites passed; distribution build passed | `.bench/untangle/knot5-tests.log`, `knot5-build.log` |
| Planning mutation feed | 38 tests across 4 suites passed; distribution build passed | `.bench/untangle/knot6-tests.log`, `knot6-build.log` |
| Final combined suite | 360 files; 4,467 passed, 6 skipped; 342.95 s | `.bench/untangle/final-tests.log` |
| Final static checks | Lint, native TypeScript and compatibility TypeScript all passed; combined validation command exited 0 | `.bench/untangle/final-lint.log`, `final-types.log`, `final-types-compat.log` |

The six baseline skips exercise POSIX permission/symlink behavior unavailable on
this Windows host. All six batches are implemented and individually validated.
The complete combined suite, lint and both TypeScript compilers passed.
Each distribution build includes the Next application, CLI and MCP bundles.

## Local visual evidence

Artifacts live in
`C:/Users/Yang.DESKTOP-7M0AM6K/.codex/visualizations/2026/11/06/01a1b340-3376-73e3-be79-24aeb5d75451/untangle/`:

- `before.html` and `before.json`: pinned `9983ecb`, 33 entry groups, 555 files,
  2,627 direct dependencies. Six red numbered knots identify source locations and fixes.
- `after.html` and `after.json`: 33 entry groups, 557 files, 2,631 direct dependencies.
  Six green numbered locations identify the resulting owners.
- `before-verification.json` and `after-verification.json`: browser measurements,
  click checks and zero page errors at 1400 × 900; sidebar height equals scroll height.
- `comparison.png`: one 1800 × 1100 image with the six before paths on the left
  and their after paths on the right. Rendered and visually inspected.

File/edge counts describe inventory and conservative reachability, not a reduction
in complexity score. The two new production modules make ownership explicit.

## Completion audit

- The initial one-screen diagram preceded application edits; its refined before
  data still reads only the pinned base. All six original source anchors were
  checked against `git show 9983ecb:<path>`.
- The six application commits follow the numbered priority order on the new
  `codex/untangle-feature-wiring` branch. Every batch has test and build evidence.
- The failed first Planning attempt was restored before the revised implementation.
  No failed application batch remains in the branch.
- Final source inspection confirms all six resulting boundaries. The independent
  MCP attachment, direct bounded reducer, client-owned encoding and eight shared
  Planning mutations are recorded in `boundary-checks.json` beside the diagrams.
- The comparison image has before on the left and after on the right. Both wiring
  pages fit one screen, expose full file paths and link their complete edge data.
- No push or merge was performed. Generated browser diagnostic output was removed;
  local test logs and artifact-generation scripts remain under ignored `.bench/untangle`.
