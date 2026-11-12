import { describe, expect, it } from "vitest";
import { vendorOf } from "@/lib/code/dependencies/known-dependencies";
import {
  dependencyCasesSchema,
  meetsCriteria,
  poolDependencyScores,
  scoreDetection,
} from "./dependency-eval";

const service = (id: string) => ({ id, kind: "service" as const });
const cloud = (id: string) => ({ id, kind: "cloud" as const });
const database = (id: string) => ({ id, kind: "database" as const });

describe("scoreDetection", () => {
  it("splits detections into right, wrong and missed", () => {
    const score = scoreDetection(
      [service("stripe"), database("redis")],
      [service("stripe"), database("postgresql")],
      vendorOf,
    );
    expect(score).toEqual({
      truePositives: [service("stripe")],
      falsePositives: [database("redis")],
      falseNegatives: [database("postgresql")],
      vendorOnly: [],
    });
  });

  it("counts a generic vendor as neither right nor wrong when gold names its product", () => {
    const score = scoreDetection([cloud("aws")], [cloud("aws-s3")], vendorOf);
    expect(score.vendorOnly).toEqual(["aws"]);
    expect(score.falsePositives).toEqual([]);
    expect(score.falseNegatives).toEqual([cloud("aws-s3")]);
  });

  it("takes the vendor of a product the table does not list from gold", () => {
    const unlisted = { id: "azure-ai-document-intelligence", kind: "cloud" as const };
    expect(scoreDetection([cloud("azure")], [unlisted], vendorOf).falsePositives).toEqual([cloud("azure")]);
    const score = scoreDetection([cloud("azure")], [{ ...unlisted, vendor: "azure" }], vendorOf);
    expect(score.vendorOnly).toEqual(["azure"]);
    expect(score.falsePositives).toEqual([]);
    expect(score.falseNegatives).toEqual([unlisted]);
  });

  it("takes any spelling gold lists as an alias, once, and reports the gold id", () => {
    const gold = [{ ...service("google-sign-in"), aliases: ["google-oauth", "google-signin"] }];
    const score = scoreDetection([service("google-signin"), cloud("google-oauth")], gold, vendorOf);
    expect(score.truePositives).toEqual([service("google-sign-in")]);
    expect(score.falsePositives).toEqual([]);
    expect(score.falseNegatives).toEqual([]);
  });

  it("counts a spelling gold does not list as wrong, and its entry as missed", () => {
    const gold = [{ ...service("google-sign-in"), aliases: ["google-oauth"] }];
    const score = scoreDetection([service("google-login")], gold, vendorOf);
    expect(score.falsePositives).toEqual([service("google-login")]);
    expect(score.falseNegatives).toEqual([service("google-sign-in")]);
  });

  it("counts a generic vendor as wrong when gold has nothing of that vendor", () => {
    const score = scoreDetection([cloud("aws")], [service("stripe")], vendorOf);
    expect(score.falsePositives).toEqual([cloud("aws")]);
  });
});

describe("poolDependencyScores", () => {
  it("pools decisions across cases and by kind", () => {
    const pooled = poolDependencyScores([
      scoreDetection([service("stripe"), database("redis")], [service("stripe")], vendorOf),
      scoreDetection([database("postgresql")], [database("postgresql"), service("sentry")], vendorOf),
    ]);
    expect(pooled.tp).toBe(2);
    expect(pooled.precision).toBeCloseTo(2 / 3);
    expect(pooled.recall).toBeCloseTo(2 / 3);
    expect(pooled.byKind.database).toEqual({ tp: 1, fp: 1, fn: 0 });
    expect(pooled.byKind.service).toEqual({ tp: 1, fp: 0, fn: 1 });
  });

  it("reports no ratio where there is nothing to divide by", () => {
    const pooled = poolDependencyScores([scoreDetection([], [], vendorOf)]);
    expect(pooled.precision).toBeNull();
    expect(pooled.recall).toBeNull();
    expect(meetsCriteria(pooled, { precision: 0, recall: 0, registered: "2026-01-01" })).toBe(false);
  });
});

describe("meetsCriteria", () => {
  const pooled = poolDependencyScores([
    scoreDetection([service("stripe"), database("redis")], [service("stripe"), service("sentry")], vendorOf),
  ]);

  it("needs both thresholds", () => {
    expect(meetsCriteria(pooled, { precision: 0.5, recall: 0.5, registered: "x" })).toBe(true);
    expect(meetsCriteria(pooled, { precision: 0.6, recall: 0.5, registered: "x" })).toBe(false);
    expect(meetsCriteria(pooled, { precision: 0.5, recall: 0.6, registered: "x" })).toBe(false);
  });
});

describe("dependencyCasesSchema", () => {
  const base = { version: 1, criteria: null, cases: [] };

  it("accepts a file with no criteria registered yet", () => {
    expect(dependencyCasesSchema.parse(base).criteria).toBeNull();
  });

  it("requires a full sha and a known kind", () => {
    const one = {
      id: "sample",
      repository: "https://github.com/example/sample",
      sha: "0123456789abcdef0123456789abcdef01234567",
      languages: ["typescript"],
      annotator: "a person",
      gold: [{ id: "stripe", kind: "service" }],
    };
    expect(dependencyCasesSchema.safeParse({ ...base, cases: [one] }).success).toBe(true);
    expect(dependencyCasesSchema.safeParse({ ...base, cases: [{ ...one, sha: "0123abc" }] }).success).toBe(false);
    expect(
      dependencyCasesSchema.safeParse({ ...base, cases: [{ ...one, gold: [{ id: "x", kind: "library" }] }] }).success,
    ).toBe(false);
  });
});
