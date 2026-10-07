# Benchmark run `bench-20261007-1852-ba90`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `baseline`
- evidence pack: `v3` · 8000 tokens · wiki-hybrid · truncate · qa
- diff Page selection: `drift check`
- Ask routing: `off`
- codewiki: `cadc984`

## Environment

- manifest: `f0fa7ced32157763`
- case set: `blessed` · scorer v1 · 5 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 5 | 0.4 | 1 / 1 | 3 / 5 | unavailable | 13757 / 29760
qa-freshness-verdict-broken | qa | 5 | 0.8 | 1 / 1 | 2 / 2 | unavailable | 10022 / 13434
qa-ambiguous-symbol-citation | qa | 5 | 0.4 | 1 / 1 | 5 / 5 | unavailable | 26460 / 32690
qa-refresh-proposal-retry | qa | 5 | 0.4 | 1 / 1 | 2 / 2 | unavailable | 11618 / 13938
qa-mcp-readonly-write-tools | qa | 5 | 0.8 | 1 / 1 | 2 / 2 | unavailable | 8994 / 13206
qa-planning-slice-area-floor | qa | 5 | 1 | 1 / 1 | 2 / 4 | unavailable | 11677 / 20442
qa-coverage-tier-overview-citations | qa | 5 | 0.8 | 1 / 1 | 3 / 4 | unavailable | 18928 / 27551
qa-find-related-ranking-locus | qa | 5 | 0.4 | 1 / 1 | 2 / 2 | unavailable | 11319 / 20504
qa-forest-validation-locus | qa | 5 | 0.8 | 1 / 1 | 3 / 5 | unavailable | 12637 / 29359
qa-should-categorize-threshold | qa | 5 | 0.8 | 1 / 1 | 2 / 2 | unavailable | 7995 / 15858
qa-cli-wait-for-ready | qa | 5 | 0.2 | 1 / 1 | 2 / 2 | unavailable | 8899 / 16208
qa-area-plan-file-set-source | qa | 5 | 0.8 | 1 / 1 | 2 / 3 | unavailable | 12588 / 21123
qa-deepseek-none-policy-tool-call | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 7321 / 11612
qa-assert-prepared-trust-boundary | qa | 5 | 0.8 | 1 / 1 | 2 / 2 | unavailable | 9478 / 14108
qa-concurrent-create-dedup-locus | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 11102 / 31809
qa-agent-telemetry-bucket-and-stale-run | qa | 5 | 0.4 | 1 / 1 | 2 / 4 | unavailable | 19565 / 28799
qa-api-dns-rebinding-guard-location | qa | 5 | 0.8 | 1 / 1 | 2 / 4 | unavailable | 12541 / 20852
qa-bin-crlf-pack-guard-location | qa | 5 | 0.6 | 1 / 1 | 4 / 5 | unavailable | 15367 / 22402
qa-cli-agent-spawn-prompt-stdin | qa | 5 | 0.2 | 1 / 0.5 | 2 / 3 | unavailable | 13413 / 19849
qa-command-palette-match-ranking | qa | 5 | 0.8 | 1 / 1 | 2 / 2 | unavailable | 11049 / 15826
qa-dialog-tab-wrap-location | qa | 5 | 0.8 | 1 / 1 | 2 / 2 | unavailable | 7498 / 12493
qa-frontmatter-sha-sci-notation-guard | qa | 5 | 0.6 | 1 / 1 | 2 / 2 | unavailable | 7995 / 11577
qa-graph-state-query-serializer | qa | 5 | 0 | 1 / 0.5 | 2 / 2 | unavailable | 7424 / 12012
qa-import-graph-cache-location-fail-closed | qa | 5 | 0.4 | 1 / 1 | 2 / 2 | unavailable | 12386 / 16018
qa-security-headers-csp-dev-vs-prod | qa | 5 | 0.2 | 1 / 0.5 | 3 / 4 | unavailable | 15787 / 18354
qa-atomicreplace-fsync-ordering | qa | 5 | 0.6 | 1 / 1 | 2 / 2 | unavailable | 14313 / 21030
qa-collectagentoutput-overflow-handling | qa | 5 | 0 | 1 / 0.5 | 2 / 2 | unavailable | 7938 / 12824
qa-contenthash-normalization | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 10723 / 12010
qa-derive-page-purpose-fallback | qa | 5 | 0.8 | 1 / 1 | 2 / 3 | unavailable | 13444 / 18464
qa-headingslug-empty-duplicate | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 7675 / 15211
qa-page-completeness-trailing-colon | qa | 5 | 0.2 | 1 / 0.3333 | 4 / 4 | unavailable | 20537 / 25305
qa-project-page-lag-unknown-and-span | qa | 5 | 0.8 | 1 / 1 | 2 / 2 | unavailable | 10702 / 17976
qa-repository-path-resolver-ambiguity-fallback | qa | 5 | 0.8 | 1 / 1 | 2 / 2 | unavailable | 11980 / 16286
qa-runcategorization-preconditions | qa | 5 | 0 | 1 / 0.5 | 2 / 4 | unavailable | 16677 / 25130
qa-validate-scout-evidence-rejections | qa | 5 | 0.8 | 1 / 1 | 2 / 4 | unavailable | 11982 / 12520
qa-app-view-render-crash-recovery | qa | 5 | 0.2 | 1 / 0.5 | 2 / 3 | unavailable | 11558 / 18854
qa-batch-publication-partial-failure | qa | 5 | 0.4 | 1 / 0.5 | 2 / 2 | unavailable | 11262 / 15876
qa-consolidation-merge-survivor-choice | qa | 5 | 0.6 | 1 / 1 | 2 / 2 | unavailable | 14013 / 15360
qa-graph-health-group-repoint-failure | qa | 5 | 1 | 1 / 1 | 2 / 4 | unavailable | 13647 / 23514
qa-import-cycle-budget-exhaustion | qa | 5 | 0.8 | 1 / 1 | 2 / 2 | unavailable | 9479 / 16654
qa-mermaid-parse-failure-isolation | qa | 5 | 0.8 | 1 / 1 | 2 / 2 | unavailable | 12086 / 16824
qa-server-json-owner-token-cleanup | qa | 5 | 0.6 | 1 / 1 | 2 / 2 | unavailable | 8972 / 10865
qa-source-window-env-and-symlink-escape | qa | 5 | 0.6 | 1 / 1 | 2 / 2 | unavailable | 11598 / 12400
qa-stale-agent-model-preference-fallback | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 8987 / 11367
qa-writepage-no-hardlink-fallback | qa | 5 | 0.6 | 1 / 1 | 2 / 4 | unavailable | 11637 / 27988

## Failures

- `output-unparseable` × 1 (qa-ambiguous-symbol-citation)
- `output-unparseable` × 2 (qa-page-completeness-trailing-colon)
