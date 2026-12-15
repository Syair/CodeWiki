# Workspace impact hints and selective expansion

**Decision on 2026-12-15 — keep Phase 1 opt-in.** The first response
used 80.2% fewer bytes than the pilot summary across eight synthetic
changes. An independent repeat measured 80.3%. The compact CLI took
2.1% longer in the first run and 3.6% less time in the repeat. Both
projections did the same bounded work. Current source anchors surfaced
two of the 21 affected files. Searching with or without hints returned
the same 39 visible consumer files. These results do not establish a
reduction in Agent work.

Keep independent exploration and the V1 summary available. Defer the index
and default rollout. Investigate checkout verification first. Require a
separate decision before a paid trial, work on an index or any rollout.

## Scope and design review

The checkout started clean on `main` at
[`d64c61e0`](https://github.com/Syair/CodeWiki/tree/d64c61e0c97185a8d4ffc995ad91c17ab07c56b1).
The [original report](../workspace-impact/README.md), its two JSONL files
and the original fixtures remain in place. The review checked
[PR 236](https://github.com/Syair/CodeWiki/pull/236) and the completed Linear
records COD-210, COD-306 through COD-310, COD-316 and COD-332. They describe
the historical baseline. No ticket was created or updated.

The December 14 proposal correctly identifies forced retrieval as an
unproven cost. Its first phase is testable with the existing engine.
Three design choices matter for interpreting this implementation.

1. **Calling the operation already costs work.** The Agent may skip it.
   Server-side `auto` still checks the registered Workspace and input.
   A recommendation never starts a second analysis or invokes a model.
2. **Coverage comes before candidate count.** A short result must retain
   weak evidence, provenance and unresolved scope. One context owns its
   candidate ids. A repeated reason shares space, while distinct paths
   remain selectable. Even an empty result needs source verification.
3. **A small response is a delivery measurement.** Expansion still replays
   the analysis. The study separately accounts for process startup, scan
   work, tool schemas, preparation and repeated calls. Discovery overhead
   is real even for a caller who ultimately skips the tool.

The [API guide](../../src/lib/wiki/workspace-impact/README.md#compact-impact-hints-and-expansion)
covers request shapes, examples, gap handling and rollback. The actual
surfaces and implementation are as follows.

| Area | Changes |
| --- | --- |
| Shared analysis | [analysis.ts](../../src/lib/wiki/workspace-impact/analysis.ts) and [index.ts](../../src/lib/wiki/workspace-impact/index.ts) share authorization, input freezing, analysis and replay. [git.ts](../../src/lib/wiki/workspace-impact/git.ts) obtains prefix and HEAD in one Git read at both checks. |
| T1 projection | [hint-schema.ts](../../src/lib/wiki/workspace-impact/hint-schema.ts), [hint.ts](../../src/lib/wiki/workspace-impact/hint.ts), [render.ts](../../src/lib/wiki/workspace-impact/render.ts), [schema.ts](../../src/lib/wiki/workspace-impact/schema.ts), [relationships.ts](../../src/lib/wiki/workspace-impact/relationships.ts) and [traverse.ts](../../src/lib/wiki/workspace-impact/traverse.ts) retain scoped evidence, detect multiple publishers and count known omissions. |
| T2 strategy | [strategy.ts](../../src/lib/wiki/workspace-impact/strategy.ts) selects from caller observations. [Agent guidance](../../skills/codewiki-wiki/SKILL.md), the glossary and project README explain independent exploration and escalation. |
| T3 selection | [progressive.ts](../../src/lib/wiki/workspace-impact/progressive.ts), [artifact.ts](../../src/lib/wiki/workspace-impact/artifact.ts) and [expand.ts](../../src/lib/wiki/workspace-impact/expand.ts) validate the original context and issued ids, then fit whole paths into one batch. No materialized evidence index. |
| HTTP | [Shared operations](../../src/lib/wiki/operations/workspace-impact-ops.ts) dispatch explicit `mode` on [impact](../../src/app/api/workspaces/impact/route.ts) and [detail](../../src/app/api/workspaces/impact/detail/route.ts). Both keep the existing upload, origin, cancellation and no-store rules. |
| CLI | [workspace-impact.ts](../../src/cli/workspace-impact.ts) adds `hint`, `auto` and `expand`. V1 `summary` and `detail` remain available. Exit 3 still carries usable partial JSON. |
| Live endpoint | [server.ts](../../src/lib/mcp/server.ts), [tool names](../../src/lib/mcp/tool-names.ts) and [impact tools](../../src/lib/mcp/tools/workspace-impact-tools.ts) add `get_workspace_impact_hint` and `get_workspace_impact_expansion` only with `CODEWIKI_MCP_IMPACT_HINTS=1`. Both are reads. |
| T4 evaluation | [Runner](../../scripts/bench-workspace-impact.ts), [study sources and tests](../../scripts/impact-study), [V1 comparison](compare-v1.mjs) and [measurement script](measure.mjs). The application UI has no new mode or default. |

The supported Workspace limit is 12 members. The largest fixture uses
all 12 with actual dependencies. The proposed 20–50-member experiment
would require changing that product bound. No authorized real-change
corpus with independent truth was available. All measurements below are
synthetic. The time ceiling stays at the existing 15 seconds, up to 30
seconds on request. A guessed 1.5-second ceiling would interrupt evidence
collection on this machine.

## Measured results

[Offline rows](offline.jsonl) were collected on Windows 10.0.26300 x64,
Intel i7-13700KF, 24 logical processors, about 64 GiB of memory, Node
24.21.0, pnpm 11.13.1 and Git 2.39.2.windows.1. Each pair used the same
physical checkouts, input and depth 2. B uses the existing pilot summary
budget, C uses the default hint. The order alternated BC and CB across
fixtures and reversed on repeat. Each invocation starts a fresh CLI.
“Cold” means the first pair on that materialization. “Warm” repeats it.
The filesystem cache was uncontrolled. Neither phase reuses graph
computation. The same input may have a different salted Workspace id
after rematerialization, affecting V1 tie ordering at a narrow budget.

### Result bytes and timing

All sizes are full UTF-8 JSON results without the CLI newline. First and
repeat are elapsed milliseconds for C, including CLI startup. The expansion
column exercises up to five leads even where the caller might skip it.
The omitted column includes known targets beyond the traversal bounds.

| Change | Members | B bytes | C bytes | Expand bytes | C shown | Known omitted | First ms | Repeat ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Catalog | 4 | 11,790 | 2,583 | 5,337 | 4 | 0 | 2,599 | 3,784 |
| Fares | 4 | 11,578 | 2,785 | 3,719 | 5 | 0 | 1,756 | 862 |
| Dispatch | 4 | 6,498 | 1,552 | 1,926 | 2 | 0 | 746 | 867 |
| Local | 2 | 6,824 | 1,871 | 2,628 | 3 | 0 | 973 | 956 |
| Routes | 6 | 15,710 | 3,032 | 5,628 | 5 | 0 | 1,696 | 1,514 |
| Fan-out | 12 | 24,947 | 3,005 | 5,041 | 6 | 7 | 2,050 | 2,157 |
| Shipments | 5 | 7,271 | 1,618 | 1,993 | 2 | 0 | 909 | 982 |
| Inventory | 6 | 12,926 | 2,830 | 4,480 | 3 | 2 | 1,392 | 1,714 |

| Operation | Calls | Full bytes | Bytes exposed to study reader | Total ms | Median ms | Git starts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| V1 summary | 16 | 195,088 | 189,056 | 24,438 | 1,434 | 412 |
| Hint | 16 | 38,552 | 36,120 | 24,957 | 1,453 | 412 |
| V1 detail | 16 | 82,646 | 80,470 | 22,940 | 1,297 | 392 |
| Expand | 16 | 61,504 | 59,072 | 22,820 | 1,321 | 392 |
| Offline auto probes | 14 | 34,728 | 32,600 | 22,902 | 1,462.5 | 378 |

- **Measured** — hint payload median 2,684 bytes, mean 2,409.5,
  range 1,552–3,032. All 16 were partial with explicit gaps and unknown
  coverage. No overflow, timeout or failed row occurred in this run.
  Routes expansion omitted two paths and two evidence records per phase.
  Fan-out omitted seven candidates, seven evidence records and twelve
  paths. Inventory omitted two of each. A zero known count still leaves
  unknown coverage.
- **Measured** — cold C median 1,544 ms, mean 1,515 ms, range 746–2,599.
  Two of eight cold hints exceeded 2 s. Repeat median 1,248 ms, mean
  1,604 ms, range 862–3,784. No P95 estimate from eight changes.
  Median child time through CLI import was 150 ms, inside total elapsed
  time. Fixture preparation cost 14,276 ms once, including 101 ms of
  synthetic maps. There was no production map generation or index build.
- **Measured** — comparing exposed JSON with the context retained by
  the study server reduces bytes by 80.9%. Forcing both second calls
  gives 100,056 vs 277,734 total bytes and 47,777 vs 47,378 ms. These
  detail selections and budgets differ. This is a replay cost probe.
- **Measured** — each of 78 CLI calls performed one analysis. The
  calibrated Node observer counted 1,986 Git process starts and zero
  Claude or Codex process starts or HTTP requests through the monitored
  Node HTTP and Undici channels. Git is the positive control. The code
  path has no model router. These probes cover this process and workload.
- **Projected** — skipping a known-local query avoids its entire CLI
  call. The offline policy exercised that choice twice. Whether an Agent
  selects it, and its effect on source work, requires a live comparison.
- **Unmeasured** — total task tokens, actual billing, live latency,
  proposal quality and verified Agent recall for C and D.

Per-stratum totals include both requests per change. Each behavior
witness is counted once. Every hint in these six strata was partial.
Elapsed time moved in both directions. Payloads shrank in every group.

| Workload | Changes | B bytes | C bytes | B ms | C ms | Witnesses |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| HTTP | 2 | 55,000 | 11,230 | 9,036 | 9,593 | 10 |
| Shared packages | 1 | 23,156 | 5,570 | 2,845 | 2,618 | 4 |
| Events | 2 | 27,538 | 6,340 | 3,567 | 3,504 | 9 |
| Known local | 1 | 13,648 | 3,742 | 2,026 | 1,929 | 1 |
| Fan-out | 1 | 49,894 | 6,010 | 4,096 | 4,207 | 11 |
| Uncertain scope | 1 | 25,852 | 5,660 | 2,868 | 3,106 | 5 |

### Repeat on the final implementation

The [repeat rows](repeat.jsonl) use fresh checkouts after the
missing-location and duplicate-omission fixes. The table shows 16 pairs
per run. Both runs use the same eight changes. They provide a repeatability
check and do not increase the number of independent changes.

| Run | Summary bytes | Hint bytes | Reduction | Summary ms | Hint ms | Elapsed change | Cold hints over 2 s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Primary | 195,088 | 38,552 | 80.2% | 24,438 | 24,957 | +2.1% | 2/8 |
| Repeat | 196,012 | 38,552 | 80.3% | 24,082 | 23,205 | −3.6% | 1/8 |

The repeat had no failed rows, timeouts or overflows. Its 78 operations
again recorded 78 analyses, 1,986 Git starts, zero monitored model CLI
starts and zero HTTP requests. Every matched input and inventory hash,
compact payload size, expansion size, known omission count, scoped gap
set and anchor result was unchanged. Catalog and Inventory gap order
varied. The fan-out V1 summary grew from 24,947 to 25,409 bytes on the
rematerialized checkout. Scope and verification used 72.6% of analysis
time on repeat.

The repeat added an independent search control using the same diff,
source inventory and package traversal with no hint terms. Both search
conditions returned identical file sets on all eight changes. This
comparison measures deterministic retrieval only. An Agent could still
change its reading order, investigation depth or stopping point.

### Where time went

B and C matched on files, directory entries, bytes, nodes, edges and paths
in every pair. Each arm was charged 280 file reads, 482 directory entries,
15,922 scan bytes, 76 nodes, 92 examined edges and 120 retained paths.
These are engine counters. Git output, metadata, process startup and all
physical I/O are outside the scan-byte counter.

| C stage, summed across both phases | ms |
| --- | ---: |
| Scope resolution and initial checkout checks | 5,877 |
| Input resolution | 1,230 |
| Direct evidence and symbol comparison | 3,890 |
| Packages | 312 |
| HTTP | 469 |
| Stored relationships | 2 |
| Traversal | 17 |
| Snapshot and final verification | 9,160 |

Scope and verification account for 71.7% of measured analysis time.
Traversal accounts for 0.08%. The remaining wall time includes process
startup, output selection, serialization, application-cache I/O and process
exit. For an index proposal, demonstrate how it reduces actual repeated
work **after** rechecking authorization and freshness. Measure cold build,
validation, updates, storage and the number of queries needed to break
even. The current measurements provide little evidence for funding a
graph-only optimization.

### Retrieval, behavior and gaps

This table counts each change once. Anchors count only exact, current
consumer source paths in the compact result. Search uses bounded diff
terms, available evidence and package traversal over synthetic source.
A search match is a lead. The unaffected column shows how many negative
witnesses that search also returned.

| Change | Direct anchors | Indirect anchors | High misses at anchors | Positives after search | Unaffected surfaced | Main limitation |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Catalog | 1/1 | 0/1 | 1 | 2/2 | 2/2 | Route attribution, stale Reference and downstream receipt |
| Fares | 0/1 | 0/1 | 2 | 2/2 | 2/2 | External diff, manifest leads and missing export |
| Dispatch | 0/1 | 0/1 | 1 | 2/2 | 2/2 | Missing map and unmodeled events |
| Local | — | — | 0 | — | 1/1 | Explicitly supplied known-local scope |
| Routes | 1/1 | 0/1 | 1 | 2/2 | 4/4 | Same route on two services and a different method |
| Fan-out | 0/5 | 0/3 | 8 | 8/8 | 3/3 | External diff, two hops and truncation |
| Shipments | 0/1 | 0/2 | 3 | 3/3 | 2/2 | Event chain, missing map and unrelated topic |
| Inventory | 0/1 | 0/1 | 2 | 2/2 | 2/3 | Dirty source, two publishers, missing map and unavailable backup |

The anchor filter exposed 2/11 direct and 0/10 indirect positives, plus
three unaffected files. It missed 18 high-severity cases and one medium.
This excludes useful but weaker member, manifest and Feature leads.
Search surfaced 11/11 direct and 10/10 indirect positives with zero
high-severity retrieval misses. It searched and returned **all 39 visible
consumer files**, including all 18 visible negatives. The affected fraction
of this result was 21/39. The hidden backup was a negative witness by
construction. It remains explicitly unresolved to the reader.

All 40 consumer witnesses were checked before the change, after the
producer-only change and after a trusted reference repair. The evaluator
establishes the behavior in a complete synthetic tree before applying
the reader's visibility restrictions. It checks Catalog's 125 total,
1.25 display and USD currency, Fares' 18 subtotal and 19 charge, and
Dispatch's two distinct archive keys for orders 7 and 8. No model-authored
code was executed. There is no final classification by an Agent here, so
Agent TP/FP/FN, precision, recall and proposal quality remain unmeasured
for every new stratum. The broad search must improve its selectivity
before it can support a convincing cost claim.

## Evaluation protocol

The [four-arm smoke test](smoke.json) used the real restricted stdio
server, bundled CLI, Catalog and open discovery. It verified tool lists,
late invocation, reads, rejection before issuance and rejection of repeated
selections. The 164-byte system message was common to every arm.

| Arm | Initial treatment | Prompt bytes | Tool list bytes |
| --- | --- | ---: | ---: |
| A | Independent source search | 1,249 | 1,072 |
| B | V1 summary, optional detail | 12,706 | 1,452 |
| C | Compact hint, optional expansion | 3,718 | 1,467 |
| D | No automatic call, optional late hint and expansion | 1,343 | 2,248 |

These are serialized study inputs. In the production Live endpoint,
the two extra descriptors together measure 20,066 bytes, including
15,428 bytes of output schemas. Clients differ in what they send to a
model. Tool discovery stays unchanged by default.

**Historical reference only.** Rescoring the 12 recorded tasks gives
A 33,279 tokens and 39.486 s, B 101,489 tokens and 51.125 s. Both have
12 file-level true positives, no extras or misses and 10/12 complete
behavioral proposals. Preparation and B priming bring totals to 45.486 s
and 62.742 s. The three independent changes cannot establish future
recall. No historical row participates in a new matched comparison.

**Future matched study.** A and D receive no automatic evidence. B and C
each spend one of the same 12 calls up front. The historical runner
retains its original separate initial-call accounting. The new server owns
the synthetic source inventory, revisions, scope and handles. A caller can
read three named files, search for a bounded literal or list paths by
prefix in open discovery. D may ask once after starting. B, C and D may
select up to two distinct expansion batches. Invalid attempts consume
budget. Duplicate batches and unauthorized files are refused.

- The plan counterbalances four arms across eight changes, open and
  listed inventories, two phases and three repetitions for 384 slots.
  It starts no trials. Each paid invocation reserves one slot exclusively,
  runs one task and preserves failures. Fresh reader sessions use a
  $2 CLI ceiling and a 240-second reader timeout. The requested and
  resolved model must be `claude-sonnet-5-5` at low effort. Availability
  and subscription billing were not checked. CLI list-price estimates
  are separate from charges. No production data or persistent model
  sessions were used.
- In a warm B or C trial a separate initial query primes the filesystem
  and local artifact cache before task timing. A and D remain unprimed.
  Report this difference and use cold comparisons for like starting
  conditions. Each trial records setup and priming separately. Provider
  caches are uncontrolled. Treat any future persistent-session test as
  a distinct condition.
- Score ordinary input, cache creation, cache reads and output once per
  reported usage component. Expose actually returned bytes, repeated
  reads, search and expansion counts, timeouts and costs. A useful hint
  requires a subsequent read at a surfaced, affected source path. Useful
  targeting does not establish a correct diagnosis. Retrospective regret
  compares D with the least expensive fully reviewed, gap-free, correct
  observed arm. It is undefined when D does not qualify.
- Match the same change, snapshot, inventory, repetition, phase, machine
  and CLI. Report completed four-arm blocks separately from incomplete
  blocks. Show failures both as excluded from complete comparisons and
  as misses in a sensitivity table. Missing or incomplete usage stays
  missing. Withhold a pooled comparison if the environment changes
  across complete blocks or the source changes between repetitions.
  Per-reach precision and recall use micro-counts. A zero denominator
  yields null. Unresolved positives count as misses. Wrong reach,
  negative claims and gaps are separate.
- The primary cost metric is the paired ratio of total tokens within
  each stratum. Compare D/A, D/B, C/B and D/C. Also group the original
  three changes and Local as small, and the other four as complex.
  This grouping is only for the evaluation. For at least 30 independent
  changes in a cell, the scorer can resample whole changes with replacement
  for 2,000 draws, retaining repetitions together. Exploratory one-sided
  95% bounds use the upper tail for cost and lower tail for quality. Any
  undefined denominator withholds that bound. The present fixtures
  cannot reach this evidence threshold. Freeze independent truth,
  calibration, strata, model, CLI, thresholds and sample size before any
  held-out test.

## Acceptance review

These are Phase 1 checks for the supplied release proposal. The standing
V1 and compact tests use temporary Git repositories and private application
state. Relevant suites include [V1](../../src/lib/wiki/workspace-impact/index.test.ts),
[compact](../../src/lib/wiki/workspace-impact/progressive.test.ts),
[policy](../../src/lib/wiki/workspace-impact/strategy.test.ts),
[CLI and HTTP](../../scripts/cli-bundle.test.ts),
[packaged MCP](../../scripts/mcp-bundle.test.ts),
[Playwright](../../e2e/workspace-impact.spec.ts) and
[study tests](../../scripts/impact-study).

| Gates | Checks and boundaries |
| --- | --- |
| F01–F02, S26 | Compare V1 JSON with both checkout-token settings. Verify one canonical analysis, shared operations, V1 defaults, UI behavior and default MCP tool list. |
| F03–F04, S04–S11 | Distinguish duplicate names and Projects, same routes with different methods and services, weak imports, current and proposed files, rename/copy/delete, References, unverified transitions, stale, dirty and missing sources. |
| F05, F10–F11, S14–S20, S28 | Coalesce duplicate selections. Refuse changed inputs or authorization, unissued and cross-context aliases, malformed/evicted artifacts, HEAD changes during replay, dirty and staged edits, new and deleted files, member and map changes. Exercise two processes. |
| F06–F09, S12–S13, S23, S25 | Verify node, edge, path and byte bounds, Unicode, zero candidates, scoped unknowns, multiple paths and targets, warning overflow and source fallback. [Bound tests](../../src/lib/wiki/workspace-impact/bounds.test.ts) check repeated rejected paths and distinct routes to one target. |
| F12–F13, S16, S21–S24 | Bound work and cancellation. Check origin, explicit paths, junctions, authorization, cache-only writes, source and Wiki immutability, rejected text, repeated batches and cumulative study budget. Each product operation is stateless across caller retries. |
| F14, S01–S03 | Only explicitly low-risk, local, known scope qualifies for a skipped query. Test public risk, unknown inputs, stale evidence, advisory modes and override. |
| F15, S27 | Compare CLI JSON, HTTP replies and MCP structured results, CLI partial exit, rejection codes, usage bounds and expansion. |
| F16–F18 | Check 40 witnesses, original Git pins and eight inventory hashes, reader isolation, malformed selections, accounting and failures. No paid model in deterministic checks. |
| S29–S30 | Deferred with the separate index proposal. Phase 1 validates by replay. |

| Proposed gates | Result for this review |
| --- | --- |
| P01–P03 | Observed under 3 KiB in all 32 forced default hints across both runs. Schema ceiling 8 KiB. Zero model invocations observed with process and request diagnostics. |
| P04–P06 | D/A and D/B task-token targets unmeasured, including small and complex strata. |
| P07 | Zero high misses after deterministic source search. Eighteen at the exact-anchor step alone. Full Agent gate unverified. |
| P08–P09 | A two-point recall margin and behavioral non-inferiority cannot be established. All trusted behavior checks passed. |
| P10 | No index. No indexed latency estimate. |
| P11 | Inconclusive. Two of eight cold calls in the primary run and one of eight on repeat exceeded the aspirational two-second threshold. |

### Verification record

The baseline focused run passed 78 tests and skipped six, including five
requiring a current standalone distribution. A focused development run
with three workers hit the default 15-second expansion deadline on the
12-member fixture. It returned conflict. The correctness test uses the
existing 30-second maximum under contention. Offline measurements retain
the default. The first profiler used an inactive process channel. Its
readings are excluded. The archived run enforces a positive Git count
on every analysis and preserves failures in a per-run file.

A regression test supplied three paths with one duplicate. With zero
nodes available the initial compact counter reported three omissions.
Counting distinct rejected paths by target and complete evidence sequence
corrected this to two. Two paths sharing only their final edge still count
separately. The V1 omission fields retain their existing behavior.

Independent V1 replays matched on 16/18 rows after ignoring measurement
fields and ordering. Catalog's two one-item rows selected different
tied leads. The [same-checkout comparison](v1-comparison.json) removes
the change in physical identity. It builds the baseline source and the
working source side by side, compares SHA-256 over each serialized
result and crosses the readers and writers. All **18/18** pairs were
identical for both summary and detail, across three cases, three budgets
and both checkout-token settings.

### Final Windows checks

| Command | Result |
| --- | --- |
| `pnpm verify` with `CI=true` and `CODEWIKI_REQUIRE_STANDALONE=1` | Passed all 507 test files with 6,680 tests passed and 8 skipped. The separate committed-corpus filter passed all seven selected checks. Lint reported zero errors and two unused declarations in unchanged files. |
| `pnpm typecheck:compat` | Passed. One new test initially inferred literal default limits. The fixture now accepts partial `ImpactLimits`. |
| `pnpm build:dist` | Standalone app, CLI and MCP built. Next.js reported nine broad file-tracing warnings in unchanged modules. The final sequential build had no failed copies. |
| `pnpm test:e2e` | Chromium passed 168 tests and skipped 29 optional screenshot cases. All eight Workspace impact tests passed again on a clean server after the counting fix. |
| `pnpm bench:workspace-impact --progressive-smoke` | Four reader arms passed. No model. All 384 planned slots were unique. Each arm started 24 of the 96 blocks. |
| `git diff --check` | Passed. The SHA-256 hashes of the original report and both original JSONL files match the starting checkout. |

The existing lint warnings name `readSourceText` in
`src/lib/agents/repository-tools.ts` and `BenchTreatment` in
`src/lib/bench/fingerprint.ts`. An early build traced files from a
concurrent, temporary V1 comparison. Running the build after the comparison
removed the copy warnings. No Unix runtime was available for this review.
Cross-platform behavior remains unverified. The checks above cover the
working tree at review time. Before pushing, run `pnpm verify:push` on
the committed revision.

### Wiki review

The two changed HTTP handlers still implement the origin, body size
and error rules on [API request hardening](../../.codewiki/api-request-hardening.mdx).
I revalidated that Page locally through the Live endpoint. Its two new
body hashes match the working tree. The stamp records the baseline SHA
and explicitly marks the source as uncommitted.

Of the References flagged on the affected paths, 13 across nine other
Pages already differed from the clean baseline. None was broken. They
remain open for a separate Wiki correction.

| Affected Pages | Existing discrepancy |
| --- | --- |
| `link-graph-vs-navigation-forest`, `refresh-areas`, `review-queue` | Five stale glossary line ranges. Relocate them to the current terms. |
| `mcp-build-then-run-pair` | The packaged-server test file changed since capture. Recheck the documented bundle contract. |
| `mcp-live-endpoint-src-lib-mcp`, `mcp-read-tools`, `mcp-server-request-handling`, `mcp-write-tools`, `routing-map-mcp-read-surface` | Seven server and registry References. Historical counts omit existing tools. The baseline has 17 reads, 24 tools under direct authority and 21 under unattended authority. Enabling compact retrieval adds two reads to each surface. |

Those counts follow the [tool registry](../../src/lib/mcp/tool-names.ts)
and the packaged-server tests. Older summaries of the tool list conflict
with the implementation. They were not certified as current.

## Reproduce locally

Use the repository's pinned pnpm and install the locked dependencies in a
clean clone first. These commands use synthetic data and no model. Run the
comparison and build sequentially. Next.js may trace temporary files when
both run concurrently.

```sh
pnpm install --frozen-lockfile
pnpm test scripts/impact-study
pnpm bench:workspace-impact --score
pnpm bench:workspace-impact --offline
node bench/workspace-impact-progressive/compare-v1.mjs
pnpm bench:workspace-impact --progressive-smoke
pnpm bench:workspace-impact --progressive-offline
node bench/workspace-impact-progressive/measure.mjs
node bench/workspace-impact-progressive/measure.mjs bench/workspace-impact-progressive/repeat.jsonl
node bench/workspace-impact-progressive/measure.mjs bench/local/workspace-impact-progressive/offline.jsonl
pnpm bench:workspace-impact --progressive-plan 3
pnpm bench:workspace-impact --progressive-score
pnpm typecheck:compat
pnpm build:dist
pnpm verify
pnpm test:e2e
```

The comparison needs the pinned Git object and `tar`. New runs write
to `bench/local/workspace-impact-progressive/`. Each offline run also
appends rows to a unique file in `runs/`. The reporting script defaults
to the reviewed rows here and refuses incomplete or failed runs. Check
failed rows directly. No measured file here is an Agent transcript.

**Paid evaluation requires separate authorization.** The plan command
only prints a schedule. After authorization, one example for a single
reserved slot would be
`pnpm bench:workspace-impact --progressive-live catalog D cold open 1`.
Run one slot at a time. Both live entry points refuse CI and already
reserved slots. Store manual judgments in `trials/reviews.json` in the
ignored output directory, keyed by slot, for example
`{"catalog-D-cold-open-1":{"edits":true,"tests":false}}`. Mark true
only when all required fixes or behavioral tests in the trial meet the
rubric. Review and sanitize answers before sharing. The new scorer reads
only those local slots. No contemporaneous live trials were run here.

Rollback uses independent exploration, the original summary/detail
operations and an unset compact MCP flag. The initial review and Wiki
revalidation took place locally before the PR. This change includes the
synthetic measurements. It leaves production defaults unchanged and
excludes paid trials, ticket edits and a Phase 2 index.
