# Benchmark run `bench-20261007-1039-5416`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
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
qa-agent-capacity-pool | qa | 3 | 0.3333 | 1 / 0.5 | 2 / 3 | unavailable | 11066 / 12868
qa-freshness-verdict-broken | qa | 3 | 1 | 1 / 1 | 2 / 2 | unavailable | 7052 / 7155
qa-ambiguous-symbol-citation | qa | 3 | 0.6667 | 1 / 1 | 7 / 7 | unavailable | 24406 / 27444
qa-refresh-proposal-retry | qa | 3 | 0.6667 | 1 / 1 | 4 / 6 | unavailable | 14775 / 25822
qa-mcp-readonly-write-tools | qa | 3 | 0.6667 | 1 / 1 | 3 / 3 | unavailable | 10964 / 14620
qa-planning-slice-area-floor | qa | 3 | 0.6667 | 1 / 1 | 3 / 3 | unavailable | 9134 / 9671
qa-coverage-tier-overview-citations | qa | 3 | 1 | 1 / 1 | 3 / 3 | unavailable | 12707 / 16429
qa-find-related-ranking-locus | qa | 3 | 0 | 1 / 0.5 | 2 / 3 | unavailable | 16306 / 21401
qa-forest-validation-locus | qa | 3 | 0 | 1 / 1 | 7 / 7 | unavailable | 23790 / 26767
qa-should-categorize-threshold | qa | 3 | 0.6667 | 1 / 1 | 3 / 3 | unavailable | 10119 / 15682
qa-cli-wait-for-ready | qa | 3 | 1 | 1 / 1 | 3 / 3 | unavailable | 13670 / 13690
qa-area-plan-file-set-source | qa | 3 | 1 | 1 / 1 | 3 / 4 | unavailable | 12050 / 14228
qa-deepseek-none-policy-tool-call | qa | 3 | 1 | 1 / 1 | 3 / 4 | unavailable | 8432 / 10409
qa-assert-prepared-trust-boundary | qa | 3 | 0.6667 | 1 / 1 | 3 / 4 | unavailable | 8225 / 13252
qa-concurrent-create-dedup-locus | qa | 3 | 0.3333 | 1 / 0.5 | 3 / 3 | unavailable | 13091 / 14490

## Failures

- `output-unparseable` × 1 (qa-forest-validation-locus)
