import { describe, expect, it } from "vitest";
import { isBarrel, rankLoadBearing } from "./god-nodes";
import type { ImportEdge } from "./imports";

const e = (from: string, to: string, weight = 1): ImportEdge => ({ from, to, weight });

describe("rankLoadBearing", () => {
  it("ranks a clear hub first and isolated files last", () => {
    // a..e all import the hub; `iso` imports nothing and is imported by nothing.
    const nodes = ["src/hub.ts", "src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/iso.ts"];
    const edges = ["a", "b", "c", "d"].map((x) => e(`src/${x}.ts`, "src/hub.ts"));
    const ranked = rankLoadBearing(nodes, edges, { limit: 10 });
    expect(ranked[0].file).toBe("src/hub.ts");
    expect(ranked[0].inDegree).toBe(4);
    expect(ranked.at(-1)).toEqual({ file: "src/iso.ts", inDegree: 0, outDegree: 0, degree: 0 });
  });

  it("breaks degree ties by fan-in, then file path", () => {
    // `imported` has in=2,out=0; `importer` has in=0,out=2 — equal degree, fan-in wins.
    const nodes = ["src/imported.ts", "src/importer.ts", "p.ts", "q.ts", "x.ts", "y.ts"];
    const edges = [
      e("p.ts", "src/imported.ts"),
      e("q.ts", "src/imported.ts"),
      e("src/importer.ts", "x.ts"),
      e("src/importer.ts", "y.ts"),
    ];
    const ranked = rankLoadBearing(nodes, edges, { limit: 2 });
    expect(ranked.map((g) => g.file)).toEqual(["src/imported.ts", "src/importer.ts"]);
  });

  it("excludes barrel/index files from the ranking and from neighbours' degree", () => {
    // The barrel is imported by many (would top the chart) and re-exports `real`.
    const nodes = ["src/index.ts", "pkg/__init__.py", "src/real.ts", "a.ts", "b.ts"];
    const edges = [
      e("a.ts", "src/index.ts"),
      e("b.ts", "src/index.ts"),
      e("src/index.ts", "src/real.ts"), // barrel re-exports real — must not give real in-degree
    ];
    const ranked = rankLoadBearing(nodes, edges, { limit: 10 });
    expect(ranked.some((g) => isBarrel(g.file))).toBe(false);
    // `real` was only "imported" by the barrel, so the noise drop leaves it at degree 0.
    expect(ranked.find((g) => g.file === "src/real.ts")?.degree).toBe(0);
  });

  it("honours custom exclude patterns", () => {
    const nodes = ["src/generated/api.ts", "src/core.ts", "u.ts", "v.ts"];
    const edges = [
      e("u.ts", "src/generated/api.ts"),
      e("v.ts", "src/generated/api.ts"),
      e("u.ts", "src/core.ts"),
    ];
    const ranked = rankLoadBearing(nodes, edges, { exclude: [/\/generated\//] });
    expect(ranked.some((g) => g.file.includes("/generated/"))).toBe(false);
    expect(ranked[0].file).toBe("src/core.ts");
  });

  it("respects the limit and is deterministic", () => {
    const nodes = ["h.ts", "a.ts", "b.ts", "c.ts"];
    const edges = [e("a.ts", "h.ts"), e("b.ts", "h.ts"), e("c.ts", "h.ts")];
    const top1 = rankLoadBearing(nodes, edges, { limit: 1 });
    expect(top1).toHaveLength(1);
    expect(top1[0].file).toBe("h.ts");
    expect(rankLoadBearing(nodes, edges)).toEqual(rankLoadBearing(nodes, edges));
  });
});
