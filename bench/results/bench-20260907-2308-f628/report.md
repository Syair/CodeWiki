# Benchmark run `bench-20260907-2308-f628`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `6fe3bec9d81354ad`
- codewiki: `bc93cb6`

## Environment

- manifest: `4a79a46ca5f57e4d`
- case set: `blessed` · scorer v1 · 1 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 1 | 1 | 1 / 1 | 6 / 6 | 25921 / 25921
flow-agent-capacity-pool | flow | 1 | 0 | 1 / 0.75 | 25 / 25 | 167717 / 167717
diff-identify-coverage-map-parent | diff | 1 | 1 | 1 / 1 | unavailable | 433 / 433
diff-refresh-proposal-status | diff | 1 | 0 | 1 / 0 | unavailable | 331 / 331
