# Benchmark run `bench-20261007-0506-59a2`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `symbols`
- evidence pack: `none`
- codewiki: `fc88c2d`

## Environment

- manifest: `03b2c69038eca995`
- case set: `smoke` · scorer v1 · 10 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 10 | 0.5 | 1 / 1 | 2 / 5 | unavailable | 11394 / 25313

> Smoke run — one case per workflow. This measures variance, not coverage,
> and is not a baseline.
