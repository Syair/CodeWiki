# Page writes flow through one Publication module

Seven writers each open-code the tail of a Page write — decide the anchor sha, stamp identity and provenance, capture Reference hashes, run the renderability gate, claim a slug, rebuild the Routing map — and each assembles a different subset. Clearing the Revalidation attestation exists in exactly two of them; the crosslink repair route runs no gate at all; Refresh Areas adds hash-less citations judged against a baseline older than their own creation; and COD-137 and COD-140 were the same missing module discovered at two different sites, months apart. The invariant this repo states in CLAUDE.md — "CodeWiki stamps page identity, provenance, and drift evidence itself" — has been a per-entry-point convention, which is exactly why the 2026-08 audit had to patch entry points one at a time.

**So every Page write flows through one Publication module** (`src/lib/wiki/publication.ts`), split along the line between the *invariant* and the *transaction*:

- **`prepare(intent, draft)`** is the acceptance core. It decides the anchor sha, stamps identity/Provenance/drift evidence, applies the intent's capture strictness and verified-clearing policy, and runs the renderability gate. It returns a **branded `PreparedPage`** no caller can construct by hand.
- **Three integrators** accept only `PreparedPage`: the content transaction (slug claim, wiki write lock, Routing-map rebuild — exposed as one-call `publish()` sugar), `commitWikiBatch` for deferred refresh batches, and `commitStructuralChange` for structural transactions. The structural path keeps its proven write-before-delete ordering and awaited rebuild; it simply can no longer be handed hand-stamped content.

**Intents are a closed discriminated union with no policy overrides.** An intent carries only per-call *data* (provenance, parent, the existing id on regen); every policy derives inside the module and is covered by one write-intent truth table:

| intent | captures anchor (trunk-checked) | capture | `verified_*` | gate | map rebuild |
|---|---|---|---|---|---|
| `generate` (create) | yes | lenient | clear (n/a) | yes | best-effort |
| `regen-in-place` | yes | lenient | **clear** (was: leaked stale stamps) | yes | best-effort |
| `direct-create` / `direct-update` | yes | lenient | clear | yes | best-effort |
| `refresh` | yes | strict | clear | yes | best-effort |
| `revalidate` | yes (stamps `verified_at_sha`) | strict recapture | **stamp** | yes | best-effort |
| `repair-anchor` | no (carries attested evidence, COD-140) | none | preserve | no | **awaited** |
| `link-rebind` (crosslink repair, merge inbound rewrites) | no | none | preserve | **yes** (was: gate-less) | best-effort |
| `area-jurisdiction` (Refresh Areas) | yes | lenient over the mechanical set | clear | yes | best-effort |
| `category-create` | yes | none (Categories are reference-less) | clear (n/a) | yes | best-effort |
| `structural-move` (re-parent, child promotion, Category re-filing) | no | none | preserve | no | awaited |

The **map-rebuild** column is the third divergence the audit found and the design first missed: `applyRepair` awaits its rebuild and treats a failure as a failed write, while every other writer logs and moves on. Both are right — a repair exists to change the materialized `byFile`/`bySymbol` indexes, so reporting success without them would be reporting the wrong thing, whereas a generated Page is on disk and the map is a cache the next write heals. Making it a policy column is what stops that distinction from being re-lost.

`revalidate` gates despite changing no prose. The design argued it needn't; the code already did, and weakening an acceptance check is not a thing to do casually in the one flow whose entire purpose is an attestation a reader is asked to trust. Only `repair-anchor` skips the gate, and only because it rewrites a Reference anchor in frontmatter — nothing the gate inspects can change.

A new policy combination is a new named row — a reviewable act — never a call-site flag. `area-jurisdiction` is a **full re-anchor**: rewriting an Area overview's jurisdiction advances its `generated_at_sha` and clears its attestation, because the page's central claim (its file set) just changed; this retires the stale-baseline class structurally instead of patching `driftBaselineSha` around it.

**Publication implements ADR-0040's write side.** The anchor decision lives in one named function: resolve the declared `trunk` from `policy.json` in the wiki dir (auto-detected via `origin/HEAD`, then probing `main` and `master`, persisted on the first anchor-capturing write — never under a read, and never into a wiki dir that does not exist yet), verify HEAD sits in the trunk's local first-parent order, and refuse otherwise with a typed, caller-facing error naming the current branch. First-parent membership is what is checked, not ancestry: a commit merged in from a side branch *is* an ancestor of the trunk tip while holding no position in the order Lag counts. The post-merge sweep, Lag surfaces, and Unknown-anchor UX remain ADR-0040/0041 follow-up work outside this module.

The caller-suppliable `generatedAtSha` option is replaced rather than deleted: grouped generation legitimately needs one anchor for a whole group, so that every Page produced by a single Agent call is stamped with the commit that Agent actually read. It now carries a `ResolvedAnchor` — mintable only by Publication — which keeps the shared-anchor use and closes the fabricate-a-sha hole that was COD-137. For the same reason, `prepare` never re-derives a supplied anchor: HEAD may have moved during a multi-minute run, and the honest stamp is the commit the evidence describes.

> **Amended (2026-09-23): one anchor per run.** A refresh run mints a single **Run anchor** before its first Agent call and stamps it on every Page it publishes, across all of its groups; it also returns it on its results (`{sha, trunk}`) so a PR body or commit trailer can name it. One anchor stays honest for a whole multi-minute run only because of the per-Page re-check at publication: the run resolves the anchor after preparation has bound every Page's source revision (348588e), and publication refuses any Page whose revision no longer matches. A cited file that moved during the run, before the anchor was read or after, is therefore a conflict rather than a Page stamped with a commit its evidence does not describe. The anchor holds while each Page's evidence revision still matches, and not beyond. The one case the re-check cannot see, evidence read from uncommitted bytes that stay put, is refused before the Agent call (ADR-0039's 2026-09-23 amendment).

**Stamping reads raw frontmatter; the gate decides validity.** A draft cannot satisfy the page schema until the fields CodeWiki owns are on it — an unstamped page has no `generated_at_sha` — so the strict `splitPage` cannot be the parse that stamping uses. `splitPageRaw` supplies the unvalidated object, and the renderability gate over the final bytes is what accepts the Page. Identity stamping moves here wholesale: `stampIdentity` left `routing-map.ts` (a derived-index module was never its home) and the role rule it needed a caller-side workaround for — an unstamped `overview` infers **Area**, so a content overview must say so explicitly while every other lens leaves the default implicit — is now stated once, inside the module.

`structural-move` is the row the staging plan did not foresee, and it is what lets `commitStructuralChange` take **only** prepared Pages. Without it, a re-parent would have had to borrow a content intent and pay for a gate over a body nobody touched, or the structural transaction would have kept a second, unchecked way in — the hole this ADR exists to close. Naming the forest-only edit instead makes the boundary honest: a write that changes what a Page *says* or what it *cites* is content, and a write that changes only where it *sits* is not.

Migration is three staged changes, each deleting its duplicated tail immediately: (1) the module, `policy.json`, and trunk enforcement with save-page and generate-page; (2) refresh/revalidate/repair and the batch integrator; (3) the structural writers — category-write, refresh-areas-apply (where the `"working-tree"` sentinel anchor dies), consolidate-apply, discard, and the batch's CrossLink reconciliation — plus the crosslink route moving to a lib operation.

**Two writes deliberately stay outside**, both in `routing-map.ts`: the ADR-0013 `id` migration and the ADR-0032 `role` migration. They exist to stamp identity onto Pages written *before* those axes existed, and routing them through the acceptance gate would let one un-renderable legacy Page block the migration that makes the whole corpus legible. They write exactly one frontmatter key each, assert no evidence, and are idempotent.

## We accept these costs

- **Trunk refusal reaches every anchor-capturing write at once per writer.** During the staged migration, enforcement is inconsistent across writers for a short window; we accept that over dark-launching the check behind flags.
- **New flows must touch the module.** A closed intent set means no caller can compose its way to a new policy; adding a row is deliberate friction, and the point.
- **Refreshing an Area's jurisdiction resets its Freshness.** True to the claim change, but visibly ambers pages a user may not have touched by hand.
- **A branded type is a convention the compiler enforces only inside this package's discipline.** A determined caller can still cast; the brand is a guardrail against accident, not malice.

## Considered and rejected

- **Policy flags or bounded overrides on intents.** Reproduces today's divergence with better ergonomics: the truth table would cover defaults, not reality.
- **Publication absorbs the structural commit.** Re-litigates a proven transaction (write-before-delete ordering, awaited rebuild) for no gain; the invariant/transaction split gets the same guarantee with two seams that each stay small.
- **Content writers only.** Leaves the two worst evidence gaps — the route-param sha and the hash-less jurisdiction citations — outside the invariant.
- **Tolerating the `"working-tree"` sentinel.** The module's first act would be stamping an anchor no `git diff` can resolve — a known lie in the one field the product exists to keep honest.
- **Anchoring off-trunk writes to the merge-base.** Already rejected by ADR-0040: a false attestation about code not yet in the anchored commit.
