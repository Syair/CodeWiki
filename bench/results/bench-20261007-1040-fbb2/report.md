# Benchmark run `bench-20261007-1040-fbb2`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `baseline`
- codewiki: `df34799`

## Environment

- manifest: `03b2c69038eca995`
- case set: `blessed` · scorer v1 · 5 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 5 | 0.4 | 1 / 1 | 2 / 2 | unavailable | 9809 / 14737
flow-agent-capacity-pool | flow | 5 | 0 | 0.8333 / 1 | 20 / 42 | 1 / 1 | 68145 / 136611
diff-coverage-map-parent | diff | 5 | 1 | 1 / 1 | 9 / 19 | unavailable | 83137 / 104959
