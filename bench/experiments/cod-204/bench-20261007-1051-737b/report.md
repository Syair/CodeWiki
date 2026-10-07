# Benchmark run `bench-20261007-1051-737b`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `baseline`
- evidence pack: `none`
- codewiki: `1d06e70`

## Environment

- manifest: `03b2c69038eca995`
- case set: `smoke` · scorer v1 · 10 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 10 | 0.2 | 1 / 0.5 | 2 / 6 | unavailable | 13239 / 24947

> Smoke run — one case per workflow. This measures variance, not coverage,
> and is not a baseline.
