# Benchmark run `bench-20261007-1034-3285`

## Treatment

- agent: `deepseek` · model `deepseek-v4-flash` · effort `high` · transport `api`
- prompt templates: `3dc50b1112623946`
- repository tools: `baseline`
- evidence pack: `none`
- diff Page selection: `drift check`
- codewiki: `2edda56`

## Environment

- manifest: `e89d4c9988104d4d`
- case set: `blessed` · scorer v1 · 2 trials

## Cases

case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)
--- | --- | --- | --- | --- | --- | --- | ---
impact-coverage-map-parent | diff | 2 | 1 | 1 / 1 | 8 / 8 | unavailable | 79255 / 79255
impact-gitlinks-pathspec | diff | 2 | 1 | 1 / 0 | 52 / 52 | unavailable | 312891 / 312891
impact-body-search-rarity | diff | 2 | 1 | 1 / 1 | 0 / 0 | unavailable | 3049 / 3049
impact-scoped-access-canonical | diff | 2 | 1 | 1 / 0 | 3 / 3 | unavailable | 39736 / 39736
impact-area-assignment-frontier | diff | 2 | 1 | 1 / 0 | 9 / 9 | unavailable | 38851 / 38851
impact-search-complete-files | diff | 2 | 1 | 1 / 0 | 28 / 28 | unavailable | 308775 / 308775
impact-repair-evidence-attest | diff | 2 | 1 | 1 / 0.5 | 20 / 20 | unavailable | 202831 / 202831
impact-graph-deleted-nodes | diff | 2 | 0 | 0 / 0 | 8 / 8 | unavailable | 41081 / 41081
impact-max-areas-ceiling | diff | 2 | 1 | 1 / 0 | 5 / 5 | unavailable | 21986 / 21986
impact-deepseek-credential-store | diff | 2 | 1 | 1 / 0.5 | 10 / 10 | unavailable | 72088 / 72088
impact-vendored-fonts | diff | 2 | 1 | 1 / 0 | 2 / 2 | unavailable | 129626 / 129626
impact-search-index-cache | diff | 2 | 1 | 1 / 1 | 2 / 2 | unavailable | 37131 / 37131
impact-a11y-keyboard-editing | diff | 2 | 1 | 1 / 0 | 36 / 36 | unavailable | 244339 / 244339
impact-planning-edge-index | diff | 2 | 1 | 1 / 0 | 50 / 50 | unavailable | 464348 / 464348
impact-dirty-files-relative | diff | 2 | 1 | 1 / 0 | 34 / 34 | unavailable | 288692 / 288692
impact-api-request-boundary | diff | 2 | 1 | 1 / 1 | 0 / 0 | unavailable | 2532 / 2532
