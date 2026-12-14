import { describe, expect, it } from "vitest";
import type { BodyHit } from "./body-search";
import { rankCandidates } from "./ranked-search";
import { indexPageCandidates, pageCandidates } from "./search-candidates";
import { packSearchIndex, unpackSearchIndex, type SearchEntry } from "./search-payload";

const ID = "01KVVYDKKCYH7BVQH2V7XA6S05";
const ENTRIES: SearchEntry[] = [
  { kind: "page", id: ID, slug: "auth-flow", title: "Auth flow", type: "flow", purpose: "How a visitor signs in." },
  { kind: "heading", id: ID, slug: "auth-flow", pageTitle: "Auth flow", heading: "Token refresh" },
  { kind: "reference", id: ID, slug: "auth-flow", pageTitle: "Auth flow", label: "src/auth.ts # refreshToken" },
];
const PROSE: BodyHit[] = [
  { id: ID, slug: "auth-flow", pageTitle: "Auth flow", heading: "Token refresh", passage: "A token is refreshed quietly.", missing: [] },
  { id: null, slug: "notes", pageTitle: "Notes", heading: null, passage: "Refreshed tokens are logged.", missing: [] },
];
const BUDGET = { recall: { feature: 5, "state-chart": 5, page: 5 }, limit: 10 };

describe("pageCandidates", () => {
  it("reuses metadata across queries without letting old passages or prose-only Pages leak into the next one", () => {
    const index = indexPageCandidates(ENTRIES);
    const base = pageCandidates(index, []);
    const first = pageCandidates(index, PROSE);
    const second = pageCandidates(index, [
      { ...PROSE[0]!, id: ID.toLowerCase(), heading: "New heading", passage: "Current passage" },
    ]);

    expect(second).toHaveLength(1);
    expect(second[0]!.parts.at(-1)?.target.url).toBe(`/wiki/auth-flow--${ID}?h=New+heading`);
    expect(second[0]!.parts[2]).toBe(base[0]!.parts[2]);
    expect(rankCandidates(second, "quietly", BUDGET)).toEqual([]);
    expect(first).toEqual(pageCandidates(ENTRIES, PROSE));
    expect(pageCandidates(index, [])).toEqual(base);
    expect(base[0]!.parts).toHaveLength(4);
  });

  it("preserves the first identity and adds the missing title just once for a truncated index", () => {
    const index = indexPageCandidates(ENTRIES.slice(1));
    const [page] = pageCandidates(index, [PROSE[0]!, { ...PROSE[0]!, heading: null }]);
    expect(page!.parts.map((part) => part.field)).toEqual(["title", "primary", "body", "body", "body"]);
    expect(pageCandidates(index, [])[0]!.parts).toHaveLength(2);
  });

  it("makes one candidate of a Page, whatever matched: its title, purpose, sections, cited code and text", () => {
    const candidates = pageCandidates(ENTRIES, PROSE);
    expect(candidates.map((candidate) => candidate.identity)).toEqual([`page:${ID}`, "page-slug:notes"]);
    expect(candidates[0]!.parts.map((part) => part.field)).toEqual(["title", "primary", "primary", "body", "body"]);
  });

  it("opens a Page at the section its best hit is in", () => {
    const [top] = rankCandidates(pageCandidates(ENTRIES, PROSE), "refreshed quietly", BUDGET);
    expect(top!.candidate.identity).toBe(`page:${ID}`);
    expect(top!.best.target).toEqual({
      url: `/wiki/auth-flow--${ID}?h=Token+refresh`,
      heading: "Token refresh",
      focus: null,
    });
  });

  it("carries a Page's purpose through the packed index", () => {
    const unpacked = unpackSearchIndex(packSearchIndex(ENTRIES));
    expect(unpacked[0]).toMatchObject({ kind: "page", purpose: "How a visitor signs in." });
  });
});
