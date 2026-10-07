# Benchmark run `bench-20261007-1040-285e`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `baseline`
- evidence pack: `v2` · 8000 tokens · wiki-hybrid · truncate · qa
- diff Page selection: `drift check`
- codewiki: `88c2ff2`

## Environment

- manifest: `6bae0ab1b5644084`
- case set: `blessed` · scorer v1 · 3 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 3 | 0.6667 | 1 / 1 | 4 / 5 | unavailable | 24506 / 33431
qa-freshness-verdict-broken | qa | 3 | 0.6667 | 1 / 1 | 2 / 2 | unavailable | 6421 / 6483
qa-ambiguous-symbol-citation | qa | 3 | 0.3333 | 1 / 1 | 4 / 4 | unavailable | 25218 / 27972
qa-refresh-proposal-retry | qa | 3 | 1 | 1 / 1 | 2 / 2 | unavailable | 10656 / 15907
qa-mcp-readonly-write-tools | qa | 3 | 0.6667 | 1 / 1 | 2 / 3 | unavailable | 11788 / 19405
qa-planning-slice-area-floor | qa | 3 | 1 | 1 / 1 | 2 / 2 | unavailable | 11266 / 22010
qa-coverage-tier-overview-citations | qa | 3 | 1 | 1 / 1 | 2 / 2 | unavailable | 13739 / 15114
qa-find-related-ranking-locus | qa | 3 | 0.6667 | 1 / 1 | 2 / 2 | unavailable | 11118 / 11241
qa-forest-validation-locus | qa | 3 | 1 | 1 / 1 | 2 / 3 | unavailable | 15245 / 18948
qa-should-categorize-threshold | qa | 3 | 1 | 1 / 1 | 2 / 2 | unavailable | 8365 / 11240
qa-cli-wait-for-ready | qa | 3 | 0 | 1 / 1 | 2 / 2 | unavailable | 7381 / 8977
qa-area-plan-file-set-source | qa | 3 | 1 | 1 / 1 | 2 / 2 | unavailable | 9459 / 9781
qa-deepseek-none-policy-tool-call | qa | 3 | 1 | 1 / 1 | 2 / 2 | unavailable | 10630 / 11206
qa-assert-prepared-trust-boundary | qa | 3 | 1 | 1 / 1 | 2 / 3 | unavailable | 6851 / 11490
qa-concurrent-create-dedup-locus | qa | 3 | 1 | 1 / 1 | 3 / 3 | unavailable | 13018 / 13592
