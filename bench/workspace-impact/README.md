# Workspace impact study

**11 December 2026 · COD-310 · 12 completed Agent tasks on Windows**

For these three small, fully listed changes, start with the producer diff and a short search for its consumers. Both approaches found every broken file. Supplying the Workspace impact summary first used **3.05× the total tokens** and **29.5% more elapsed time** across six matched pairs. Each pair took more tokens and more time with the summary. This pilot gives no reason to require a summary for every change.

Use the summary when the question involves evidence across projects. Verify the exact contract in source and widen the search when coverage is missing or only a manifest, route or stale Reference supports a candidate. An empty result cannot establish that a change is safe.

## What the Agent found

A explored the supplied source independently. B received a real CLI summary before its first turn, could request detail and had the same source tools. Each task asked which consumer files would break if the producer change shipped alone, what to fix and how to test it.

| Six tasks per arm | Independent (A) | Summary first (B) |
| --- | ---: | ---: |
| Direct true positives / false positives / misses | 6 / 0 / 0 | 6 / 0 / 0 |
| Indirect true positives / false positives / misses | 6 / 0 / 0 | 6 / 0 / 0 |
| Direct and indirect precision, recall | 100%, 100% | 100%, 100% |
| Negative files correctly excluded | 12 / 12 | 12 / 12 |
| Test proposals meeting the full behavioral check, manual review | 10 / 12 | 10 / 12 |
| Input including cache writes and reads | 29,944 | 98,177 |
| Output | 3,335 | 3,312 |
| Total tokens | 33,279 | 101,489 |
| Median tokens per task (range) | 4,714 (4,590–7,575) | 17,174 (12,000–25,815) |
| Agent turns reported by CLI | 23 | 22 |
| Tool calls, including initial summaries | 17 | 22 |
| Files requested through read, repeats included | 23 | 30 |
| Elapsed seconds | 39.486 | 51.125 |
| Median seconds per task (range) | 6.449 (6.119–7.564) | 8.438 (7.618–9.759) |
| CLI list-price estimate, USD | 0.070710 | 0.208421 |

All 12 proposals located the faulty direct read or import and described the downstream symptom. The HTTP proposals mapped `minor` to `total` and checked the receipt amount. The package proposals used `seatFee` and checked the subtotal and charge. All four event proposals used the nested order id and checked one archive key. None required **two distinct orders to produce distinct keys**, the collision check in [the validation rubric](../../scripts/impact-study/gold.ts). Each arm therefore missed two complete validation tasks despite missing no files. The proposals were reviewed as text. The executable checks compare unmodified consumers before and after the producer change. They do not execute an Agent's proposed patch.

There are only three distinct changes and one observation per arm, change and phase. The six pairs reuse the same source across phases. The paired token increase ranged from 4,446 to 18,743 and the paired time increase from 0.364 to 3.292 seconds. These ranges describe the observations. They cannot establish population recall, tail latency or the effect on large, open-ended repositories. All files fit in a few calls. A complete inventory, short source and repeated provider cache hits may favor different choices at other scales.

## Timing and accounting

| Case and phase | A tokens | B tokens | A ms | B ms | Summary ms in B | Extra B priming ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Catalog cold | 4,590 | 17,305 | 6,594 | 7,865 | 1,986 | 0 |
| Fares cold | 4,729 | 17,126 | 6,311 | 8,947 | 1,154 | 0 |
| Dispatch cold | 4,614 | 12,000 | 6,431 | 9,008 | 935 | 0 |
| Dispatch warm | 7,575 | 12,021 | 7,564 | 7,928 | 1,260 | 1,207 |
| Fares warm | 4,699 | 17,222 | 6,119 | 7,618 | 993 | 1,154 |
| Catalog warm | 7,072 | 25,815 | 6,467 | 9,759 | 1,413 | 1,562 |

Each task used a fresh four-repository Workspace and a fresh CLI session. Cold means no prior summary in that Workspace. Warm B primed the summary once before starting the timer. A repeated the same independent task with no CodeWiki calls in both phases. OS, filesystem and provider caches were left alone. This does not measure a persistent Agent session.

- Cold totals were 13,933 tokens and 19.336 s for A, 46,431 and 25.820 s for B. Warm totals were 19,346 and 20.150 s for A, 55,058 and 25.305 s for B.
- The timer covers the summary where applicable, the tool configuration write and the complete Agent process. Six summaries took 7.741 s in total including startup, scanning, analysis and serialization. B made 16 additional tool calls, all for source search or reads. No task requested detail. CodeWiki made zero model calls. Detail timings below come from a separate replay.
- Creating repositories, pins, member registrations, policy and evidence took 6.000 s for A and 7.694 s for B outside the timer. This includes 54 ms and 55 ms respectively to write synthetic policies and maps. No production index build or model-based map generation was measured. Adding preparation once per task and B's 3.923 s of priming gives **45.486 s for A and 62.742 s for B**. No future reuse is credited.
- The CLI reports ordinary input plus cache creation plus cache read. These were 28 + 8,798 + 21,118 for A and 26 + 42,419 + 55,732 for B. Each turn counts repeated context. The USD estimates use the CLI's reported list-price basis. Subscription billing may differ. All trials finished successfully with no tool errors.

## Where to broaden the search

The [cases](../../scripts/impact-study/cases.ts) contain only project manifests and source. Each group has four Git repositories. Each has one direct and one indirect impact, plus two unaffected consumers. The [pinned behavioral checks](../../scripts/impact-study/gold.ts) bundle the synthetic sources and observe every consumer before and after the change. The file-level scoring follows the bounded evaluation approach of the [diff refresh study](../../scripts/bench-impact.ts) with an independent cross-project truth set. A Page refresh decision never labels a consumer.

| Producer change and input | What the pilot summary exposed | Independent checks needed |
| --- | --- | --- |
| Catalog changes the quote response from `cents` to `minor`. Two commits, changed checkout and a stale producer Reference. | The HTTP observation found checkout and monitor. No receipt file appeared. | Check which field each reader uses. Monitor and receipt currency stay correct. Follow checkout's total into receipt amount. Both the direct and indirect failures are high severity. |
| Fares renames the `fee` export. An external diff is supplied against the base checkout. | Package manifests identify checkout, billing and promo. The producer Reference is fresh against the base. The proposed source is unavailable in that checkout. | Read imports and follow the re-exported behavior into billing. Both broken builds are high severity. Promo's discount and local fee remain valid. |
| Dispatch moves `orderId` under `order.id` for one topic. File seed at the base checkout, mailer has no Feature map. | The producer and its fresh Reference are visible. No cross-member event edge connects it to mailer or archive. | Search both the topic and field, then trace the mailer result into the archive key. The subject failure is medium severity and the key collision is high. Another topic and a topic-only counter remain valid. |

Reading only suggested source would have missed the receipt and the event chain. Manifest hits alone cannot tell which imports break. Both arms could search and read beyond these candidates, and B exercised that option in every trial. No gold labels, checks, expected outcomes or hand-selected edges entered the tools, prompts or maps. The maps were written uniformly from base modules before the producer edit. The inventory and Git diff were identical within each pair.

## Result, traversal and detail limits

The [offline replay](offline.jsonl) ran a fresh Workspace per case and budget. It repeated each summary and detail on that Workspace. Detail replays the returned context in a separate CLI process, choosing consumer items first. Other limits retain the engine defaults.

| Budget | Depth | Summary items | Detail items / bytes | Returned items by case | Omitted summary items | Omitted detail evidence / paths |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Narrow | 1 | 1 | 1 / 1,024 | 1, 1, 1 | 3, 3, 1 | 1/1, 1/1, 1/1 |
| Pilot, used by B | 2 | 10 | 5 / 8,192 | 4, 5, 2 | 0, 0, 0 | 1/1, 0/0, 0/0 |
| Engine defaults | 3 | 30 | 30 / 24,576 | 4, 5, 2 | 0, 0, 0 | 0/0, 0/0, 0/0 |

Cases are catalog, fares, dispatch in order. Both phases had the same counts. With the pilot limits, cold and warm summary calls took 1.252–1.897 s across the cases and detail calls took 1.330–1.960 s. The JSON summary envelopes were 6,499–11,791 bytes. Model input omitted the replay context and opaque top-level ids. Exit 3 preserves partial evidence. In particular, unavailable source and missing maps remain even at default limits.

Keep the [engine defaults](../../src/lib/wiki/workspace-impact/schema.ts) for evidence review. They preserved the HTTP detail omitted by the pilot and all returned candidates in this set. Expand specific ids on demand. For short inventories the pilot summary limit gave the same number of items, but did not make this workflow cheaper than independent reading. Check coverage, freshness, `omittedItems`, `omittedEvidence` and `omittedPaths` before narrowing source reads. Raising a byte budget cannot add unsupported relationships.

## Reproduce

Use a checkout with the repository's pinned pnpm, Node 22 or newer and Git. From the root, run the following offline steps. These commands use local synthetic repositories and the [recorded trial rows](trials.jsonl).

```sh
pnpm install --frozen-lockfile
pnpm test scripts/impact-study
pnpm bench:workspace-impact --score
pnpm bench:workspace-impact --offline
```

The replay writes `bench/local/workspace-impact/offline.jsonl`. Timing varies with the host. Compare members, evidence, candidates, suggested reads and coverage as sets. New Workspace instances can order equal-priority entries differently, including which one survives the narrow limit. Tests check the Git pins, behavior, live engine contract, tool boundary and scoring without a model. `--score` recomputes file-level metrics and accounting. Read the recorded edit and test text alongside `gold.ts` for the manual assessment.

**Optional paid reproduction.** The recorded run used Claude Code 2.1.302 with the existing local login, `sonnet` resolved to `claude-sonnet-5-5`, effort `low`, a USD 2 per-task CLI cap and 240 s process timeout. Recheck the resolved model in the output because an alias can change. The [runner](../../scripts/impact-study/live.ts) uses only the [study tools](../../scripts/impact-study/tools.ts), at most 12 tool calls per task and up to three files per read. Both arms have the same tool-call budget. B's initial summary is automatic and included in the totals. The optional detail tool accepts only ids from that summary.

A fresh output directory is required for a new set. Run one task at a time only with an appropriate model budget. Each command reserves its own `bench/local/workspace-impact/<case>-<phase>-<arm>.json` before invocation. Failures keep the reservation. The recorded order follows.

```sh
pnpm bench:workspace-impact --live catalog A cold
pnpm bench:workspace-impact --live catalog B cold
pnpm bench:workspace-impact --live fares B cold
pnpm bench:workspace-impact --live fares A cold
pnpm bench:workspace-impact --live dispatch A cold
pnpm bench:workspace-impact --live dispatch B cold
pnpm bench:workspace-impact --live dispatch B warm
pnpm bench:workspace-impact --live dispatch A warm
pnpm bench:workspace-impact --live fares A warm
pnpm bench:workspace-impact --live fares B warm
pnpm bench:workspace-impact --live catalog B warm
pnpm bench:workspace-impact --live catalog A warm
```

Run `pnpm bench:workspace-impact --score bench/local/workspace-impact` to score those twelve files. A path to a JSONL file also works. Never commit credentials or an unreviewed CLI transcript.
