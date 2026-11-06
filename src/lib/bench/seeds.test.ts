import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadSeed, type Seeder } from "./seeds";
import type { BenchCase } from "./types";

const benchCase: BenchCase = {
  id: "flow-example",
  workflow: "flow",
  sets: ["blessed"],
  topic: "an example",
  gold: { references: { required: [], acceptable: [] } },
};
const seeder: Seeder = {
  key: "claude/opus/max",
  agentId: "claude",
  model: "opus",
  effort: "max",
  version: null,
  runs: 0,
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "codewiki-seeds-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("loadSeed", () => {
  it("starts an empty seed when the seeder has none yet", async () => {
    const seed = await loadSeed(join(dir, "missing.json"), benchCase, seeder);
    expect(seed).toEqual({ caseId: "flow-example", workflow: "flow", seeder, counts: {} });
  });

  it("returns the seeder's earlier counts", async () => {
    const path = join(dir, "seed.json");
    const earlier = { caseId: "flow-example", workflow: "flow", seeder: { ...seeder, runs: 3 }, counts: { "a.ts::f": 2 } };
    await writeFile(path, JSON.stringify(earlier), "utf8");
    expect(await loadSeed(path, benchCase, seeder)).toEqual(earlier);
  });

  it("refuses a corrupt seed rather than starting over and overwriting it", async () => {
    // A half-written file still holds every earlier run's counts; reading it
    // as new would let the next write destroy them.
    const path = join(dir, "seed.json");
    await writeFile(path, '{"caseId": "flow-example", "counts": {', "utf8");
    await expect(loadSeed(path, benchCase, seeder)).rejects.toThrow(/seed\.json/);
  });
});
