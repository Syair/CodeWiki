# Benchmark run `bench-20261007-0450-6be3`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `symbols`
- codewiki: `b3b2397`

## Environment

- manifest: `03b2c69038eca995`
- case set: `blessed` · scorer v1 · 5 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 5 | 0.2 | 1 / 0.5 | 2 / 3 | unavailable | 10023 / 16369
flow-agent-capacity-pool | flow | 5 | 0 | 0.8333 / 0.8333 | 22 / 25 | 1 / 1 | 65384 / 80700
diff-coverage-map-parent | diff | 5 | 1 | 1 / 1 | 10 / 20 | unavailable | 81163 / 122253
