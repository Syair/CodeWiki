import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "@/test/scratch-dir";
import { DEFAULT_IMPACT_LIMITS, type ImpactCoverage, type ImpactEvidence, type ImpactLimits, type ImpactTarget } from "./schema";
import { evidenceOf } from "./evidence";
import { fitDetail } from "./render";
import { ImpactSnapshot } from "./snapshot";
import { traverseImpact } from "./traverse";

const signal = new AbortController().signal;
const workspace = "fixtures";
const a: ImpactTarget = { kind: "file", memberId: "im_" + "a".repeat(64), projectId: null, path: "src/file.ts" };
const b: ImpactTarget = { kind: "file", memberId: "im_" + "b".repeat(64), projectId: null, path: "src/consumer.ts" };

describe("Workspace impact bounds", () => {
  it("counts omitted nodes and paths and terminates a cycle independently of input edge order", async () => {
    const common = { freshness: "observed", review: "derived", locations: [], tests: [] } as const;
    const initial = evidenceOf(workspace, { ...common, kind: "file-seed", to: a, locations: [], tests: [] });
    const direct = [{ target: a, evidence: [initial] }];
    const edges = [
      { evidence: evidenceOf(workspace, { ...common, kind: "http-observation", from: a, to: b, locations: [], tests: [] }, 1) },
      { evidence: evidenceOf(workspace, { ...common, kind: "http-observation", from: a, to: b, locations: [], tests: [] }, 2) },
      { evidence: evidenceOf(workspace, { ...common, kind: "http-observation", from: b, to: a, locations: [], tests: [] }) },
    ];
    const coverage: ImpactCoverage[] = [];
    const limits = { ...DEFAULT_IMPACT_LIMITS, paths: 2 };
    const graph = await traverseImpact(workspace, direct, edges, limits, signal, coverage);
    expect(graph.items).toEqual((await traverseImpact(workspace, direct, [...edges].reverse(), limits, signal, [])).items);
    expect(graph.items).toHaveLength(2);
    expect(graph.items[1].omittedPaths).toBe(1);
    expect(coverage).toContainEqual({ stage: "traversal", status: "truncated", code: "path-limit", count: 1 });
    expect((await traverseImpact(workspace, direct, edges, { ...limits, nodes: 1 }, signal, [])).omittedNodes).toBe(1);
    expect(graph.omitted).toEqual({ candidates: 0, evidence: 1, paths: 1 });
  });

  it("counts a repeated rejected path once, retaining distinct paths that share a final edge", async () => {
    const common = { freshness: "observed", review: "derived" } as const;
    const initial = [1, 2].map(n => evidenceOf(workspace, {
      ...common, kind: "file-seed", to: a, locations: [], tests: [],
    }, n));
    const direct = [initial[0], initial[0], initial[1]].map(entry => ({ target: a, evidence: [entry] }));
    const step = { evidence: evidenceOf(workspace, {
      ...common, kind: "http-observation", from: a, to: b, locations: [], tests: [],
    }) };
    const limited = (bounds: Partial<ImpactLimits>) =>
      traverseImpact(workspace, direct, [step], { ...DEFAULT_IMPACT_LIMITS, ...bounds }, signal, []);
    expect((await limited({ nodes: 0 })).omitted).toEqual({ candidates: 1, evidence: 2, paths: 2 });
    expect((await limited({ paths: 0 })).omitted).toEqual({ candidates: 1, evidence: 2, paths: 2 });
    expect((await limited({ depth: 0 })).omitted).toEqual({ candidates: 1, evidence: 1, paths: 2 });
  });

  it("fits a smaller evidence record after rejecting an oversized record and returns complete paths only", () => {
    const huge: ImpactEvidence = {
      id: "ie_" + "a".repeat(64), kind: "file-change", to: a, freshness: "observed", review: "none",
      locations: [], tests: [], symbols: { changed: Array.from({ length: 8 }, (_, index) => "x".repeat(200) + index), removed: [], added: [] },
    };
    const small: ImpactEvidence = { id: "ie_" + "b".repeat(64), kind: "file-seed", to: b,
      freshness: "observed", review: "none", locations: [], tests: [] };
    const payload = fitDetail({
      version: 1, workspaceId: workspace, analysisId: "ia_" + "1".repeat(64),
      evidence: [], paths: [], coverage: [], omittedEvidence: 0, omittedPaths: 0,
    }, new Map([[huge.id, huge], [small.id, small]]), new Set([huge.id, small.id]), [
      { itemId: "ii_" + "e".repeat(64), evidenceIds: [huge.id, small.id] },
    ], { ...DEFAULT_IMPACT_LIMITS, detailBytes: 1024 });
    expect(payload.evidence).toEqual([small]);
    expect(payload.paths).toEqual([]);
    expect(payload.omittedPaths).toBe(1);
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(1024);
  });

  it("keeps Windows-foldable source names distinct and hashes exact bytes once per scope", async ({ skip }) => {
    const dir = await scratchDir("codewiki-impact-paths-");
    try {
      const names = ["ClientK.ts", "Client\u212A.ts"];
      await writeFile(join(dir, names[0]), Buffer.from([0x80]));
      await writeFile(join(dir, names[1]), Buffer.from([0x81]));
      const entries = await readdir(dir);
      if (!names.every((name) => entries.includes(name))) return skip("The filesystem folds the two names into one entry.");
      const snapshot = new ImpactSnapshot(dir, { files: 2, entries: 2, bytes: 4 }, signal);
      const first = await snapshot.read(names[0]);
      const second = await snapshot.read(names[1]);
      expect(first.kind).toBe("ok");
      expect(second.kind).toBe("ok");
      expect(first).not.toEqual(second);
      await writeFile(join(dir, names[0]), Buffer.from([0x81]));
      expect(await snapshot.read(names[0])).toEqual(first);
      expect(await snapshot.read("unscanned.ts")).toEqual({ kind: "limit" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("omits an entire directory when its entries do not fit the inventory bound", async () => {
    const dir = await scratchDir("codewiki-impact-entries-");
    try {
      await mkdir(join(dir, "z"));
      await mkdir(join(dir, "a"));
      const snapshot = new ImpactSnapshot(dir, { files: 1, entries: 1, bytes: 8 }, signal);
      expect(await snapshot.list()).toEqual({ kind: "limit" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
