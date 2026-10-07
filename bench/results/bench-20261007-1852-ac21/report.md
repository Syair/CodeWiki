# Benchmark run `bench-20261007-1852-ac21`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `baseline`
- evidence pack: `none`
- diff Page selection: `drift check`
- Ask routing: `off`
- codewiki: `cadc984`

## Environment

- manifest: `f0fa7ced32157763`
- case set: `blessed` · scorer v1 · 5 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-agent-capacity-pool | qa | 5 | 0.4 | 1 / 0.5 | 2 / 6 | unavailable | 14486 / 21189
qa-freshness-verdict-broken | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 8562 / 13372
qa-ambiguous-symbol-citation | qa | 5 | 0.6 | 1 / 1 | 3 / 7 | unavailable | 14756 / 25535
qa-refresh-proposal-retry | qa | 5 | 0.4 | 1 / 0.5 | 3 / 3 | unavailable | 11323 / 11804
qa-mcp-readonly-write-tools | qa | 5 | 0.6 | 1 / 1 | 3 / 3 | unavailable | 7945 / 11952
qa-planning-slice-area-floor | qa | 5 | 1 | 1 / 1 | 3 / 5 | unavailable | 10284 / 12223
qa-coverage-tier-overview-citations | qa | 5 | 1 | 1 / 1 | 3 / 4 | unavailable | 10569 / 24334
qa-find-related-ranking-locus | qa | 5 | 0.4 | 1 / 1 | 2 / 3 | unavailable | 11987 / 13920
qa-forest-validation-locus | qa | 5 | 0.4 | 1 / 1 | 3 / 4 | unavailable | 16117 / 17184
qa-should-categorize-threshold | qa | 5 | 0.4 | 1 / 1 | 3 / 7 | unavailable | 8652 / 18192
qa-cli-wait-for-ready | qa | 5 | 1 | 1 / 1 | 3 / 4 | unavailable | 7879 / 10504
qa-area-plan-file-set-source | qa | 5 | 0.8 | 1 / 1 | 3 / 6 | unavailable | 10241 / 21593
qa-deepseek-none-policy-tool-call | qa | 5 | 1 | 1 / 1 | 3 / 3 | unavailable | 9753 / 17053
qa-assert-prepared-trust-boundary | qa | 5 | 0.8 | 1 / 1 | 3 / 3 | unavailable | 9542 / 17026
qa-concurrent-create-dedup-locus | qa | 5 | 0.8 | 1 / 1 | 3 / 7 | unavailable | 13388 / 25096
qa-agent-telemetry-bucket-and-stale-run | qa | 5 | 0.2 | 1 / 1 | 3 / 3 | unavailable | 19036 / 24772
qa-api-dns-rebinding-guard-location | qa | 5 | 0.6 | 1 / 1 | 3 / 3 | unavailable | 9023 / 11656
qa-bin-crlf-pack-guard-location | qa | 5 | 0.6 | 1 / 1 | 3 / 4 | unavailable | 7372 / 15490
qa-cli-agent-spawn-prompt-stdin | qa | 5 | 0.2 | 1 / 0.5 | 4 / 5 | unavailable | 13781 / 14223
qa-command-palette-match-ranking | qa | 5 | 0.6 | 1 / 1 | 2 / 3 | unavailable | 9660 / 14249
qa-dialog-tab-wrap-location | qa | 5 | 0.8 | 1 / 1 | 2 / 4 | unavailable | 8030 / 11810
qa-frontmatter-sha-sci-notation-guard | qa | 5 | 0.8 | 1 / 1 | 3 / 3 | unavailable | 9534 / 13792
qa-graph-state-query-serializer | qa | 5 | 0.2 | 1 / 0.3333 | 2 / 3 | unavailable | 7504 / 11694
qa-import-graph-cache-location-fail-closed | qa | 5 | 0.6 | 1 / 1 | 3 / 3 | unavailable | 9499 / 14967
qa-security-headers-csp-dev-vs-prod | qa | 5 | 0.2 | 1 / 0.5 | 4 / 6 | unavailable | 14217 / 21306
qa-atomicreplace-fsync-ordering | qa | 5 | 0.6 | 1 / 1 | 2 / 2 | unavailable | 8258 / 11103
qa-collectagentoutput-overflow-handling | qa | 5 | 0.2 | 1 / 0.5 | 3 / 3 | unavailable | 10662 / 12503
qa-contenthash-normalization | qa | 5 | 0.8 | 1 / 1 | 3 / 4 | unavailable | 9299 / 11614
qa-derive-page-purpose-fallback | qa | 5 | 0.6 | 1 / 1 | 2 / 3 | unavailable | 9919 / 11758
qa-headingslug-empty-duplicate | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 8387 / 14857
qa-page-completeness-trailing-colon | qa | 5 | 0.4 | 1 / 0.5 | 3 / 5 | unavailable | 12474 / 25281
qa-project-page-lag-unknown-and-span | qa | 5 | 0.8 | 1 / 1 | 3 / 3 | unavailable | 10980 / 13441
qa-repository-path-resolver-ambiguity-fallback | qa | 5 | 0.6 | 1 / 1 | 3 / 4 | unavailable | 12594 / 14662
qa-runcategorization-preconditions | qa | 5 | 0.6 | 1 / 1 | 3 / 5 | unavailable | 17205 / 18188
qa-validate-scout-evidence-rejections | qa | 5 | 0.6 | 1 / 1 | 6 / 7 | unavailable | 13870 / 25852
qa-app-view-render-crash-recovery | qa | 5 | 0.4 | 1 / 0.5 | 3 / 5 | unavailable | 14551 / 20442
qa-batch-publication-partial-failure | qa | 5 | 0.8 | 1 / 1 | 2 / 3 | unavailable | 12961 / 18425
qa-consolidation-merge-survivor-choice | qa | 5 | 0.2 | 1 / 0.5 | 3 / 3 | unavailable | 11494 / 14375
qa-graph-health-group-repoint-failure | qa | 5 | 0.8 | 1 / 1 | 3 / 8 | unavailable | 13993 / 33014
qa-import-cycle-budget-exhaustion | qa | 5 | 1 | 1 / 1 | 2 / 3 | unavailable | 10574 / 18659
qa-mermaid-parse-failure-isolation | qa | 5 | 1 | 1 / 1 | 3 / 3 | unavailable | 11019 / 15411
qa-server-json-owner-token-cleanup | qa | 5 | 0.8 | 1 / 1 | 3 / 3 | unavailable | 11269 / 15234
qa-source-window-env-and-symlink-escape | qa | 5 | 0.4 | 1 / 0.5 | 3 / 4 | unavailable | 13718 / 14660
qa-stale-agent-model-preference-fallback | qa | 5 | 1 | 1 / 1 | 3 / 4 | unavailable | 12915 / 14391
qa-writepage-no-hardlink-fallback | qa | 5 | 0.6 | 1 / 1 | 4 / 7 | unavailable | 17566 / 29113

## Failures

- `output-unparseable` × 1 (qa-security-headers-csp-dev-vs-prod)
- `output-unparseable` × 1 (qa-runcategorization-preconditions)
