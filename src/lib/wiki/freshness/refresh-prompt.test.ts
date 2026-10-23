import { describe, expect, it } from "vitest";
import { buildRefreshPrompt, groupedRefreshPrompt } from "./refresh-prompt";
import type { PreparedRefresh } from "./refresh-evidence";

/** Only the fields the prompt reads are populated. */
const prepared = (slug: string): PreparedRefresh =>
  ({
    rawSource: `---\ntitle: ${slug}\n---\n\nbody`,
    pageRevision: `rev-${slug}`,
    source: { revision: `src-${slug}` },
    evidence: `evidence for ${slug}`,
  }) as unknown as PreparedRefresh;

describe("groupedRefreshPrompt", () => {
  /**
   * `extractGroupedRefreshProposals` requires the manifest and the per-slug
   * delimiters before it will attribute a proposal to a Page, so this header is
   * what keeps one Page's edits off another. Pinned verbatim now that it is
   * emitted by the shared `groupedResponseContract`.
   */
  it("opens with the manifest contract and embeds each single-Page prompt", () => {
    const pages = [
      { slug: "alpha", prepared: prepared("alpha") },
      { slug: "beta", prepared: prepared("beta") },
    ];
    const prompt = groupedRefreshPrompt(pages);

    expect(prompt).toBe(`Assess 2 Stale CodeWiki Pages in one bounded response.

The response contract is strict:
1. Start with this exact manifest in a fenced JSON block: \`{"pages":[{"slug":"alpha"},{"slug":"beta"}]}\`.
2. Then emit one independently extractable section per manifest entry:
   <CODEWIKI_REFRESH slug="PAGE_SLUG">
   {"disposition":"patch","edits":[{"find":"exact current text","replaceWith":"replacement text"}],"summary":"short reason"}
   </CODEWIKI_REFRESH>
3. An unchanged Page uses:
   <CODEWIKI_REFRESH slug="PAGE_SLUG">
   {"disposition":"unchanged","summary":"why the current prose remains accurate"}
   </CODEWIKI_REFRESH>
4. Keep each result independent. Never copy prose, edits, or evidence between Pages.

Each Page below contains its own exact revision, current source, bounded stale
evidence, and localized-edit rules. Follow every instruction except its
single-Page "Return JSON only" framing; the grouped response contract above
replaces that framing.

## alpha

${buildRefreshPrompt(pages[0].prepared)}

---

## beta

${buildRefreshPrompt(pages[1].prepared)}`);
  });
});
