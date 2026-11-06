import { mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildCodeGraphAreas,
  toArtifact,
  writeClustersArtifact,
} from "./area-clusters";
import { CLUSTERS_FILE, WIKI_DIR } from "@/lib/wiki/store/layout";
import { createFakeGit } from "@/test/fake-git";
import { scratchDir } from "@/test/scratch-dir";

// The bootstrap's own entry point: sources on disk, the tracked listing from
// the fake GitPort, the graph from the canonical acquisition Module (COD-197).
describe("buildCodeGraphAreas", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await scratchDir("cw-areas-");
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  async function partition(
    sources: Record<string, string>,
    options?: Parameters<typeof buildCodeGraphAreas>[0]["options"],
  ) {
    for (const [path, text] of Object.entries(sources)) {
      await mkdir(dirname(join(cwd, path)), { recursive: true });
      await writeFile(join(cwd, path), text, "utf8");
    }
    return buildCodeGraphAreas({
      cwd,
      git: createFakeGit({ headSha: "abc1234", dirtyFiles: [], files: Object.keys(sources) }),
      options,
    });
  }

  it("partitions a repository's sources into Areas along its import edges", async () => {
    const { areas, fileCount, godNodes, cycles } = await partition(
      {
        // Cluster 1: a-files import each other.
        "src/a/one.ts": `import { two } from "./two";\nimport { three } from "./three";`,
        "src/a/two.ts": `import { three } from "./three";`,
        "src/a/three.ts": `export const three = 3;`,
        // Cluster 2: b-files import each other, plus an external import (dropped).
        "src/b/one.ts": `import { two } from "./two";\nimport x from "react";`,
        "src/b/two.ts": `import { three } from "./three";`,
        "src/b/three.ts": `export const three = 3;`,
      },
      { minClusterSize: 3, maxAreas: 12 },
    );
    expect(fileCount).toBe(6);
    expect(cycles).toEqual([]); // the fixture imports are acyclic
    expect(areas).toHaveLength(2);
    for (const a of areas) {
      const dirs = new Set(a.files.map((f) => f.split("/")[1]));
      expect(dirs.size).toBe(1); // a-files together, b-files together
    }
    // The load-bearing ranking comes off the same graph: src/a/three.ts is
    // imported by both other a-files (fan-in 2), so it ranks first.
    expect(godNodes[0].file).toBe("src/a/three.ts");
    expect(godNodes[0].inDegree).toBe(2);
  });

  it("feeds modern TypeScript edges into Area and load-bearing consumers", async () => {
    const sources: Record<string, string> = {
      "src/entry.ts": `import "./service";`,
      "src/service.mts": "export const service = true;",
      "src/types.cts": "export type Config = { enabled: boolean };",
    };
    const { areas, fileCount, godNodes } = await partition(sources, {
      minClusterSize: 1,
      maxAreas: 12,
    });

    expect(fileCount).toBe(3);
    expect(godNodes.find((node) => node.file === "src/service.mts")).toMatchObject({
      inDegree: 1,
      degree: 1,
    });
    expect(areas.flatMap((area) => area.files)).toEqual(
      expect.arrayContaining(Object.keys(sources)),
    );
  });

  it("rejects a Go/Rust-style repository with no resolvable import edges", async () => {
    const { areas, fileCount, godNodes, cycles } = await partition({
      "cmd/main.go": "package main",
      "src/lib.rs": "package main",
    });
    expect(fileCount).toBe(2);
    expect(areas).toEqual([]);
    expect(godNodes.every((node) => node.inDegree === 0 && node.outDegree === 0)).toBe(true);
    expect(cycles).toEqual([]);
  });

  it("keeps a genuinely connected one-community graph", async () => {
    const { areas } = await partition(
      {
        "src/main.ts": `import "./service";`,
        "src/service.ts": `export const service = true;`,
      },
      { minClusterSize: 1, maxAreas: 1 },
    );
    expect(areas).toHaveLength(1);
    expect(areas[0].files).toEqual(["src/main.ts", "src/service.ts"]);
  });
});

describe("clusters artifact", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await scratchDir("cw-clusters-");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("round-trips through .codewiki/.clusters.json", async () => {
    const areas = [{ id: 0, files: ["src/a.ts", "src/b.ts"] }];
    const when = new Date("2026-06-23T00:00:00.000Z");
    const artifact = toArtifact(areas, 2, when);
    await writeClustersArtifact(join(dir, WIKI_DIR), artifact);

    const onDisk = JSON.parse(
      await readFile(join(dir, ".codewiki", CLUSTERS_FILE), "utf8"),
    );
    expect(onDisk.version).toBe(1);
    expect(onDisk.generatedAt).toBe("2026-06-23T00:00:00.000Z");
    expect(onDisk.areas).toEqual(areas);
  });
});
