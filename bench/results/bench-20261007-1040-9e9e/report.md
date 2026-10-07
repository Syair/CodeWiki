# Benchmark run `bench-20261007-1040-9e9e`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `none` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `baseline`
- evidence pack: `none`
- diff Page selection: `drift check`
- codewiki: `88c2ff2`

## Environment

- manifest: `6bae0ab1b5644084`
- case set: `blessed` · scorer v1 · 3 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 3 | 0.3333 | 1 / 1 | 4 / 5 | unavailable | 15121 / 16208
qa-freshness-verdict-broken | qa | 3 | 0.3333 | 1 / 0.5 | 2 / 3 | unavailable | 6466 / 8188
qa-ambiguous-symbol-citation | qa | 3 | 0.3333 | 1 / 1 | 6 / 6 | unavailable | 18220 / 18252
qa-refresh-proposal-retry | qa | 3 | 0.6667 | 1 / 1 | 7 / 7 | unavailable | 20279 / 23717
qa-mcp-readonly-write-tools | qa | 3 | 1 | 1 / 1 | 3 / 3 | unavailable | 8792 / 12991
qa-planning-slice-area-floor | qa | 3 | 1 | 1 / 1 | 4 / 6 | unavailable | 10520 / 22762
qa-coverage-tier-overview-citations | qa | 3 | 0.6667 | 1 / 1 | 4 / 7 | unavailable | 18571 / 20730
qa-find-related-ranking-locus | qa | 3 | 0.3333 | 1 / 1 | 2 / 3 | unavailable | 6642 / 10209
qa-forest-validation-locus | qa | 3 | 1 | 1 / 1 | 4 / 6 | unavailable | 15379 / 18548
qa-should-categorize-threshold | qa | 3 | 1 | 1 / 1 | 4 / 4 | unavailable | 9274 / 12727
qa-cli-wait-for-ready | qa | 3 | 0.3333 | 1 / 1 | 3 / 3 | unavailable | 9715 / 12362
qa-area-plan-file-set-source | qa | 3 | 0 | 1 / 0.5 | 4 / 4 | unavailable | 11088 / 14486
qa-deepseek-none-policy-tool-call | qa | 3 | 0.3333 | 1 / 1 | 3 / 3 | unavailable | 7072 / 9902
qa-assert-prepared-trust-boundary | qa | 3 | 1 | 1 / 1 | 4 / 7 | unavailable | 8963 / 16760
qa-concurrent-create-dedup-locus | qa | 3 | 0.3333 | 1 / 0.5 | 7 / 8 | unavailable | 22574 / 24018
