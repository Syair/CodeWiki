# ADR-0056: Reuse approved source locations and measure generation phases

Status: Accepted

## Decision

New Pages generated from Planning receive current source excerpts from the approved candidate references, with target files as fallback. This reuses discovery work, not old Scout prose or cached model conclusions. The chosen writing Agent remains responsible for researching missing context and writing the Page. Jev is not involved.

The existing source-file reader enforces repository containment, source-file eligibility and read bounds. Evidence is organized per file, not per Reference: a requested or small file (≤ 8,000 characters) is supplied once and whole; otherwise symbol References become their complete declaration spans (tree-sitter, including the leading comment; the fixed source-viewer window only where no grammar parses the file), and overlapping or adjacent ranges merge into one block. A file too large for its 10,000-character share becomes a top-level declaration outline, never an arbitrary head. Each Page receives at most 12 files and 24,000 characters. Every line carries its line number so citations need no re-read, and the prompt tells the Agent a complete file need not be read again. Missing files, unresolved symbols, partial files and outlines are listed as explicit context limitations. Existing tool access, validation, citation checks, repair and publication gates remain active. Regeneration and format repair do not receive Planning evidence.

Generation compares the supplied blocks (content plus the file's line count, since supplied line numbers go stale when lines are inserted above) against current source after validation and again immediately before publication. A changed/deleted window refuses publication instead of stamping the new source onto prose written against old evidence. This is a best-effort check of supplied windows, not a lock on the repository or a guarantee covering files the Agent reads independently. Grouped generation carries the original evidence snapshot into individual validation and repair.

Reuse defaults on. Set `CODEWIKI_GENERATION_EVIDENCE=0` in the server environment and restart to disable it. Internal direct callers may set `reuseSourceEvidence: false`. There is no new UI control in this change. Grouped generation remains separately opt-in through `CODEWIKI_GROUPED_GENERATION=1`.

## Timing

Best-effort JSON reports are stored under the WikiTarget's `.cache/generation-runs/` (normally `.codewiki/.cache/generation-runs/`). The most recent 100 reports are retained; each is bounded to 64 observed spans. Reports contain run ID, optional parent batch/group ID, model/effort, status, elapsed milliseconds, evidence counts and observed stages. Source, prompts and credentials are not recorded. Telemetry failures cannot fail generation.

Observed stages: anchor resolution, source evidence preparation, model invocation (attempt numbered), capacity queue, Agent execution, reference canonicalization, validation, evidence freshness checks, publication preparation and publication. Batch reports additionally record batch commit/reconciliation and Category reconciliation. Page/group timing events appear in existing live output. Invocation records in Planning throughput history retain queue and execution milliseconds when reported.

`model` includes `queue` and `agent-execution`; batch commit includes individual publications. These nested spans must not be summed. A deferred Page has status `prepared` until its publish callback runs; if batch commit is refused before callbacks execute, it stays prepared and the batch report records failure. A successful group report means output was returned, not that individual Pages passed validation. Deferred Page elapsed time includes waiting for batch publication. There is no synthesized token/reasoning/tool-time breakdown for opaque CLI calls. Process crashes can lose unfinished reports.

## Validation and follow-up

Fake-driven regression tests cover source bounds, unavailable evidence, disabled reuse, source changes during generation and deferred publication, cancellation, observer/storage failures, and existing generation/repair/batch behavior. No paid generation is needed for these checks.

A 2026-09-21 paired trial of the first, per-Reference layout (6 historical candidates, GPT-5.6 Sol/Medium, one run per mode, off before on) found no speedup: across the 5 complete pairs, summed Page latency rose 20.4% and model time 26.3%. Overlapping fixed 36-line symbol windows were almost all marked truncated while the prompt asked the Agent to inspect truncated windows, and Agents re-read supplied files. The per-file layout above replaced it; offline, on the same candidates, it supplies 8–30% fewer characters in 5 of 6 cases (one case +9%, from line numbers on three now-complete files) with no fragmented windows. That is not a latency result.

Reduced discovery work is an optimization hypothesis. Compare the same approved Pages, writing model/effort and concurrency with reuse on/off; measure end-to-end latency, queue/execution, repairs and citation quality before claiming a speedup. Larger context can offset fewer tool calls.
