# Regen has two distinct flows: outline pass (structural) and per-page regen (content)

> **Amended by [ADR-0034](0034-lifecycle-aware-outline-planning.md).** The structural flow is now the lifecycle-aware Planning Module: established wikis extend live Coverage by default, while concept Discovery is explicit. Per-page regeneration remains separate.

> **Amended by [ADR-0039](0039-incremental-page-refresh-and-explicit-revalidation.md).** The default Stale action is now Page refresh: localized content repair or explicit Revalidation. Complete Page rebuilding remains a separate, explicit fallback.

> **Amended (2026-11-06): one generation transport.** The request-bound streaming route `/api/generate/page` is retired. Every web generation surface — the New page and freshness dialogs, reformat, the Page graph's missing Page, and Selection→expand (provenance `selection`) — starts the project's process-owned generation run at `/api/generate/run` (COD-195), so leaving the page no longer kills the Agent mid-write. The run validates the same body and chooses between creating and regenerating the same way.

There are two separate user actions for "regenerate," and they do different things. The **outline pass** answers "what pages should exist?" — on regen it proposes *new* pages for topics that have emerged since the last run, with existing pages flowing in as locked context per ADR-0003. The **per-page regen** answers "should the content of this specific page be refreshed?" — same slug, same identity, new body, triggered either manually from the reader or (eventually) by drift detection. The two flows share no UI surface and no API endpoint: outline runs through `/wiki/plan` + Survey + Outline + batch Generate; per-page regen runs through a per-reader "Regenerate" button + a single `/api/generate/page` POST with `overwrite: true`.

We made this split explicit because conflating them was the obvious-but-wrong shape. "Regenerate the wiki" naturally reads as "do everything from scratch," which would either (a) violate ADR-0003 by letting the agent reorganize existing pages, or (b) be wasteful by re-running content generation for pages that haven't drifted. Keeping the two actions separate lets the outline pass remain strictly additive (the structural guarantee ADR-0003 needs) while per-page regen stays cheap and targeted (one page, one slug, one agent run). The cost is one more user-facing concept — the user has to know there are two buttons, not one — which we accept because the two operations have genuinely different semantics: outline asks for *judgment about structure*, regen asks for *fresh content for a known structure*.

The "Plan pages" CTA in the sidebar fires the outline pass. A "Regenerate" affordance per reader page (not yet built) fires per-page regen. Drift detection (also not yet built) will eventually flag stale pages with a regen prompt; that's a third trigger surface for the same per-page regen flow, not a third flow.

We accept these costs:

- **Two buttons instead of one.** Mitigated by clear copy: "Plan pages" says "propose new pages" in its modal/route; "Regenerate" says "rewrite this page's content from current code".
- **`overwrite: true` on per-page regen is a sharp edge.** Atomic write via `.tmp + rename` (already in `writePage`) means a failed regen leaves the existing page intact, not a half-written corruption. The risk is content loss if the user hand-edited the page between generation and regen — addressed by surfacing this in the regen confirmation copy.
- **No "regenerate everything" power tool.** A user who genuinely wants to rebuild the wiki from scratch deletes `.codewiki/` and runs the outline pass from empty. This is rare and we don't optimize for it.

Considered options:

- **One unified regen flow.** Rejected: violates ADR-0003 or is wasteful, depending on how you resolve the ambiguity.
- **Per-page regen as a checkbox inside the outline review UI.** Rejected: confuses the outline's purpose (structural) with content concerns, and would mean every regen-of-known-page goes through Survey + Outline overhead unnecessarily.
- **Implicit regen on every "Plan pages" run.** Rejected: silently re-running content generation across the whole wiki burns agent budget on pages that haven't drifted, and ADR-0003 already forbids the structural piece.
