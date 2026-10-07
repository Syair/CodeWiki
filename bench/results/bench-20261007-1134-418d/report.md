# Benchmark run `bench-20261007-1134-418d`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `baseline`
- evidence pack: `none`
- diff Page selection: impact `v1` · default · expanded · closure · depth 1 · dependencies review
- codewiki: `7d97bcb`

## Environment

- manifest: `e89d4c9988104d4d`
- case set: `blessed` · scorer v1 · 2 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
impact-coverage-map-parent | diff | 2 | 1 | 1 / 0.6667 | 14 / 14 | unavailable | 93282 / 93282
impact-gitlinks-pathspec | diff | 2 | 1 | 1 / 0 | 31 / 31 | unavailable | 191326 / 191326
impact-body-search-rarity | diff | 2 | 1 | 1 / 1 | 0 / 0 | unavailable | 8960 / 8960
impact-scoped-access-canonical | diff | 2 | 1 | 1 / 0 | 4 / 4 | unavailable | 36737 / 36737
impact-area-assignment-frontier | diff | 2 | 1 | 1 / 0 | 9 / 9 | unavailable | 46116 / 46116
impact-search-complete-files | diff | 2 | 1 | 1 / 0 | 25 / 25 | unavailable | 217233 / 217233
impact-repair-evidence-attest | diff | 2 | 1 | 1 / 0.3333 | 16 / 16 | unavailable | 147516 / 147516
impact-graph-deleted-nodes | diff | 2 | 1 | 1 / 0.1667 | 8 / 8 | unavailable | 51700 / 51700
impact-max-areas-ceiling | diff | 2 | 1 | 1 / 0 | 5 / 5 | unavailable | 17926 / 17926
impact-deepseek-credential-store | diff | 2 | 1 | 1 / 0.5 | 19 / 19 | unavailable | 166295 / 166295
impact-vendored-fonts | diff | 2 | 1 | 1 / 0 | 13 / 13 | unavailable | 175321 / 175321
impact-search-index-cache | diff | 2 | 1 | 1 / 0.6667 | 6 / 6 | unavailable | 58911 / 58911
impact-a11y-keyboard-editing | diff | 2 | 1 | 1 / 0 | 29 / 29 | unavailable | 248254 / 248254
impact-planning-edge-index | diff | 2 | 1 | 1 / 0 | 36 / 36 | unavailable | 460858 / 460858
impact-dirty-files-relative | diff | 2 | 1 | 1 / 0 | 37 / 37 | unavailable | 234869 / 234869
impact-api-request-boundary | diff | 2 | 1 | 1 / 1 | 0 / 0 | unavailable | 4967 / 4967
