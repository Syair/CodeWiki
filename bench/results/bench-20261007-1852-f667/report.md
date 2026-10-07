# Benchmark run `bench-20261007-1852-f667`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `baseline`
- evidence pack: `v3` · 8000 tokens · wiki-hybrid · truncate · qa
- diff Page selection: `drift check`
- Ask routing: `v2` · deepseek-v4-flash/none for locate, else deepseek-v4-flash/high
- codewiki: `cadc984`

## Environment

- manifest: `f0fa7ced32157763`
- case set: `blessed` · scorer v1 · 5 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 5 | 0 | 1 / 0.5 | 4 / 5 | unavailable | 27482 / 28981
qa-freshness-verdict-broken | qa | 5 | 0.8 | 1 / 1 | 2 / 2 | unavailable | 7947 / 13270
qa-ambiguous-symbol-citation | qa | 5 | 0.2 | 1 / 1 | 4 / 5 | unavailable | 28392 / 34077
qa-refresh-proposal-retry | qa | 5 | 0.4 | 1 / 0.5 | 2 / 2 | unavailable | 12597 / 25889
qa-mcp-readonly-write-tools | qa | 5 | 0.6 | 1 / 1 | 2 / 3 | unavailable | 8164 / 11130
qa-planning-slice-area-floor | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 15545 / 17126
qa-coverage-tier-overview-citations | qa | 5 | 0.8 | 1 / 1 | 2 / 2 | unavailable | 12559 / 17333
qa-find-related-ranking-locus | qa | 5 | 0.4 | 1 / 1 | 4 / 5 | unavailable | 13336 / 26109
qa-forest-validation-locus | qa | 5 | 0.8 | 1 / 1 | 3 / 3 | unavailable | 12176 / 15910
qa-should-categorize-threshold | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 7754 / 15876
qa-cli-wait-for-ready | qa | 5 | 0.8 | 1 / 1 | 2 / 2 | unavailable | 15451 / 15905
qa-area-plan-file-set-source | qa | 5 | 1 | 1 / 1 | 2 / 3 | unavailable | 9532 / 10479
qa-deepseek-none-policy-tool-call | qa | 5 | 0.8 | 1 / 1 | 2 / 3 | unavailable | 6369 / 14699
qa-assert-prepared-trust-boundary | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 9021 / 15329
qa-concurrent-create-dedup-locus | qa | 5 | 0.6 | 1 / 1 | 2 / 3 | unavailable | 10557 / 12872
qa-agent-telemetry-bucket-and-stale-run | qa | 5 | 0.4 | 1 / 1 | 4 / 5 | unavailable | 19409 / 24082
qa-api-dns-rebinding-guard-location | qa | 5 | 0.6 | 1 / 1 | 2 / 2 | unavailable | 7009 / 8318
qa-bin-crlf-pack-guard-location | qa | 5 | 0.6 | 1 / 1 | 4 / 4 | unavailable | 15234 / 20137
qa-cli-agent-spawn-prompt-stdin | qa | 5 | 0.4 | 1 / 0.5 | 3 / 3 | unavailable | 13552 / 15398
qa-command-palette-match-ranking | qa | 5 | 0.6 | 1 / 1 | 2 / 2 | unavailable | 10332 / 14674
qa-dialog-tab-wrap-location | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 6686 / 15459
qa-frontmatter-sha-sci-notation-guard | qa | 5 | 1 | 1 / 1 | 1 / 1 | unavailable | 4995 / 13848
qa-graph-state-query-serializer | qa | 5 | 0 | 1 / 0.5 | 2 / 2 | unavailable | 10668 / 12624
qa-import-graph-cache-location-fail-closed | qa | 5 | 0.6 | 1 / 1 | 4 / 4 | unavailable | 21298 / 31681
qa-security-headers-csp-dev-vs-prod | qa | 5 | 0 | 1 / 0.5 | 6 / 6 | unavailable | 25236 / 26650
qa-atomicreplace-fsync-ordering | qa | 5 | 0.8 | 1 / 1 | 2 / 2 | unavailable | 14815 / 17120
qa-collectagentoutput-overflow-handling | qa | 5 | 0.4 | 1 / 0.5 | 2 / 2 | unavailable | 8035 / 10994
qa-contenthash-normalization | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 9294 / 16041
qa-derive-page-purpose-fallback | qa | 5 | 0.6 | 1 / 1 | 2 / 4 | unavailable | 16835 / 21735
qa-headingslug-empty-duplicate | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 7698 / 17017
qa-page-completeness-trailing-colon | qa | 5 | 1 | 1 / 1 | 4 / 4 | unavailable | 20448 / 31458
qa-project-page-lag-unknown-and-span | qa | 5 | 0.8 | 1 / 1 | 3 / 4 | unavailable | 12913 / 15601
qa-repository-path-resolver-ambiguity-fallback | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 10378 / 14452
qa-runcategorization-preconditions | qa | 5 | 0.8 | 1 / 1 | 3 / 4 | unavailable | 20106 / 27564
qa-validate-scout-evidence-rejections | qa | 5 | 1 | 1 / 1 | 2 / 4 | unavailable | 8087 / 13554
qa-app-view-render-crash-recovery | qa | 5 | 0 | 1 / 0.5 | 2 / 3 | unavailable | 14328 / 19580
qa-batch-publication-partial-failure | qa | 5 | 0.6 | 1 / 1 | 2 / 4 | unavailable | 11384 / 16700
qa-consolidation-merge-survivor-choice | qa | 5 | 0.4 | 1 / 0.5 | 2 / 4 | unavailable | 14909 / 27321
qa-graph-health-group-repoint-failure | qa | 5 | 0.4 | 1 / 1 | 2 / 4 | unavailable | 17918 / 26715
qa-import-cycle-budget-exhaustion | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 9391 / 14154
qa-mermaid-parse-failure-isolation | qa | 5 | 0.8 | 1 / 1 | 2 / 3 | unavailable | 12199 / 13565
qa-server-json-owner-token-cleanup | qa | 5 | 0.6 | 1 / 1 | 2 / 2 | unavailable | 7426 / 9081
qa-source-window-env-and-symlink-escape | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 10709 / 13760
qa-stale-agent-model-preference-fallback | qa | 5 | 0.6 | 1 / 1 | 2 / 2 | unavailable | 10311 / 12128
qa-writepage-no-hardlink-fallback | qa | 5 | 0.8 | 1 / 1 | 2 / 3 | unavailable | 16291 / 19027

## Failures

- `output-unparseable` × 4 (qa-security-headers-csp-dev-vs-prod)
- `output-unparseable` × 1 (qa-graph-health-group-repoint-failure)
