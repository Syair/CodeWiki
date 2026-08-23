# Re-parent descends within the Category shelf

> **Relates to [ADR-0015](0015-accumulation-triggered-consolidation.md) (refines its re-parent candidate rule), [ADR-0032](0032-category-tier-and-the-role-axis.md) (relies on its jurisdiction addendum), [ADR-0013](0013-hierarchical-identity-forest-and-routing-map.md), [ADR-0030](0030-refresh-areas-partition-drift.md).**

Consolidation's reference-subset re-parent detector (ADR-0015) excluded every direct **Category** child: "Category membership is an intentional semantic shelf owned by category rebalance." The rule was written when Categories held only Areas. After ADR-0032's addendum made Categories own the *complete* top level, it silently froze the forest's middle: rebalance only moves pages *between* shelves, and the reference heuristic refused to touch shelf children — so no flow could ever move a page *down* into an Area. The dogfood wiki showed the symptom at full coverage: 11 of 26 Areas childless while their detail pages sat beside them as Category children (the entire `src/lib/agents` runtime cluster next to a childless "Agent model compatibility" Area overview).

## Decision

**Jurisdiction splits by depth, not by page.** Category rebalance owns *which shelf* a top-level page sits on — its candidate universe is exactly the roots plus direct Category children (ADR-0032 addendum). The reference-subset heuristic owns *depth within the shelf*: a direct Category child is again an eligible re-parent source, but its candidate parents are restricted to pages whose forest root is that same Category. A within-shelf descent refines the semantic shelving rather than contradicting it, and once nested the page leaves rebalance's candidate universe ("nested Pages remain nested"), so the two passes can never fight over the same page.

**Scoring is unchanged.** A Category is reference-less (ADR-0032), so a shelf child's current-parent subset score is naturally 0 and it behaves exactly like a root: an in-shelf match over the suggest floor surfaces ranked-but-unchecked, over the confident bar pre-selects, and the move-improvement margin is trivially cleared. No new thresholds, and the proposal stays gated like every consolidation op.

**Unshelved roots are not descent targets.** A freshly-born Area sits at root until the next categorization pass files it (ADR-0032); until then it is outside every shelf's subtree, so shelf children cannot descend into it. Convergence is deliberately two-step — rebalance shelves the Area, the next consolidation round proposes the descents. Cross-shelf corrections work the same way: if a shelf child's true home is under another Category, rebalance must move it across shelves first; the reference heuristic never crosses a shelf boundary on overlap evidence alone.

## Consequences

- `proposeConsolidation` drops the direct-Category-child exclusion from its movable set and instead constrains each shelf child's candidate scan to its own Category's subtree (a `rootOf` walk over the pristine parent map, shared with the existing cycle guard).
- The childless-Area pattern now self-heals through ordinary gated re-parent proposals — no dedicated migration and no new review surface.
- An Area that adopts children usually needs its overview regenerated: its body's job shifts from leaf deep-dive to orientation page. Mirroring ADR-0032's category-intro rule ("Consolidation regenerates a category's intro whenever it re-parents an Area in or out") one tier down — queueing an Area overview refresh when consolidation moves pages into or out of it — is follow-on work, not part of this change.
- The pinned test asserting Category children are never moved flips into three: same-shelf descent proposed, cross-shelf target skipped, unshelved-root target skipped.

## Considered and rejected

- **Letting shelf children move anywhere by reference overlap** (the pre-ADR-0032 behavior, exclusion simply deleted). Reference overlap would override the Agent-drawn semantic shelving — cross-shelf placement is a reader-legibility judgment, precisely what ADR-0032 assigned to the categorization rollup, and topology-versus-meaning mismatch is why shelves are semantic in the first place.
- **Having category rebalance also propose descents.** The rollup reads only titles and purposes — never references — exactly so it cannot smuggle a file into the coverage denominator (ADR-0032). Feeding it reference data breaks that firewall, and depth-within-a-shelf is what the subset signal is already good at.
- **A dedicated "adopt into Area" pass.** New machinery for what is an ordinary re-parent candidate. ADR-0032's precedent stands: new candidate *sources* feed the same proposal surface, no new flow.
