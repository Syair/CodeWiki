import { describe, expect, it } from "vitest";

import type { ChangedFile, ReviewCandidate } from "@/lib/review/types";
import { inDiff, pairArms, scoreDiscovery, summarizeArm } from "./review-eval";

function candidate(key: string, sources: ReviewCandidate["sources"] = ["import"]): ReviewCandidate {
  const [path, symbol] = key.split("#");
  return {
    id: key,
    unit: { path, symbol: symbol ?? null, lines: null, key },
    sources,
    triggers: [],
    evidence: [],
    order: { sources: sources.length, fanOut: 1, granularity: symbol ? "symbol" : "file", test: false },
  };
}

const changes: ChangedFile[] = [
  { path: "src/a.ts", oldPath: null, status: "modified", symbols: { changed: ["Modal"], added: [], removed: [] }, unanalyzed: [] },
  { path: "src/b.yaml", oldPath: null, status: "modified", symbols: null, unanalyzed: [] },
];

describe("review-eval", () => {
  it("does not count a gold location inside a declaration the diff changed", () => {
    expect(inDiff({ path: "src/a.ts", symbol: "Modal" }, changes)).toBe(true);
    expect(inDiff({ path: "src/a.ts", symbol: "other" }, changes)).toBe(false);
    expect(inDiff({ path: "src/b.yaml", symbol: "key" }, changes)).toBe(true);
    expect(inDiff({ path: "src/c.ts", symbol: "x" }, changes)).toBe(false);
  });

  it("ranks exact hits by bare name and never credits a same-file neighbour", () => {
    const score = scoreDiscovery(
      "all",
      { changes, candidates: [candidate("src/c.ts#other"), candidate("src/c.ts#Obj.target", ["shared-page"]), candidate("src/a.ts#Modal")] },
      { id: "R", locations: [{ path: "src/c.ts", symbol: "target" }, { path: "src/c.ts", symbol: "missing" }, { path: "src/a.ts", symbol: "Modal" }] },
      1,
    );
    expect(score.locations.map((l) => [l.rank, l.inDiff])).toEqual([
      [2, false],
      [null, false],
      [3, true],
    ]);
    expect(score.locations[0].sources).toEqual(["shared-page"]);
    expect([score.countable, score.found, score.foundAtK]).toEqual([2, 1, 0]);
  });

  it("pools arms and pairs them by case", () => {
    const gold = { id: "R1", locations: [{ path: "src/c.ts", symbol: "t" }] };
    const withPage = scoreDiscovery("all", { changes, candidates: [candidate("src/c.ts#t", ["shared-page"])] }, gold);
    const without = scoreDiscovery("no-shared-page", { changes, candidates: [] }, gold);
    expect(summarizeArm([withPage])).toMatchObject({ found: 1, countable: 1, candidates: { min: 1, median: 1, max: 1 } });
    expect(pairArms([withPage], [without])).toEqual([{ id: "R1", foundDelta: 1, foundAtKDelta: 1, candidatesDelta: 1 }]);
  });
});
