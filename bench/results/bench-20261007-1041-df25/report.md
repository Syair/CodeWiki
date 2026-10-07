# Benchmark run `bench-20261007-1041-df25`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `symbols`
- codewiki: `df34799`

## Environment

- manifest: `03b2c69038eca995`
- case set: `blessed` · scorer v1 · 5 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 5 | 0 | 1 / 0.5 | 2 / 3 | unavailable | 10860 / 17344
flow-agent-capacity-pool | flow | 5 | 0 | 0.8333 / 0.6 | 16 / 28 | 1 / 1 | 63536 / 112487
diff-coverage-map-parent | diff | 5 | 1 | 1 / 1 | 8 / 15 | unavailable | 63780 / 105834
