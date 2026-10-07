# Benchmark run `bench-20261007-1232-9f21`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `baseline`
- evidence pack: `none`
- diff Page selection: impact `v1` · symbol-revalidate · symbol · closure · depth 1 · dependencies review
- codewiki: `7d97bcb`

## Environment

- manifest: `e89d4c9988104d4d`
- case set: `blessed` · scorer v1 · 2 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
impact-coverage-map-parent | diff | 2 | 1 | 1 / 1 | 7 / 7 | unavailable | 84736 / 84736
impact-gitlinks-pathspec | diff | 2 | 1 | 1 / 0 | 0 / 0 | unavailable | 3875 / 3875
impact-body-search-rarity | diff | 2 | 1 | 1 / 1 | 0 / 0 | unavailable | 10496 / 10496
impact-scoped-access-canonical | diff | 2 | 1 | 1 / 0 | 7 / 7 | unavailable | 59835 / 59835
impact-area-assignment-frontier | diff | 2 | 1 | 1 / 0 | 18 / 18 | unavailable | 136081 / 136081
impact-search-complete-files | diff | 2 | 1 | 1 / 0 | 5 / 5 | unavailable | 27050 / 27050
impact-repair-evidence-attest | diff | 2 | 1 | 1 / 0.5 | 20 / 20 | unavailable | 185940 / 185940
impact-graph-deleted-nodes | diff | 2 | 0 | 0 / 0 | 0 / 0 | unavailable | 3616 / 3616
impact-max-areas-ceiling | diff | 2 | 1 | 1 / 0 | 0 / 0 | unavailable | 7057 / 7057
impact-deepseek-credential-store | diff | 2 | 1 | 1 / 0.5 | 16 / 16 | unavailable | 121674 / 121674
impact-vendored-fonts | diff | 2 | 1 | 1 / 0 | 9 / 9 | unavailable | 106279 / 106279
impact-search-index-cache | diff | 2 | 1 | 1 / 1 | 5 / 5 | unavailable | 48247 / 48247
impact-a11y-keyboard-editing | diff | 2 | 1 | 1 / 0 | 28 / 28 | unavailable | 169797 / 169797
impact-planning-edge-index | diff | 2 | 1 | 1 / 0 | 37 / 37 | unavailable | 301457 / 301457
impact-dirty-files-relative | diff | 2 | 1 | 1 / 0 | 27 / 27 | unavailable | 204102 / 204102
impact-api-request-boundary | diff | 2 | 1 | 1 / 1 | 0 / 0 | unavailable | 5472 / 5472
