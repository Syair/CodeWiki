# Benchmark run `bench-20261007-0450-cda0`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `baseline`
- codewiki: `b3b2397`

## Environment

- manifest: `03b2c69038eca995`
- case set: `blessed` · scorer v1 · 5 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 5 | 0.4 | 1 / 0.5 | 2 / 5 | unavailable | 12128 / 18371
flow-agent-capacity-pool | flow | 5 | 0 | 0.8333 / 0.6667 | 19 / 25 | 1 / 1 | 77089 / 84289
diff-coverage-map-parent | diff | 5 | 1 | 1 / 1 | 8 / 12 | unavailable | 72243 / 86615
