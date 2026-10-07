# Benchmark run `bench-20261007-0522-587e`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `baseline`
- evidence pack: `v2` · 8000 tokens · wiki-lexical · truncate · qa
- codewiki: `314ab81`

## Environment

- manifest: `03b2c69038eca995`
- case set: `smoke` · scorer v1 · 10 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 10 | 0.5 | 1 / 1 | 4 / 5 | unavailable | 20872 / 28967

> Smoke run — one case per workflow. This measures variance, not coverage,
> and is not a baseline.
