# Publication record — 2026-11-06

The user authorized pushing and opening a PR after the local audits were complete.
The earlier audit statements about local-only work describe their completion state.

GitHub rejected the first push because the ten new commits used a private email.
Their author and committer emails now use the same account's GitHub noreply address.
Names, dates, messages and source trees are unchanged; Git settings and account privacy
settings were not changed. The original commits remain on the local backup branch
`codex/untangle-feature-wiring-private-email-backup`.

The tested original head `efab3e5ec5fe38ab793ad09d3ca61a87b4638436` and rewritten head `151029a43891fae6daa5008b97018fe408436e6b`
have identical trees. The full suite (4,467 passed, 6 Windows skips), lint, both
TypeScript checks and per-batch builds therefore cover the published application code.
This publication-record commit changes documentation only.

## Audit commit references

Earlier audit hashes refer to the original local commits. Their published equivalents are:

| Original | Published |
|---|---|
| `6935533` | `c446415` |
| `c14b2f8` | `c19349a` |
| `9983ecb` | `1609ea8` |
| `07d21c0` | `ee1a095` |
| `0d988bc` | `8d2a145` |
| `3c02c1b` | `6eeb0a2` |
| `c7d45d3` | `92e4cbb` |
| `3b39ec3` | `ce2e78f` |
| `af155d6` | `c6e880b` |
| `efab3e5` | `151029a` |

The PR targets `claude/review-v1` and is stacked on
[Review v1 PR #140](https://github.com/Syair/CodeWiki/pull/140).
Retarget it to `main` after that dependency lands. No branch was merged.
