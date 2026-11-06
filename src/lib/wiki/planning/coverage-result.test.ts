import { describe, expect, it } from "vitest";
import { computeCoveragePlanResult } from "./coverage-result";
import type { CoverageReport, FileCoverage, CoverageTier } from "@/lib/wiki/coverage/coverage";
import type { CoverageScope } from "./outline-state";

/**
 * COD-73: the actual post-generation delta, recomputed from live Coverage. These
 * pin the honesty cases the issue enumerates — full success, partial failure,
 * zero impact, overlapping references (handled by tier recompute), and a changed
 * File universe.
 */

const file = (path: string, tier: CoverageTier): FileCoverage => ({
  path,
  tier,
  documentedBy: [],
  area: null,
});

function report(files: FileCoverage[], overrides: Partial<CoverageReport["totals"]> = {}): CoverageReport {
  const documented = files.filter((f) => f.tier === "documented").length;
  const mapped = files.filter((f) => f.tier === "mapped").length;
  const unmapped = files.filter((f) => f.tier === "unmapped").length;
  return {
    totals: { files: files.length, documented, mapped, unmapped, ...overrides },
    areas: [],
    files,
    gaps: [],
  };
}

const scope = (targetFiles: string[], documented: number, files: number): CoverageScope => ({
  targetFiles,
  targetTiers: Object.fromEntries(targetFiles.map((f) => [f, "unmapped" as const])),
  baseline: { files, documented, mapped: 0, unmapped: targetFiles.length },
  limit: targetFiles.length,
  capturedAt: "2026-07-11T00:00:00.000Z",
});

describe("computeCoveragePlanResult", () => {
  it("counts every target that became documented as closed (full success)", () => {
    const s = scope(["src/a.ts", "src/b.ts"], 3, 5);
    const r = report([
      file("src/a.ts", "documented"),
      file("src/b.ts", "documented"),
      file("src/c.ts", "documented"),
      file("src/d.ts", "mapped"),
      file("src/e.ts", "unmapped"),
    ]);
    const result = computeCoveragePlanResult(s, r);

    expect(result.closed).toEqual(["src/a.ts", "src/b.ts"]);
    expect(result.remaining).toEqual([]);
    expect(result.before).toBe(3);
    expect(result.after).toBe(3); // total documented in the fresh report
    expect(result.universeChanged).toBe(false);
  });

  it("leaves targets whose page failed in remaining (partial failure)", () => {
    const s = scope(["src/a.ts", "src/b.ts"], 1, 3);
    // a.ts got documented; b.ts's page failed → still unmapped.
    const r = report([
      file("src/a.ts", "documented"),
      file("src/b.ts", "unmapped"),
      file("src/c.ts", "documented"),
    ]);
    const result = computeCoveragePlanResult(s, r);

    expect(result.closed).toEqual(["src/a.ts"]);
    expect(result.remaining).toEqual(["src/b.ts"]);
  });

  it("reports zero closed when generated pages documented none of the targets", () => {
    const s = scope(["src/a.ts", "src/b.ts"], 2, 4);
    const r = report([
      file("src/a.ts", "mapped"),
      file("src/b.ts", "unmapped"),
      file("src/x.ts", "documented"),
      file("src/y.ts", "documented"),
    ]);
    const result = computeCoveragePlanResult(s, r);

    expect(result.closed).toEqual([]);
    expect(result.remaining).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("does not double-count a target documented by overlapping page references", () => {
    // Tier recompute already dedups: a.ts is documented regardless of how many
    // pages cite it, so it appears once in closed.
    const s = scope(["src/a.ts"], 0, 2);
    const r = report([file("src/a.ts", "documented"), file("src/b.ts", "unmapped")]);
    const result = computeCoveragePlanResult(s, r);

    expect(result.closed).toEqual(["src/a.ts"]);
    expect(result.closed).toHaveLength(1);
  });

  it("surfaces targets that left the File universe as vanished, not closed", () => {
    const s = scope(["src/a.ts", "src/gone.ts"], 1, 3);
    // gone.ts was deleted during the run → absent from the fresh report.
    const r = report([file("src/a.ts", "documented"), file("src/b.ts", "unmapped")]);
    const result = computeCoveragePlanResult(s, r);

    expect(result.closed).toEqual(["src/a.ts"]);
    expect(result.vanished).toEqual(["src/gone.ts"]);
    expect(result.remaining).toEqual([]);
  });

  it("flags a changed File universe when the denominator moved", () => {
    const s = scope(["src/a.ts"], 1, 5); // baseline universe = 5 files
    const r = report([
      file("src/a.ts", "documented"),
      file("src/b.ts", "unmapped"),
      file("src/c.ts", "unmapped"),
    ]); // now 3 files
    const result = computeCoveragePlanResult(s, r);

    expect(result.baselineFiles).toBe(5);
    expect(result.currentFiles).toBe(3);
    expect(result.universeChanged).toBe(true);
  });
});
