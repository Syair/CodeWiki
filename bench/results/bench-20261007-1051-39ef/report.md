# Benchmark run `bench-20261007-1051-39ef`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `baseline`
- evidence pack: `none`
- diff Page selection: `drift check`
- Ask routing: `off`
- codewiki: `d878c21`

## Environment

- manifest: `6bae0ab1b5644084`
- case set: `blessed` · scorer v1 · 5 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 5 | 0.2 | 1 / 0.5 | 3 / 5 | unavailable | 11942 / 25474
qa-freshness-verdict-broken | qa | 5 | 1 | 1 / 1 | 2 / 3 | unavailable | 12050 / 19184
qa-ambiguous-symbol-citation | qa | 5 | 0.6 | 1 / 1 | 3 / 5 | unavailable | 13927 / 26950
qa-refresh-proposal-retry | qa | 5 | 0.8 | 1 / 1 | 3 / 3 | unavailable | 11459 / 12345
qa-mcp-readonly-write-tools | qa | 5 | 0.6 | 1 / 1 | 3 / 4 | unavailable | 9069 / 10697
qa-planning-slice-area-floor | qa | 5 | 1 | 1 / 1 | 3 / 3 | unavailable | 12201 / 14308
qa-coverage-tier-overview-citations | qa | 5 | 1 | 1 / 1 | 3 / 5 | unavailable | 11862 / 19459
qa-find-related-ranking-locus | qa | 5 | 0.4 | 1 / 1 | 2 / 2 | unavailable | 5949 / 7408
qa-forest-validation-locus | qa | 5 | 0.4 | 1 / 1 | 3 / 6 | unavailable | 13710 / 24831
qa-should-categorize-threshold | qa | 5 | 0.6 | 1 / 1 | 4 / 4 | unavailable | 10172 / 10499
qa-cli-wait-for-ready | qa | 5 | 0.8 | 1 / 1 | 3 / 5 | unavailable | 10744 / 15710
qa-area-plan-file-set-source | qa | 5 | 0.8 | 1 / 1 | 4 / 4 | unavailable | 12519 / 17040
qa-deepseek-none-policy-tool-call | qa | 5 | 0.8 | 1 / 1 | 3 / 4 | unavailable | 9008 / 11262
qa-assert-prepared-trust-boundary | qa | 5 | 1 | 1 / 1 | 3 / 4 | unavailable | 9579 / 16133
qa-concurrent-create-dedup-locus | qa | 5 | 0.6 | 1 / 1 | 3 / 4 | unavailable | 11265 / 13215
