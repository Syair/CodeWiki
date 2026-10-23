# Benchmark run `bench-20260907-2301-b5ab`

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
qa-agent-capacity-pool | qa | 1 | 1 | 1 / 1 | 2 / 2 | 25836 / 25836
flow-agent-capacity-pool | flow | 1 | 0 | 0 / 0 | 50 / 50 | 274205 / 274205
diff-identify-coverage-map-parent | diff | 1 | 1 | 1 / 1 | unavailable | 425 / 425
diff-refresh-proposal-status | diff | 1 | 0 | — | unavailable | 320 / 320

## Failures

- `validation-failed` × 1 (flow-agent-capacity-pool)
- `error` × 1 (diff-refresh-proposal-status)
