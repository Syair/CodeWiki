# Benchmark run `bench-20261007-1051-eef7`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `baseline`
- evidence pack: `none`
- diff Page selection: `drift check`
- Ask routing: `v1` · deepseek-v4-flash/none for locate, else deepseek-v4-flash/high
- codewiki: `d878c21`

## Environment

- manifest: `6bae0ab1b5644084`
- case set: `blessed` · scorer v1 · 5 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 5 | 0.4 | 1 / 0.5 | 3 / 5 | unavailable | 12092 / 17843
qa-freshness-verdict-broken | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 8594 / 19744
qa-ambiguous-symbol-citation | qa | 5 | 0.6 | 1 / 1 | 4 / 7 | unavailable | 18406 / 33230
qa-refresh-proposal-retry | qa | 5 | 0.6 | 1 / 1 | 3 / 3 | unavailable | 12627 / 13259
qa-mcp-readonly-write-tools | qa | 5 | 0.8 | 1 / 1 | 3 / 3 | unavailable | 8933 / 13130
qa-planning-slice-area-floor | qa | 5 | 1 | 1 / 1 | 3 / 4 | unavailable | 10181 / 12946
qa-coverage-tier-overview-citations | qa | 5 | 0.8 | 1 / 1 | 3 / 4 | unavailable | 12156 / 14751
qa-find-related-ranking-locus | qa | 5 | 0.6 | 1 / 1 | 1 / 4 | unavailable | 6037 / 12543
qa-forest-validation-locus | qa | 5 | 1 | 1 / 1 | 1 / 3 | unavailable | 5761 / 11524
qa-should-categorize-threshold | qa | 5 | 0.4 | 1 / 1 | 3 / 4 | unavailable | 8295 / 10657
qa-cli-wait-for-ready | qa | 5 | 1 | 1 / 1 | 3 / 3 | unavailable | 8526 / 13309
qa-area-plan-file-set-source | qa | 5 | 0.8 | 1 / 1 | 1 / 6 | unavailable | 7425 / 20102
qa-deepseek-none-policy-tool-call | qa | 5 | 0.8 | 1 / 1 | 3 / 7 | unavailable | 9525 / 19364
qa-assert-prepared-trust-boundary | qa | 5 | 1 | 1 / 1 | 3 / 3 | unavailable | 9300 / 12943
qa-concurrent-create-dedup-locus | qa | 5 | 1 | 1 / 1 | 2 / 5 | unavailable | 9834 / 18147
