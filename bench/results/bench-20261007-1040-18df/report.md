# Benchmark run `bench-20261007-1040-18df`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `none` · transport `api`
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
qa-agent-capacity-pool | qa | 3 | 0 | 1 / 0.5 | 2 / 3 | unavailable | 9097 / 12526
qa-freshness-verdict-broken | qa | 3 | 0 | 1 / 0.3333 | 2 / 2 | unavailable | 10134 / 13066
qa-ambiguous-symbol-citation | qa | 3 | 0.6667 | 1 / 1 | 3 / 4 | unavailable | 16717 / 19308
qa-refresh-proposal-retry | qa | 3 | 0.3333 | 1 / 0.5 | 1 / 2 | unavailable | 6904 / 8629
qa-mcp-readonly-write-tools | qa | 3 | 1 | 1 / 1 | 1 / 2 | unavailable | 5071 / 6378
qa-planning-slice-area-floor | qa | 3 | 1 | 1 / 1 | 2 / 2 | unavailable | 7064 / 16622
qa-coverage-tier-overview-citations | qa | 3 | 0.6667 | 1 / 1 | 1 / 4 | unavailable | 5769 / 16082
qa-find-related-ranking-locus | qa | 3 | 1 | 1 / 1 | 2 / 2 | unavailable | 8996 / 12627
qa-forest-validation-locus | qa | 3 | 0.6667 | 1 / 1 | 1 / 1 | unavailable | 9823 / 11035
qa-should-categorize-threshold | qa | 3 | 1 | 1 / 1 | 1 / 3 | unavailable | 8044 / 20033
qa-cli-wait-for-ready | qa | 3 | 1 | 1 / 1 | 1 / 2 | unavailable | 6018 / 6287
qa-area-plan-file-set-source | qa | 3 | 0 | 1 / 0.5 | 1 / 4 | unavailable | 5019 / 18418
qa-deepseek-none-policy-tool-call | qa | 3 | 0.6667 | 1 / 1 | 2 / 2 | unavailable | 5290 / 5921
qa-assert-prepared-trust-boundary | qa | 3 | 0.3333 | 1 / 1 | 2 / 2 | unavailable | 6939 / 13694
qa-concurrent-create-dedup-locus | qa | 3 | 0.3333 | 1 / 1 | 2 / 2 | unavailable | 10799 / 13210

## Failures

- `output-unparseable` × 1 (qa-concurrent-create-dedup-locus)
