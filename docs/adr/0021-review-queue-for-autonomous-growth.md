# Review queue for autonomous growth: catch-up's agent band made interactive

> **Retired (2026-08-23).** The Review queue was removed together with the catch-up surface before the `/wiki/review` rehoming below ever landed — the queue, its sidebar badge, the discard flow, and the per-user review state on the registry (`lastReviewedSha`, `lastReviewedAt`, **Reviewed-set**, identity baseline) are all deleted. **Provenance** remains stamped on every page (it is an origin marker, not queue bookkeeping), so a future post-hoc review surface can be rebuilt from it if ungated growth ever needs one again.

> **Rehomed by ADR-0041.** The Review queue moves to its own `/wiki/review` route when `/wiki/catchup` is deleted. Its membership rule, `lastReviewedSha` growth cursor, bulk-accept control, per-page dispositions, and **Reviewed-set** are unchanged — only the claim that it "is not a separate surface" is retired. The cursor is no longer a catch-up baseline; it belongs to the queue whose membership it windows. That was a layout accident (catch-up happened to be the attention page), not a domain relationship: "did an agent add Pages I haven't vetted?" is wiki-driven and Page-shaped, where **Lag** is code-driven and commit-shaped.
>
> **Extends [ADR-0012](0012-monday-catchup-delta-view.md) and [ADR-0014](0014-demand-driven-expansion.md).** ADR-0014 routed agent-grown pages into a catch-up band; this ADR makes that band an interactive **Review queue** with per-page disposition. It does *not* amend the governance seam of ADR-0014/[ADR-0015](0015-accumulation-triggered-consolidation.md) — it deliberately preserves it.

**Expansion** (ADR-0014) grows pages with **no review gate** — `selection` and `agent-expand` are additive-autonomous by design. The risk that creates is unreviewed pages silently accumulating. This ADR adds the *post-hoc catch* for that growth: a **Review queue** the user works through asynchronously, instead of a blocking gate at creation. A queue beats a gate here because the growth is the feature — blocking it would defeat the point — but ungated growth still needs somewhere to land for human eyes.

## Decision

The Review queue **is** the interactive form of catch-up's "grown by agents" band (ADR-0014), not a separate surface. It lives in `/wiki/catchup`; no new route. The band gains **per-page disposition** in place of catch-up's single bulk "Mark as caught up."

**Membership.** A page is in the queue when its **Provenance** is `selection` or `agent-expand`, it was generated after the catch-up baseline (`lastReviewedSha`, ADR-0012), and the current user has not reviewed it. `outline` pages are excluded — the **Outline pass** is gated at birth (ADR-0011), so it needs no post-hoc review. Pages are grouped by provenance, `agent-expand` first ("grown while you were away") then `selection` ("grown by you but never approved").

**Disposition is per-user, not committed.** Whether a user has reviewed a page lives in a per-user, per-machine **Reviewed-set** on the home-dir registry (`~/.codewiki/config.json`, ADR-0009), alongside `lastReviewedSha` — never in page frontmatter, never in git. Two developers sharing a repo review independently, consistent with catch-up's irreducibly personal "since *I* last looked" framing. We rejected a committed `reviewed:` frontmatter stamp: it writes review bookkeeping into user-owned content pages and turns "reviewed" into a team-global fact the personal framing doesn't want.

**Four actions, three dispositions:**

- **Accept** → add page id to the Reviewed-set. Granular dismissal; affects only my queue.
- **Edit** → open the page editor. *Saving* implies acceptance (→ Reviewed-set); *cancelling* leaves it pending. Edit is Accept with a detour, not a fourth disposition.
- **Merge** → **handoff, not inline.** Flags the page and routes it into the gated `/wiki/plan` **Consolidation** surface (ADR-0015), where merges are designed to be reviewed (target selection, reference union, transactional rewrite→verify→delete). The inbox never performs a merge itself. This keeps the additive-triage surface on the additive side of the governance seam and keeps the safety-critical transactional-merge machine in exactly one place.
- **Discard** → delete the page + commit (git is undo). Human-initiated, so no Consolidation proposal needed (the gate in ADR-0015 is for *AI-proposed* structural change). **Warn-and-promote** on the edge cases: if inbound id-links exist, warn ("N pages link here — they'll show broken; merge instead?") and let the user proceed or cancel — no rewrite-on-discard (that's merge's job); if the page has children, re-parent them up one level so nothing is orphaned. The common case — a childless leaf with no inbound links — discards friction-free.

**Two markers, coupled.** The baseline (`lastReviewedSha`) and the Reviewed-set compose: the baseline windows the queue ("since you were away"), the Reviewed-set removes individual pages within that window. **Mark as caught up** advances the baseline to HEAD *and* clears the Reviewed-set (now redundant — everything before baseline is hidden anyway), so it reads as "accept everything up to now" and the Reviewed-set stays bounded.

**Discovery is proactive.** A count of pending grown pages — cheap from the routing map (which lists provenance) minus the Reviewed-set — shows on a persistent nav element, because surfacing *that the codebase grew while you were away* is the product's whole job. The home redirect (`/`) is unchanged; promoting catch-up to the default landing remains a separate follow-up (ADR-0012).

**Provenance-review only in v1.** Queue items carry provenance, generated-at, parent breadcrumb, the deepened anchor, and an excerpt — not drift state. Drift stays where ADR-0012 put it (the affected-pages band, the drift dashboard). Queue pages are brand-new and almost always Fresh, so drift annotation would be near-noise. A unified "needs attention" view that blends provenance + freshness is a real future direction but a separate project; nothing here forecloses it.

## Consequences

- New per-user `reviewedPageIds` (per-project) on the home-dir registry, beside `lastReviewedSha`. Optional — older registries load unchanged.
- The catch-up engine gains per-page disposition state and the four actions; `/api/catchup` grows accept/discard operations, and merge POSTs into the existing consolidation route rather than a new one.
- The Reviewed-set is ephemeral by construction — meaningful only within the current baseline window, garbage-collected on every "Mark as caught up."
- `discard` is the second user-committed page deletion path outside ADR-0003's "all references Broken" rule (Consolidation's merge is the first); both are permitted because the *human* is the actor.

## Considered and rejected

- **A blocking review gate at creation.** Defeats the point of autonomous growth (ADR-0014) — the whole value is that growth doesn't wait for a human.
- **A separate surface parallel to catch-up.** Two "what changed while I was away" views competing for the same moment. Folded into the existing band instead.
- **Committed `reviewed:` frontmatter stamp.** Pollutes user-owned pages and makes review a team-global fact, against catch-up's personal framing.
- **Inline transactional merge in the inbox.** Duplicates ADR-0015's most safety-critical machinery outside its home and crosses the additive/structural governance seam. Handoff keeps one merge implementation.
- **Decoupling the queue from the baseline.** An ever-growing "all unreviewed pages ever" list with no time anchor and a bulk-accept reinvented from scratch — and it re-splits the queue from catch-up right after merging them.
- **Blending drift into queue items in v1.** Re-muddies ADR-0012's drift/catch-up split for near-noise (new pages are Fresh).
