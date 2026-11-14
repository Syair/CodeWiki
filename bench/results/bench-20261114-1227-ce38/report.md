# Benchmark run `bench-20261114-1227-ce38`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `10693c494a5d1646`
- repository tools: `baseline`
- evidence pack: `none`
- diff Page selection: `drift check`
- Ask routing: `off`
- codewiki: `6590c8f4`

## Environment

- manifest: `0c094a9e6c8d4770`
- case set: `blessed` · scorer v1 · 5 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-api-dns-rebinding-guard-location | qa | 5 | 0.2 | 1 / 0.5 | 3 / 4 | unavailable | 7859 / 10042
qa-bin-crlf-pack-guard-location | qa | 5 | 0.6 | 1 / 1 | 4 / 4 | unavailable | 9060 / 9411
qa-frontmatter-sha-sci-notation-guard | qa | 5 | 0.6 | 1 / 1 | 3 / 4 | unavailable | 8547 / 10826
qa-security-headers-csp-dev-vs-prod | qa | 5 | 0.2 | 1 / 0.5 | 3 / 4 | unavailable | 10551 / 12516
qa-todo-fixme-comment-scan-location | qa | 5 | 0.2 | 1 / 1 | 3 / 3 | unavailable | 8601 / 10861
qa-theme-cross-tab-sync-location | qa | 5 | 0.2 | 1 / 0.5 | 3 / 4 | unavailable | 7195 / 8870
qa-drift-coverage-loading-placeholder-location | qa | 5 | 0.4 | 1 / 1 | 4 / 5 | unavailable | 8524 / 16248
qa-scout-merge-persist-tail-location | qa | 5 | 0 | 1 / 0.25 | 5 / 6 | unavailable | 21997 / 22798
qa-existing-pages-prompt-block-location | qa | 5 | 1 | 1 / 1 | 4 / 4 | unavailable | 9884 / 11396
qa-plan-route-queue-summary-location | qa | 5 | 0.2 | 1 / 0.5 | 3 / 4 | unavailable | 11102 / 12531
qa-note-callout-variant-styles-location | qa | 5 | 0.4 | 1 / 0.5 | 4 / 6 | unavailable | 10225 / 14451
qa-static-wiki-route-names-location | qa | 5 | 0.2 | 1 / 0.5 | 2 / 2 | unavailable | 6948 / 7504
qa-mint-page-id-location | qa | 5 | 0 | 1 / 0.3333 | 4 / 5 | unavailable | 11534 / 15729
qa-precommit-drift-reminder-location | qa | 5 | 0.4 | 1 / 0.5 | 4 / 5 | unavailable | 9501 / 18308
qa-outline-phase-transition-table-location | qa | 5 | 0.8 | 1 / 1 | 5 / 6 | unavailable | 13908 / 20092
qa-jsdom-scrollintoview-stub-location | qa | 5 | 1 | 1 / 1 | 3 / 3 | unavailable | 7414 / 8284
qa-mdx-component-map-location | qa | 5 | 0.6 | 1 / 1 | 4 / 5 | unavailable | 9856 / 13913
qa-jest-dom-matchers-setup-location | qa | 5 | 1 | 1 / 1 | 3 / 4 | unavailable | 5308 / 8083
qa-badge-variant-classes-location | qa | 5 | 0.2 | 1 / 1 | 3 / 4 | unavailable | 8394 / 9939
qa-mcp-vendor-grammar-wasm-location | qa | 5 | 0 | 1 / 0.5 | 3 / 3 | unavailable | 6711 / 9497
qa-retry-single-failed-batch-page-location | qa | 5 | 0 | 1 / 0.25 | 5 / 7 | unavailable | 16175 / 22236
qa-planning-pages-per-hour-location | qa | 5 | 0 | 1 / 0.3333 | 4 / 5 | unavailable | 12732 / 14672
qa-e2e-open-search-palette-location | qa | 5 | 1 | 1 / 1 | 2 / 2 | unavailable | 4495 / 4971
qa-registry-set-current-project-location | qa | 5 | 0.2 | 1 / 0.5 | 4 / 8 | unavailable | 9985 / 18512
qa-area-title-rule-check-location | qa | 5 | 0.8 | 1 / 1 | 4 / 5 | unavailable | 9283 / 12372
qa-codeembed-children-string-location | qa | 5 | 1 | 1 / 1 | 3 / 3 | unavailable | 6150 / 7143
qa-mermaid-fit-scale-location | qa | 5 | 0.8 | 1 / 1 | 3 / 4 | unavailable | 7431 / 8830
qa-plan-impact-estimate-location | qa | 5 | 0 | 1 / 0.3333 | 5 / 7 | unavailable | 14841 / 18544
qa-cached-wiki-pages-read-location | qa | 5 | 0.2 | 1 / 0.5 | 4 / 6 | unavailable | 14461 / 17511
qa-expand-generation-cap-r2a | qa | 5 | 0 | 1 / 0.5 | 4 / 5 | unavailable | 11569 / 17595
qa-coverage-scope-baseline-banner-r2a | qa | 5 | 1 | 1 / 1 | 3 / 4 | unavailable | 10028 / 11165
qa-tooltip-default-delay-r2a | qa | 5 | 0.6 | 1 / 1 | 2 / 3 | unavailable | 4729 / 7044
qa-header-search-new-page-buttons-r2a | qa | 5 | 0.8 | 1 / 1 | 3 / 4 | unavailable | 7548 / 8292
qa-mcp-target-env-resolution-r2a | qa | 5 | 0.6 | 1 / 1 | 4 / 4 | unavailable | 11023 / 13241
qa-batch-stdout-preview-line-r2b | qa | 5 | 0.6 | 1 / 1 | 3 / 5 | unavailable | 7167 / 9116
qa-base-ui-checkbox-wrapper-r2b | qa | 5 | 0.2 | 1 / 0.5 | 2 / 3 | unavailable | 5796 / 7454
qa-consolidate-refresh-query-param-r2b | qa | 5 | 0.6 | 1 / 1 | 4 / 4 | unavailable | 11165 / 11379
qa-crosslink-scan-all-pages-r2b | qa | 5 | 0 | 1 / 0.25 | 5 / 8 | unavailable | 13729 / 28067
qa-screenshot-annotation-harvest-r2b | qa | 5 | 0.6 | 1 / 1 | 4 / 8 | unavailable | 13816 / 22021
qa-review-group-dot-colors-r2b | qa | 5 | 0.4 | 1 / 0.5 | 3 / 5 | unavailable | 9134 / 15962
qa-prose-content-typography-r2b | qa | 5 | 1 | 1 / 1 | 4 / 5 | unavailable | 9829 / 35401
qa-direct-author-guide-builder-r2b | qa | 5 | 0.6 | 1 / 1 | 5 / 5 | unavailable | 12501 / 13744
qa-search-index-wire-pack-r2b | qa | 5 | 1 | 1 / 1 | 3 / 4 | unavailable | 12437 / 13763
