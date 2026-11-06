import { describe, expect, it } from "vitest";
import {
  applyAnchoredEdits,
  extractGroupedRefreshProposals,
  MAX_EDITS,
  parseProposal,
} from "./refresh-proposal";

/**
 * Pure, so each case is one call — no Agent spawn, git repo, wiki directory or
 * write lock — including the branch that matters most: what happens to a *bad*
 * proposal.
 */
describe("parseProposal", () => {
  it("accepts a patch", () => {
    const result = parseProposal(
      '{"disposition":"patch","edits":[{"find":"old","replaceWith":"new"}],"summary":"why"}',
    );

    expect(result).toEqual({
      disposition: "patch",
      edits: [{ find: "old", replaceWith: "new" }],
      summary: "why",
    });
  });

  it("accepts an unchanged verdict, which is not an edit", () => {
    // The Agent's honest way out: prose that is still accurate needs a human
    // Revalidation, not a rewrite.
    expect(parseProposal('{"disposition":"unchanged","summary":"still true"}')).toEqual({
      disposition: "unchanged",
      summary: "still true",
    });
  });

  it("digs the JSON out of whatever the Agent wrapped it in", () => {
    // Agents narrate. A fence, a preamble, a sign-off — none of that is a reason
    // to fall back to a full page regeneration.
    const fenced = '```json\n{"disposition":"unchanged"}\n```';
    const chatty = 'Here is my assessment:\n{"disposition":"unchanged"}\nHope that helps!';

    expect(parseProposal(fenced)).toEqual({ disposition: "unchanged" });
    expect(parseProposal(chatty)).toEqual({ disposition: "unchanged" });
    // A fence the Agent never closed, and a sign-off glued to the object.
    expect(parseProposal('```json\n{"disposition":"unchanged"}')).toEqual({ disposition: "unchanged" });
    expect(parseProposal('{"disposition":"unchanged"} — done')).toEqual({ disposition: "unchanged" });
    // An example fence beside the answer: the answer is the one naming a disposition.
    const withExample = 'For instance:\n```\n{"find":"a"}\n```\nMy answer:\n```json\n{"disposition":"unchanged"}\n```';
    expect(parseProposal(withExample)).toEqual({ disposition: "unchanged" });
    // An object that never closes is no JSON object at all.
    expect(parseProposal('{"disposition":')).toMatchObject({
      errors: ["Agent response did not contain a JSON object."],
    });
  });

  it("reports why a response is unusable, in words that go back to the Agent", () => {
    // These strings are pasted into the retry prompt, so they have to name the
    // problem rather than just signal failure.
    expect(parseProposal("I could not do it")).toMatchObject({
      errors: ["Agent response did not contain a JSON object."],
    });
    expect(parseProposal('{"disposition":"rewrite"}')).toMatchObject({
      errors: ['Refresh proposal disposition must be "patch" or "unchanged".'],
    });
    expect(parseProposal('{"disposition":"patch","edits":[]}')).toMatchObject({
      errors: [`Patch must contain between 1 and ${MAX_EDITS} edits.`],
    });
    expect(
      parseProposal('{"disposition":"patch","edits":[{"find":"","replaceWith":"x"}]}'),
    ).toMatchObject({
      errors: [
        'Edit 1 requires a non-empty string "find" and string "replaceWith".',
      ],
    });
  });

  it("refuses a patch that is really a rewrite", () => {
    const many = Array.from({ length: MAX_EDITS + 1 }, (_, i) => ({
      find: `f${i}`,
      replaceWith: `r${i}`,
    }));

    expect(
      parseProposal(JSON.stringify({ disposition: "patch", edits: many })),
    ).toMatchObject({ errors: [`Patch must contain between 1 and ${MAX_EDITS} edits.`] });

    const huge = [{ find: "x".repeat(20_000), replaceWith: "y".repeat(20_000) }];
    expect(
      parseProposal(JSON.stringify({ disposition: "patch", edits: huge })),
    ).toMatchObject({ errors: [expect.stringContaining("limited to")] });
  });
});

describe("applyAnchoredEdits", () => {
  const body = "Alpha one.\nBeta two.\nGamma three.\n";

  it("applies non-overlapping edits wherever they sit", () => {
    const result = applyAnchoredEdits(body, [
      { find: "Gamma three.", replaceWith: "Gamma four." },
      { find: "Alpha one.", replaceWith: "Alpha zero." },
    ]);

    expect(result).toEqual({ body: "Alpha zero.\nBeta two.\nGamma four.\n" });
  });

  it("refuses an anchor that no longer matches", () => {
    // A stale proposal: the Page moved on between the prompt and the patch.
    expect(applyAnchoredEdits(body, [{ find: "Delta", replaceWith: "x" }])).toEqual({
      errors: ['Edit 1 "find" did not match the current Page body.'],
    });
  });

  it("refuses an ambiguous anchor rather than patching the first hit", () => {
    // The dangerous case: it would "work", silently, on the wrong occurrence.
    const repeated = "note\nnote\n";

    expect(applyAnchoredEdits(repeated, [{ find: "note", replaceWith: "x" }])).toEqual({
      errors: ['Edit 1 "find" is ambiguous because it occurs more than once.'],
    });
  });

  it("refuses overlapping edits, naming them as the Agent numbered them", () => {
    // Unresolvable rather than merely awkward: the second edit's anchor was
    // written against text the first one removes. The numbers survive the
    // internal sort so the message points at the edits actually sent.
    const result = applyAnchoredEdits(body, [
      { find: "two.\nGamma", replaceWith: "TWO GAMMA" },
      { find: "Beta two.", replaceWith: "Beta 2." },
    ]);

    expect(result).toEqual({ errors: ["Edits 1 and 2 overlap."] });
  });

  it("reports every unmatched anchor at once", () => {
    // One round trip per rejected proposal: reporting only the first would cost a
    // retry per bad anchor.
    const result = applyAnchoredEdits(body, [
      { find: "Delta", replaceWith: "x" },
      { find: "Epsilon", replaceWith: "y" },
    ]);

    expect(result).toMatchObject({ errors: [expect.any(String), expect.any(String)] });
  });
});

describe("extractGroupedRefreshProposals", () => {
  const grouped = (slugs: string[], sections: string[]) =>
    [
      "```json",
      JSON.stringify({ pages: slugs.map((slug) => ({ slug })) }),
      "```",
      ...sections,
    ].join("\n");

  const section = (slug: string, json: string) =>
    `<CODEWIKI_REFRESH slug="${slug}">\n${json}\n</CODEWIKI_REFRESH>`;

  it("splits a well-formed grouped response by slug", () => {
    const stdout = grouped(
      ["a", "b"],
      [
        section("a", '{"disposition":"unchanged"}'),
        section("b", '{"disposition":"patch","edits":[]}'),
      ],
    );

    const proposals = extractGroupedRefreshProposals(stdout, ["a", "b"]);

    expect([...proposals.keys()]).toEqual(["a", "b"]);
    expect(proposals.get("a")).toBe('{"disposition":"unchanged"}');
  });

  it("omits a page the manifest never claimed", () => {
    // Both gates matter: without the manifest check, a section the Agent invented
    // for a slug it was not asked about would be applied.
    const stdout = grouped(["a"], [section("a", "{}"), section("b", "{}")]);

    expect([...extractGroupedRefreshProposals(stdout, ["a", "b"]).keys()]).toEqual(["a"]);
  });

  it("omits a page whose section is missing", () => {
    const stdout = grouped(["a", "b"], [section("a", "{}")]);

    expect([...extractGroupedRefreshProposals(stdout, ["a", "b"]).keys()]).toEqual(["a"]);
  });

  it("returns nothing when the response is one undelimited blob", () => {
    // The whole point of the contract. A batch that comes back unseparated must
    // degrade to per-page refreshes, never attribute one page's edits to another.
    const stdout = 'Both pages look fine. {"disposition":"unchanged"}';

    expect(extractGroupedRefreshProposals(stdout, ["a", "b"]).size).toBe(0);
  });

  it("survives a corrupt manifest", () => {
    const stdout = ["```json", "{not json", "```", section("a", "{}")].join("\n");

    expect(extractGroupedRefreshProposals(stdout, ["a"]).size).toBe(0);
  });

  it("does not let a slug's punctuation act as a pattern", () => {
    // Slugs reach this as a regex fragment; an unescaped `.` would match any
    // character and could pull in a neighbouring section.
    const stdout = grouped(["a.b"], [section("a.b", '{"disposition":"unchanged"}')]);

    expect(extractGroupedRefreshProposals(stdout, ["axb"]).size).toBe(0);
    expect(extractGroupedRefreshProposals(stdout, ["a.b"]).size).toBe(1);
  });
});
