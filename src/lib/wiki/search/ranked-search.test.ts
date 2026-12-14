import { describe, expect, it } from "vitest";
import {
  compareRanked,
  matchCandidate,
  prepareRanking,
  queryTerms,
  rankCandidates,
  requiredCoverage,
  searchWords,
  type CandidateField,
  type CandidateKind,
  type RankBudget,
  type SearchCandidate,
} from "./ranked-search";

type Sample = SearchCandidate<string, null>;

const candidate = (kind: CandidateKind, identity: string, parts: [CandidateField, string][]): Sample => ({
  kind,
  identity,
  title: parts.find(([field]) => field === "title")?.[1] ?? identity,
  parts: parts.map(([field, text], index) => ({ field, text, target: `${identity}#${index}` })),
  data: null,
});

const BUDGET: RankBudget = { recall: { feature: 5, "state-chart": 5, page: 5 }, limit: 10 };

/**
 * The cross-type sample set: what a wiki about signing in holds, one of each
 * kind and a few of the same. The order each query lists them in is the rule;
 * change the rule and this fails until the order is updated on purpose.
 */
const SAMPLES: Sample[] = [
  candidate("feature", "feature:sign-in", [
    ["title", "Sign in"],
    ["primary", "Get into the app with a name and a password."],
    ["primary", "From the form to a session."],
    ["body", "Single sign-on."],
  ]),
  candidate("feature", "feature:sessions", [
    ["title", "Keep a session"],
    ["primary", "Stay signed in between visits."],
    ["primary", "Until the session expires."],
  ]),
  candidate("state-chart", "chart:P1 sign-in", [
    ["title", "Sign in to the app"],
    ["body", "Visitor"],
    ["primary", "The sign-in form is shown"],
    ["primary", "Submits the form · Both fields are filled · Button -> spinner"],
    ["primary", "The app rejects the credentials · An error appears above the form"],
  ]),
  candidate("page", "page:P1", [
    ["title", "Authentication"],
    ["primary", "How the app checks who a visitor is."],
    ["primary", "Password rules"],
    ["body", "src/auth.ts # login"],
    ["body", "Rejected credentials show an error above the form, and the password field is cleared."],
  ]),
  candidate("page", "page:P2", [
    ["title", "Release notes"],
    ["body", "This release turns the error that appears above the form red, among many small fixes."],
  ]),
];

const order = (query: string, budget = BUDGET) =>
  rankCandidates(SAMPLES, query, budget).map((ranked) => ranked.candidate.identity);

describe("the tokenizer", () => {
  it("folds case and splits on anything that is not a letter or a digit, the same for a query and a field", () => {
    expect(searchWords("Sign-in: the FORM, step 2")).toEqual(["sign", "in", "the", "form", "step", "2"]);
    expect(queryTerms("form  Form form")).toEqual(["form"]);
    expect(searchWords("登录 页面")).toEqual(["登录", "页面"]);
  });

  it("requires every term of a short query, and all but one of a longer one", () => {
    expect(requiredCoverage(["a"])).toBe(1);
    expect(requiredCoverage(["a", "b"])).toBe(2);
    expect(requiredCoverage(["a", "b", "c", "d"])).toBe(3);
  });

  it("keeps per-character folding for non-ASCII words and never matches across a separator", () => {
    expect(searchWords("ΣΟΣ İ/ID-123 登录页")).toEqual(["σοσ", "İ", "id", "123", "登录页"]);
    const item = candidate("page", "page:1", [["title", "Sign-in 登录页"]]);
    expect(matchCandidate(item, ["igni"])).toBeNull();
    expect(matchCandidate(item, ["gn in"])).toBeNull();
    expect(matchCandidate(item, ["登录"])?.signals.togetherSpan).toBe(0);
    expect(matchCandidate(item, ["gn", "in"])?.signals.togetherSpan).toBe(1);
  });

  it("retokenizes a reused part after an edit, even when its length stays the same", () => {
    const item = candidate("page", "page:1", [["alias", "Start"]]);
    expect(matchCandidate(item, ["start"])?.signals.completeMatch).toBe(true);
    item.parts[0]!.text = "Close";
    expect(matchCandidate(item, ["start"])).toBeNull();
    expect(matchCandidate(item, ["close"])?.signals.completeMatch).toBe(true);
  });
});

describe("one ranked list of Features, State charts and Pages", () => {
  it("narrows the full matching set before recall cuts, including results hidden by a kind filter", () => {
    const pool = [
      candidate("feature", "feature:A", [["title", "Sign"]]),
      candidate("page", "page:B", [["title", "Signal"]]),
      candidate("page", "page:C", [["title", "Signature"]]),
    ];
    const rank = prepareRanking(pool);
    const narrow = { recall: { page: 1, feature: 0, "state-chart": 0 }, limit: 1 };
    expect(rank(["s"], narrow).map((hit) => hit.candidate.identity)).toEqual(["page:B"]);
    expect(rank(["sign"], BUDGET)[0]?.candidate.identity).toBe("feature:A");
    expect(rank(["signat"], narrow)[0]?.candidate.identity).toBe("page:C");
    expect(rank(["sign"], BUDGET)).toEqual(rankCandidates(pool, "sign", BUDGET));
  });

  it("starts over when a third term relaxes coverage or a query is edited", () => {
    const rank = prepareRanking(SAMPLES);
    for (const query of ["password nowhere", "password nowhere form", "form", "form error", "FORM form", "sign in"]) {
      expect(rank(queryTerms(query), BUDGET)).toEqual(rankCandidates(SAMPLES, query, BUDGET));
    }
    expect(rank(["si", "in"], BUDGET)).toEqual(rankCandidates(SAMPLES, "si in", BUDGET));
  });

  it("finds the tightest repeated window and counts overlapping terms in a single word", () => {
    const item = candidate("page", "page:W", [["body", "a far from b near a b"]]);
    expect(matchCandidate(item, ["a", "b", "absent"])?.signals.togetherSpan).toBe(1);
    expect(matchCandidate(item, ["far", "ar"])?.signals.togetherSpan).toBe(0);
  });

  it("lists the sample set in the rule's order", () => {
    expect(order("sign in")).toEqual(["feature:sign-in", "chart:P1 sign-in", "feature:sessions"]);
    expect(order("error form")).toEqual(["chart:P1 sign-in", "page:P1", "page:P2"]);
    expect(order("password rules app")).toEqual(["page:P1", "feature:sign-in"]);
    expect(order("session")).toEqual(["feature:sessions", "feature:sign-in"]);
  });

  it("puts a Feature first on its full name", () => {
    expect(order("Sign in")[0]).toBe("feature:sign-in");
    expect(order("keep a session")[0]).toBe("feature:sessions");
  });

  it("ranks a Page that matches strongly above a Feature that matches weakly", () => {
    // The Page holds every term, two in a section; the Feature two of the three, in its goal.
    const ranked = order("password rules app");
    expect(ranked.indexOf("page:P1")).toBeLessThan(ranked.indexOf("feature:sign-in"));
  });

  it("ranks a chart whose transition names the action above a Page that mentions it in passing", () => {
    const ranked = order("error appears above the form");
    expect(ranked.indexOf("chart:P1 sign-in")).toBeLessThan(ranked.indexOf("page:P2"));
    // And the chart's hit leads to that transition.
    const chart = rankCandidates(SAMPLES, "error appears above the form", BUDGET).find(
      (ranked) => ranked.candidate.kind === "state-chart",
    );
    expect(chart?.best.text).toContain("An error appears above the form");
  });

  it("orders two candidates of different kinds with equal signals the same way every time", () => {
    const page = candidate("page", "page:Z", [["title", "Exports"]]);
    const feature = candidate("feature", "feature:A", [["title", "Exports"]]);
    const one = rankCandidates([page, feature], "exports", BUDGET).map((ranked) => ranked.candidate.identity);
    const other = rankCandidates([feature, page], "exports", BUDGET).map((ranked) => ranked.candidate.identity);
    expect(one).toEqual(["feature:A", "page:Z"]);
    expect(other).toEqual(one);
    // The tie is broken by the entity's id, never by its kind.
    const pageFirst = rankCandidates(
      [candidate("feature", "feature:Z", [["title", "Exports"]]), candidate("page", "page:A", [["title", "Exports"]])],
      "exports",
      BUDGET,
    ).map((ranked) => ranked.candidate.identity);
    expect(pageFirst).toEqual(["page:A", "feature:Z"]);
  });

  it("keeps the strong hits of every kind when one kind has many weak ones", () => {
    const weakPages = Array.from({ length: 40 }, (_, index) =>
      candidate("page", `page:W${String(index).padStart(2, "0")}`, [
        ["title", `Note ${index}`],
        ["body", "Somewhere far below, an export is mentioned."],
      ]),
    );
    const strongFeature = candidate("feature", "feature:export", [["title", "Export a wiki"]]);
    const strongChart = candidate("state-chart", "chart:P9 export", [["title", "Export the wiki"]]);
    const ranked = rankCandidates([...weakPages, strongFeature, strongChart], "export", {
      recall: { feature: 5, "state-chart": 5, page: 5 },
      limit: 8,
    }).map((hit) => hit.candidate.identity);

    expect(ranked.slice(0, 2).sort()).toEqual(["chart:P9 export", "feature:export"]);
    // The Pages' budget holds them to five of the eight places.
    expect(ranked.filter((identity) => identity.startsWith("page:"))).toHaveLength(5);
  });

  it("lists one entity once, by its identity", () => {
    const twice = [SAMPLES[0]!, { ...SAMPLES[0]!, parts: [{ field: "title" as const, text: "Other", target: "x" }] }];
    expect(rankCandidates(twice, "sign", BUDGET)).toHaveLength(1);
  });

  it("gives no kind a bonus: only the fields decide", () => {
    const asPage = candidate("page", "x:1", [["title", "Release"]]);
    const asChart = candidate("state-chart", "x:1", [["title", "Release"]]);
    expect(matchCandidate(asPage, ["release"])?.signals).toEqual(matchCandidate(asChart, ["release"])?.signals);
  });

  it("reads a missing field as empty, and leaves it out of every signal", () => {
    const titleOnly = candidate("page", "page:T", [["title", "Billing"]]);
    expect(matchCandidate(titleOnly, ["billing"])?.signals).toEqual({
      coverage: 1,
      completeMatch: true,
      titleCoverage: 1,
      primaryCoverage: 0,
      togetherCount: 1,
      togetherSpan: 0,
    });
  });

  it("prefers terms that sit close together in one part", () => {
    const close = candidate("page", "page:B", [["body", "the export button is grey"]]);
    const apart = candidate("page", "page:A", [["body", "the export of every page and later a button"]]);
    const [first, second] = [close, apart].map((sample) => matchCandidate(sample, ["export", "button"])!);
    expect(compareRanked(first!, second!)).toBeLessThan(0);
  });
});
