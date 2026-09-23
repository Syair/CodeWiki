# Lag is the Page-level trust signal, and it replaces catch-up

> **Amended (2026-09-22): Agents read the verdict too, and Lag counts from the Freshness anchor everywhere.** Every surface here was built for humans, yet the reader most likely to *act* on a Page is an Agent reading it through the Live endpoint, and that reader got the prose with no verdict at all. The Live endpoint's `get_page` and Ask's API-side `get_page` now carry the same **Freshness verdict** (state, tone, headline, reason, recommendation and Lag), plus the References whose code changed or is gone (`changed`), the Page's citation count and its Role. References the drift check could not compare (an ambiguous symbol, an oversized file, no usable baseline) are listed apart as `unchecked`: they are not evidence of change, and an Agent that read them as mismatches would rewrite prose that may still be accurate. Both reuse the reader's per-Page composition in `page-freshness.ts`: a per-Page drift check, then `pageLag`, then the policy thresholds. `pageLag` is the single per-Page Lag implementation, and the banner calls it too. The trunk-walk memo now keeps the deepest walk read at each tip, answers shallower bounds by slicing it, and shares an in-flight walk between concurrent reads, so once a tip's walk is read a per-Page read costs one tip probe. That is the Computation rule below applied to a new surface, not an exception to it. The composition is total (it degrades to *unknown*, never failing a read) and writes nothing to the wiki, so it holds when the Live endpoint is read-only; the drift check's `git diff` may still refresh git's own index stat cache, as `check_drift` always has. What the Agent reads before the body adds facts, never a second verdict, and names no tool, because Ask's CLI transport has no `get_source`. A Page that cites nothing is called out, because "fresh" there means nothing was checked; a Category cites nothing by design; and an Area whose coarse roll-up stays fresh (ADR-0048) still names what moved under it, whatever the Lag tone. The Live endpoint has no `refresh` or `regenerate` operation, so its tool description maps the verdict's repair names onto `save_page` and `revalidate_page`. A zero-citation row in the verdict itself, which would put the same note on the human banner, is deferred: every Category Page would trip it, so the row needs the Page's Role as a verdict input first.
>
> Three corrections landed with it. **Lag now counts from the Freshness anchor on every surface.** The banner and the drift dashboard both counted from `generated_at_sha`, so a Revalidation never moved Lag and the *revalidate* advice for an off-trunk anchor could never clear. `freshnessAnchor` is now the one encoding: `verified_at_sha` when present, else `generated_at_sha`, as CONTEXT.md and ADR-0040 define it. And the Broken reason now counts only unresolvable citations as "no longer resolve", reporting merely stale ones apart from them. And a zero Lag inside a reason is now a sentence ("No trunk commit has touched a cited file since.") rather than formatLag's phrase spliced into one, which had read "up to date with trunk since it was anchored".

> **Amended (2026-08-23).** The catch-up deletion landed as an outright removal before Lag was built: no `/wiki/catchup` → `/wiki/drift` redirect, the Review queue was retired rather than rehomed to `/wiki/review` (ADR-0021), and `catchup/compute.ts` was deleted with it — the Lag implementation counts against the trunk order directly rather than reusing that engine. The Lag decision itself stands unchanged.

> **Supersedes [ADR-0012](0012-monday-catchup-delta-view.md)** (catch-up is deleted; its engine survives), **rehomes the Review queue of [ADR-0021](0021-review-queue-for-autonomous-growth.md)** to `/wiki/review`, **depends on [ADR-0040](0040-freshness-anchors-are-trunk-only.md)** for trunk-only anchors, and **wires the repair-tool choice** ADR-0039 left to human judgment.

At 20–30 commits/day a reader cannot tell whether the Page in front of them is one commit behind or a hundred. **Drift** answers *whether* cited code changed but not *how much has happened*; **Coverage** answers whether a Page exists at all. Neither answers "can I trust this right now?", and the honest answer to that question is a magnitude, not a state.

**We add one concept: Lag** — the count of first-parent **Trunk** commits after a Page's **Freshness anchor** that touched any file it cites (see CONTEXT.md). Counted at **file** granularity, deliberately: line-overlap counting would need patch parsing across hundreds of commits per Page and `git log -L` per Reference does not scale to a few hundred Pages. So Lag is an *upper bound* on relevance and is never a verdict by itself.

**Lag pairs with Drift, and the pair is the signal.** Drift says whether, symbol-precisely; Lag says how much churn surrounds it. The five states this yields are what the reader actually needs, and one of them is invisible today:

| | Meaning |
|---|---|
| Fresh, lag 0 | Trust it |
| Fresh, high lag | Citations intact, neighbourhood churned — likely *incomplete*, not wrong |
| Stale, low lag | One small change behind; refresh |
| Stale, high lag | Describes a world that moved; regenerate |
| Broken, any lag | A cited symbol is gone; investigate |
| Any drift state, unknown lag | Historical anchor is not in the trunk order; Revalidate or regenerate on trunk before making a numeric claim |

The second row forces an amendment to **Fresh**, which previously meant "no banner." A banner is a warning with an action; a **note** is muted and informational. Fresh with lag now shows a note, because "still true" and "still complete" are different claims and Freshness only ever made the first.

**The repair-tool recommendation keys on the stale-reference ratio, with Lag as escalator.** How many of a Page's citations actually drifted is symbol-precise and causally tied to whether anchored edits can apply at all (ADR-0039's `needs-full-repair`); Lag escalates when few citations drifted but heavy surrounding churn suggests the Page is missing new material. It is **advisory only** — both actions stay live, with the reasoning shown — consistent with ADR-0028's surviving nudge-not-gate principle, so a wrong threshold costs a bad suggestion rather than a blocked user. Thresholds are declared in **`policy.json`** in the wiki dir alongside `trunk`, because "when is a Page too far gone to patch" is something a team sharing a wiki should agree on. **The default values are guesses**, to be calibrated by dogfooding.

**Lag is always rendered with its elapsed time span** — "47 commits over 3 weeks." The bare count is uninterpretable across repositories of different velocity.

## Surfaces

- **The Page freshness banner is primary.** This is where trust is spent, so it is where the signal belongs. A tooltip decomposes the combined status into its parts — drift state, lag with span, last-checked provenance, and the recommendation with its reason — because the badge now carries several indicators at once.
- **`/wiki/drift` gains a Lag column** and sorts on Lag *within* drift-severity bands. Raw Lag rewards Pages with broad citation surface, which is signal, not distortion — citation surface is a proxy for consequence — but severity leads, so a thin **Module** page can never outrank a **Broken** **Flow** (CONTEXT.md ranks Flows highest and `catchup/compute.ts` already encodes this in `TYPE_RANK`).
- **`/wiki/catchup` is deleted and redirects to `/wiki/drift`.** Its three jobs disperse: affected-pages-with-drift becomes Lag on the banner, blind spots move to the **Coverage** view, and the Review queue moves to `/wiki/review`. `catchup/compute.ts` survives — its git-diff-to-reverse-index join is what Lag counts with.
- **VISION open question #1 gets a different answer.** The lead surface is no longer a weekly digest but the Page already open. Trust becomes ambient rather than a ritual.

## Computation

One `git log --first-parent --name-only` pass over the trunk yields both the total commit order and each commit's touched files; every Page's Lag is then a hash-map slice. The unit of projection is **the whole wiki at trunk tip**, never one Page — per-page-render git computation is the mistake, not the cost. The walk is bounded by the oldest resolvable Page anchor rather than all history. A historical anchor absent from the order yields **Unknown** and is excluded from that bound; ADR-0040 defines its explicit recovery path.

The expensive **parsed trunk history** is cached in process, keyed on the local trunk tip SHA. The Page projection is recomputed from the current routing map/frontmatter and current `policy.json`; alternatively an implementation may cache that projection only with an additional fingerprint covering every Page anchor/reference and the relevant policy values. A trunk-tip-only cache of final Page Lag is forbidden: Revalidation changes an anchor while the code SHA stays still, and would otherwise return a false old number. Nothing is persisted. This respects the doctrine that forbids a stored freshness number (Coverage: "a stored coverage number that lies about the code is the disease this product exists to cure") because a cache cannot return a value computed against different code or wiki evidence. Nothing goes into `index.json`, which is committed and shared and would carry a stale number to another machine.

**Lag ignores uncommitted work.** It is defined against committed trunk history; Drift already reads current file content and covers the uncommitted delta. Two signals, two sources, neither pretending to cover the other — matching ADR-0039's ruling that a git sha is a valid source shortcut only when the baseline was committed and clean.

## We accept these costs

- **File-level counting overstates relevance.** A Page citing one symbol of a busy file accrues Lag from commits that never touched it. Mitigated by pairing with Drift, never by pretending the number is precise.
- **Thresholds exist.** Moving them onto the stale-reference ratio makes them precise and advisory rather than approximate and binding, but does not eliminate them.
- **Nothing answers "what shipped last week" narratively any more.** At 600+ commits/month nobody was going to read that list, but the commit-shaped framing this feature started from is gone.
- **The recency dimension of blind spots is lost until the Gap list gains a recency sort.** Coverage's **Unmapped** tier knows a file is uncited; the Gap list orders by import-graph degree only, so "code the agents touched last week that nothing documents" — ADR-0012's "dangerous quadrant" — is currently unanswerable. The trunk order this feature builds is exactly what such a sort needs.

## Considered and rejected

- **A commit ledger badging each commit Absorbed / Partial / Unabsorbed / Not tracked.** The original shape of this feature, and it inverted badly at real volume: unabsorbed commits grow without bound while behind Pages stay bounded by wiki size, so the same few Pages appear across hundreds of rows, and one Revalidation flips dozens of rows at once — a metric that lurches for one unit of work. The trust question also turns out to be asked while reading a Page, not chronologically. Lag is the Page-centric dual over the same comparison; keeping both was vocabulary bloat.
- **A blocking pre-merge check ("no Broken references before merge").** Rejected for ADR-0028's reason one level up: a hard freshness gate becomes an obstacle to route around, and this product's job is informational.
- **Line-overlap or symbol-level Lag counting.** Precise but unaffordable, as above.
- **Global threshold constants.** Wrong for every repository at a different velocity, and unreviewable.
- **Caching Lag in the routing map.** It is committed and shared; a number that moves 20–30 times a day would travel and lie.
- **Keeping both a Page-grouped and a commit-grouped projection.** Two views over one engine is defensible, but the commit projection earns its place only for blind-spot attribution, which has moved to Coverage.
