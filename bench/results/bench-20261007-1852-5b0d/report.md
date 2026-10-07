# Benchmark run `bench-20261007-1852-5b0d`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `baseline`
- evidence pack: `none`
- diff Page selection: `drift check`
- Ask routing: `v2` · deepseek-v4-flash/none for locate, else deepseek-v4-flash/high
- codewiki: `cadc984`

## Environment

- manifest: `f0fa7ced32157763`
- case set: `blessed` · scorer v1 · 5 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 5 | 0.2 | 1 / 0.5 | 3 / 3 | unavailable | 9448 / 11461
qa-freshness-verdict-broken | qa | 5 | 0.8 | 1 / 1 | 2 / 3 | unavailable | 7522 / 10824
qa-ambiguous-symbol-citation | qa | 5 | 0.6 | 1 / 1 | 6 / 8 | unavailable | 20994 / 31442
qa-refresh-proposal-retry | qa | 5 | 0.4 | 1 / 1 | 3 / 5 | unavailable | 11761 / 21697
qa-mcp-readonly-write-tools | qa | 5 | 0.6 | 1 / 1 | 3 / 3 | unavailable | 9530 / 11907
qa-planning-slice-area-floor | qa | 5 | 1 | 1 / 1 | 3 / 5 | unavailable | 10677 / 13516
qa-coverage-tier-overview-citations | qa | 5 | 1 | 1 / 1 | 3 / 4 | unavailable | 11331 / 14167
qa-find-related-ranking-locus | qa | 5 | 0.6 | 1 / 1 | 4 / 5 | unavailable | 11794 / 19573
qa-forest-validation-locus | qa | 5 | 1 | 1 / 1 | 1 / 4 | unavailable | 7577 / 20618
qa-should-categorize-threshold | qa | 5 | 0.8 | 1 / 1 | 3 / 4 | unavailable | 10604 / 14307
qa-cli-wait-for-ready | qa | 5 | 1 | 1 / 1 | 3 / 3 | unavailable | 8371 / 13352
qa-area-plan-file-set-source | qa | 5 | 0.6 | 1 / 1 | 2 / 3 | unavailable | 6714 / 10656
qa-deepseek-none-policy-tool-call | qa | 5 | 1 | 1 / 1 | 3 / 4 | unavailable | 7504 / 9453
qa-assert-prepared-trust-boundary | qa | 5 | 1 | 1 / 1 | 3 / 3 | unavailable | 8411 / 15892
qa-concurrent-create-dedup-locus | qa | 5 | 1 | 1 / 1 | 2 / 5 | unavailable | 14980 / 21074
qa-agent-telemetry-bucket-and-stale-run | qa | 5 | 0.6 | 1 / 1 | 3 / 6 | unavailable | 20744 / 29373
qa-api-dns-rebinding-guard-location | qa | 5 | 0 | 1 / 0.5 | 2 / 6 | unavailable | 14043 / 15776
qa-bin-crlf-pack-guard-location | qa | 5 | 1 | 1 / 1 | 4 / 7 | unavailable | 14450 / 19701
qa-cli-agent-spawn-prompt-stdin | qa | 5 | 0 | 1 / 0.5 | 4 / 6 | unavailable | 13823 / 16941
qa-command-palette-match-ranking | qa | 5 | 0.4 | 1 / 1 | 3 / 3 | unavailable | 9504 / 16768
qa-dialog-tab-wrap-location | qa | 5 | 0.8 | 1 / 1 | 2 / 2 | unavailable | 8614 / 11258
qa-frontmatter-sha-sci-notation-guard | qa | 5 | 1 | 1 / 1 | 1 / 1 | unavailable | 6956 / 15154
qa-graph-state-query-serializer | qa | 5 | 0.2 | 1 / 0.5 | 2 / 2 | unavailable | 7041 / 11436
qa-import-graph-cache-location-fail-closed | qa | 5 | 0.4 | 1 / 0.5 | 3 / 3 | unavailable | 15589 / 22650
qa-security-headers-csp-dev-vs-prod | qa | 5 | 0.2 | 1 / 0.5 | 7 / 9 | unavailable | 29267 / 33240
qa-atomicreplace-fsync-ordering | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 11805 / 14476
qa-collectagentoutput-overflow-handling | qa | 5 | 0.2 | 1 / 0.5 | 2 / 3 | unavailable | 7909 / 10674
qa-contenthash-normalization | qa | 5 | 0.8 | 1 / 1 | 3 / 4 | unavailable | 9692 / 14119
qa-derive-page-purpose-fallback | qa | 5 | 0.8 | 1 / 1 | 2 / 3 | unavailable | 7897 / 14098
qa-headingslug-empty-duplicate | qa | 5 | 1 | 1 / 1 | 2 / 3 | unavailable | 7117 / 18995
qa-page-completeness-trailing-colon | qa | 5 | 0.8 | 1 / 1 | 2 / 4 | unavailable | 15961 / 24227
qa-project-page-lag-unknown-and-span | qa | 5 | 0.8 | 1 / 1 | 2 / 3 | unavailable | 8272 / 10972
qa-repository-path-resolver-ambiguity-fallback | qa | 5 | 0.4 | 1 / 0.5 | 3 / 3 | unavailable | 10823 / 17786
qa-runcategorization-preconditions | qa | 5 | 0.2 | 1 / 1 | 5 / 6 | unavailable | 21375 / 24255
qa-validate-scout-evidence-rejections | qa | 5 | 1 | 1 / 1 | 3 / 3 | unavailable | 6974 / 9913
qa-app-view-render-crash-recovery | qa | 5 | 0.2 | 1 / 0.5 | 3 / 6 | unavailable | 11347 / 26406
qa-batch-publication-partial-failure | qa | 5 | 0.2 | 1 / 0.5 | 3 / 3 | unavailable | 18198 / 20423
qa-consolidation-merge-survivor-choice | qa | 5 | 0.6 | 1 / 1 | 3 / 3 | unavailable | 11525 / 13108
qa-graph-health-group-repoint-failure | qa | 5 | 0.4 | 1 / 1 | 3 / 6 | unavailable | 11695 / 25467
qa-import-cycle-budget-exhaustion | qa | 5 | 0.8 | 1 / 1 | 3 / 3 | unavailable | 13669 / 14139
qa-mermaid-parse-failure-isolation | qa | 5 | 0.4 | 1 / 0.5 | 3 / 6 | unavailable | 9684 / 18415
qa-server-json-owner-token-cleanup | qa | 5 | 1 | 1 / 1 | 3 / 3 | unavailable | 11006 / 14267
qa-source-window-env-and-symlink-escape | qa | 5 | 0.4 | 1 / 1 | unavailable | unavailable | 13964 / 22729
qa-stale-agent-model-preference-fallback | qa | 5 | 0.4 | 1 / 1 | 3 / 4 | unavailable | 12402 / 14475
qa-writepage-no-hardlink-fallback | qa | 5 | 0.8 | 1 / 1 | 3 / 6 | unavailable | 16751 / 27826

## Failures

- `output-unparseable` × 1 (qa-page-completeness-trailing-colon)
- `output-unparseable` × 1 (qa-runcategorization-preconditions)
- `error` × 1 (qa-source-window-env-and-symlink-escape)
