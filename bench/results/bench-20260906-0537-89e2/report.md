# Benchmark run `bench-20260906-0537-89e2`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `8b36d1e6ab3a2163`
- codewiki: `0d5ad65`

## Environment

- manifest: `03b2c69038eca995`
- case set: `blessed` · scorer v1 · 5 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 5 | 0.4 | 1 / 1 | 5 / 7 | 30078 / 33446
flow-agent-capacity-pool | flow | 5 | 0.2 | 0.8333 / 1 | 25 / 25 | 203694 / 308210
