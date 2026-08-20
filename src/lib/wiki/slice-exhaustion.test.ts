import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlanningSlice } from "./planning-slices";
import {
  countCurrentExhaustedSlices,
  filterExhaustedSlices,
  readSliceExhaustion,
  recordExhaustedSlices,
  refreshSliceExhaustion,
  type ExhaustedSliceEntry,
} from "./slice-exhaustion";

const slice = (id: string, path: string): PlanningSlice => ({
  id,
  kind: "area",
  seedGaps: [path],
  contextFiles: [],
  edges: [],
  areaIds: [id],
  areaTitles: [id],
  nearbyPages: [],
  priority: { uniqueGaps: 1, degree: 1, areaCount: 1 },
});

describe("slice exhaustion", () => {
  let wikiDir: string;

  beforeEach(async () => {
    wikiDir = await mkdtemp(join(tmpdir(), "codewiki-slice-exhaustion-"));
  });

  afterEach(async () => {
    await rm(wikiDir, { recursive: true, force: true });
  });

  it("records only successful no-yield scouts and filters unchanged evidence", async () => {
    const first = slice("area:first", "src/first.ts");
    const second = slice("area:second", "src/second.ts");
    await recordExhaustedSlices({
      wikiDir,
      scouts: [
        { sliceId: first.id, evidenceHash: "hash-first" },
        { sliceId: second.id, evidenceHash: "hash-second" },
      ],
      survivingSliceIds: [second.id],
      now: "2026-08-20T00:00:00.000Z",
    });

    const store = await readSliceExhaustion(wikiDir);
    expect(store.entries).toEqual([
      {
        sliceId: first.id,
        evidenceHash: "hash-first",
        exhaustedAt: "2026-08-20T00:00:00.000Z",
      },
    ] satisfies ExhaustedSliceEntry[]);

    const hashes = new Map([[first.id, "hash-first"]]);
    expect(filterExhaustedSlices([first, second], store.entries, hashes)).toEqual([second]);
    expect(countCurrentExhaustedSlices(store.entries, hashes)).toBe(1);
  });

  it("revives and removes an entry when current evidence changes", async () => {
    const first = slice("area:first", "src/first.ts");
    await recordExhaustedSlices({
      wikiDir,
      scouts: [{ sliceId: first.id, evidenceHash: "old-hash" }],
      survivingSliceIds: [],
    });

    const refreshed = await refreshSliceExhaustion({
      wikiDir,
      slices: [first],
      evidenceHashFor: async () => "new-hash",
    });

    expect(refreshed.revivedSliceIds).toEqual([first.id]);
    expect(filterExhaustedSlices([first], refreshed.store.entries, refreshed.currentEvidenceHashes))
      .toEqual([first]);
    expect((await readSliceExhaustion(wikiDir)).entries).toEqual([]);
  });

  it("fails open when the artifact is malformed", async () => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(join(wikiDir, ".cache"), { recursive: true });
    await writeFile(join(wikiDir, ".cache", "slice-exhaustion.json"), "not-json", "utf8");
    expect((await readSliceExhaustion(wikiDir)).entries).toEqual([]);
  });
});
