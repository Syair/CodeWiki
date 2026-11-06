import { describe, expect, it } from "vitest";
import {
  QUESTION_STOPWORDS,
  jaccard,
  matchByOverlap,
  overlapCoefficient,
  textTerms,
} from "./text-match";

describe("textTerms", () => {
  it("splits on non-ASCII-alphanumerics under `ascii`, keeping order and repeats", () => {
    expect(textTerms("Drift-detection: drift_hash v2", { split: "ascii" })).toEqual([
      "drift",
      "detection",
      "drift",
      "hash",
      "v2",
    ]);
  });

  it("keeps letters of any script and underscores under `word`", () => {
    expect(textTerms("Ünïcode save_page é", { split: "word", minLength: 2 })).toEqual([
      "ünïcode",
      "save_page",
    ]);
  });

  it("keeps punctuation inside a term under `whitespace`", () => {
    expect(textTerms("  Foo.bar(x)  BAZ ", { split: "whitespace" })).toEqual(["foo.bar(x)", "baz"]);
  });

  it("drops stop words before stemming, so a stemmed form is never mistaken for one", () => {
    expect(
      textTerms("Where does it process the invocations", {
        split: "word",
        stopwords: QUESTION_STOPWORDS,
        stem: true,
      }),
    ).toEqual(["process", "invocation"]);
  });

  it("folds case without shifting length, so U+0130 is left as it is", () => {
    expect(textTerms("İd", { split: "word" })).toEqual(["İd"]);
  });
});

describe("jaccard", () => {
  it("is |A∩B| / |A∪B| over distinct members, from sets or arrays", () => {
    expect(jaccard(["a", "b", "b"], new Set(["b", "c"]))).toBe(1 / 3);
  });

  it("is 0 for two empty sets", () => {
    expect(jaccard([], new Set())).toBe(0);
  });
});

describe("overlapCoefficient", () => {
  it("is |A∩B| / min(|A|,|B|), so a subset scores 1", () => {
    const a = new Set(["drift", "detection"]);
    const b = new Set(["drift", "detection", "module"]);
    expect(overlapCoefficient(a, b)).toBe(1);
  });

  it("is 0 when either side is empty", () => {
    expect(overlapCoefficient(new Set(), new Set(["x"]))).toBe(0);
  });
});

describe("matchByOverlap", () => {
  it("claims each existing group once, best overlap first; the rest are new or unclaimed", () => {
    const { matches, unclaimed } = matchByOverlap(
      [
        { id: "x", members: ["a", "b"] },
        { id: "y", members: ["c"] },
        { id: "z", members: ["q"] },
      ],
      [["a", "b", "c"], ["a", "b"], ["r"]],
    );
    expect(matches).toEqual([1, 0, null]);
    expect(unclaimed).toEqual([2]);
  });

  it("breaks equal scores on the existing id, then the proposed index", () => {
    const existing = [
      { id: "b", members: ["1", "2"] },
      { id: "a", members: ["1", "3"] },
    ];
    expect(matchByOverlap(existing, [["1"], ["1"]]).matches).toEqual([1, 0]);
  });

  it("prefers the pair sharing more members on equal scores under tieBreak `shared`", () => {
    // Both score 1/4 against the Area; only the second shares two members.
    const existing = [{ id: "area", members: ["1", "2", "3", "4"] }];
    const proposed = [["1"], ["1", "2", "5", "6", "7", "8"]];
    expect(matchByOverlap(existing, proposed).matches).toEqual([0, null]);
    expect(matchByOverlap(existing, proposed, { tieBreak: "shared" }).matches).toEqual([null, 0]);
  });
});
