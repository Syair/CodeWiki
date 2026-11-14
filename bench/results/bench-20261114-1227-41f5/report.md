# Benchmark run `bench-20261114-1227-41f5`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `10693c494a5d1646`
- repository tools: `baseline`
- evidence pack: `none`
- diff Page selection: `drift check`
- Ask routing: `v2` · deepseek-v4-flash/none for locate, else deepseek-v4-flash/high
- codewiki: `6590c8f4`

## Environment

- manifest: `0c094a9e6c8d4770`
- case set: `blessed` · scorer v1 · 5 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
qa-api-dns-rebinding-guard-location | qa | 5 | 0 | 1 / 0.5 | 1 / 1 | unavailable | 4999 / 5100
qa-bin-crlf-pack-guard-location | qa | 5 | 0.4 | 1 / 1 | 1 / 5 | unavailable | 4383 / 13105
qa-frontmatter-sha-sci-notation-guard | qa | 5 | 0.6 | 1 / 1 | 1 / 2 | unavailable | 5483 / 5875
qa-security-headers-csp-dev-vs-prod | qa | 5 | 0 | 1 / 0.5 | 1 / 4 | unavailable | 5614 / 14260
qa-todo-fixme-comment-scan-location | qa | 5 | 1 | 1 / 1 | 1 / 1 | unavailable | 3464 / 3840
qa-theme-cross-tab-sync-location | qa | 5 | 0 | 1 / 0.3333 | 1 / 2 | unavailable | 4211 / 5697
qa-drift-coverage-loading-placeholder-location | qa | 5 | 0.2 | 1 / 0.5 | 1 / 1 | unavailable | 4202 / 4517
qa-scout-merge-persist-tail-location | qa | 5 | 0 | 1 / 0.3333 | 1 / 2 | unavailable | 4748 / 6160
qa-existing-pages-prompt-block-location | qa | 5 | 0.6 | 1 / 1 | 1 / 1 | unavailable | 4617 / 4729
qa-plan-route-queue-summary-location | qa | 5 | 0 | 1 / 0.5 | 1 / 4 | unavailable | 4707 / 22529
qa-note-callout-variant-styles-location | qa | 5 | 0.2 | 1 / 0.5 | 1 / 4 | unavailable | 4198 / 11383
qa-static-wiki-route-names-location | qa | 5 | 1 | 1 / 1 | 1 / 2 | unavailable | 4120 / 5567
qa-mint-page-id-location | qa | 5 | 0.8 | 1 / 1 | 1 / 1 | unavailable | 2763 / 3320
qa-precommit-drift-reminder-location | qa | 5 | 0.4 | 1 / 0.5 | 2 / 5 | unavailable | 5639 / 13598
qa-outline-phase-transition-table-location | qa | 5 | 0.4 | 1 / 0.5 | 1 / 2 | unavailable | 3609 / 5353
qa-jsdom-scrollintoview-stub-location | qa | 5 | 1 | 1 / 1 | 2 / 7 | unavailable | 5500 / 15995
qa-mdx-component-map-location | qa | 5 | 0.6 | 1 / 1 | 1 / 6 | unavailable | 3911 / 14183
qa-jest-dom-matchers-setup-location | qa | 5 | 1 | 1 / 1 | 1 / 4 | unavailable | 3682 / 9161
qa-badge-variant-classes-location | qa | 5 | 0.6 | 1 / 1 | 1 / 1 | unavailable | 3993 / 4810
qa-mcp-vendor-grammar-wasm-location | qa | 5 | 0.4 | 1 / 0.5 | 3 / 5 | unavailable | 6336 / 11460
qa-retry-single-failed-batch-page-location | qa | 5 | 0 | 1 / 0.3333 | 1 / 6 | unavailable | 4527 / 28552
qa-planning-pages-per-hour-location | qa | 5 | 0 | 1 / 0.3333 | 1 / 3 | unavailable | 4321 / 7130
qa-e2e-open-search-palette-location | qa | 5 | 0 | 1 / 0.5 | 1 / 1 | unavailable | 2870 / 3211
qa-registry-set-current-project-location | qa | 5 | 0.2 | 1 / 0.5 | 1 / 5 | unavailable | 3733 / 14595
qa-area-title-rule-check-location | qa | 5 | 0 | 1 / 0.5 | 1 / 2 | unavailable | 4001 / 6042
qa-codeembed-children-string-location | qa | 5 | 0.6 | 1 / 1 | 2 / 3 | unavailable | 4613 / 10030
qa-mermaid-fit-scale-location | qa | 5 | 0.8 | 1 / 1 | 1 / 1 | unavailable | 2933 / 4077
qa-plan-impact-estimate-location | qa | 5 | 0 | 1 / 0.3333 | 7 / 8 | unavailable | 19043 / 21903
qa-cached-wiki-pages-read-location | qa | 5 | 0 | 1 / 0.3333 | 3 / 7 | unavailable | 8867 / 23752
qa-expand-generation-cap-r2a | qa | 5 | 0.2 | 1 / 0.5 | 1 / 5 | unavailable | 3747 / 15194
qa-coverage-scope-baseline-banner-r2a | qa | 5 | 0.6 | 1 / 1 | 1 / 5 | unavailable | 3561 / 11875
qa-tooltip-default-delay-r2a | qa | 5 | 0 | 1 / 0.5 | 2 / 4 | unavailable | 4543 / 8565
qa-header-search-new-page-buttons-r2a | qa | 5 | 0 | 1 / 0.3333 | 1 / 1 | unavailable | 3507 / 3974
qa-mcp-target-env-resolution-r2a | qa | 5 | 0 | 1 / 0.5 | 1 / 1 | unavailable | 5067 / 6236
qa-batch-stdout-preview-line-r2b | qa | 5 | 0.8 | 1 / 1 | 1 / 5 | unavailable | 3056 / 14073
qa-base-ui-checkbox-wrapper-r2b | qa | 5 | 1 | 1 / 1 | 1 / 1 | unavailable | 3192 / 3771
qa-consolidate-refresh-query-param-r2b | qa | 5 | 0.6 | 1 / 1 | 1 / 2 | unavailable | 3802 / 6741
qa-crosslink-scan-all-pages-r2b | qa | 5 | 0 | 1 / 0.2 | 5 / 11 | unavailable | 15818 / 33862
qa-screenshot-annotation-harvest-r2b | qa | 5 | 0.2 | 1 / 0.3333 | 1 / 7 | unavailable | 3898 / 17014
qa-review-group-dot-colors-r2b | qa | 5 | 0 | 1 / 0.5 | 1 / 1 | unavailable | 4081 / 4503
qa-prose-content-typography-r2b | qa | 5 | 1 | 1 / 1 | 2 / 7 | unavailable | 5259 / 14215
qa-direct-author-guide-builder-r2b | qa | 5 | 0.2 | 1 / 0.5 | 1 / 5 | unavailable | 3561 / 10151
qa-search-index-wire-pack-r2b | qa | 5 | 1 | 1 / 1 | 1 / 5 | unavailable | 4211 / 24071
