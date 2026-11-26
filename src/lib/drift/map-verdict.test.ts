import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Feature, MapEvidence } from "@/lib/wiki/feature-map/schema";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import { testFeature, testMap } from "@/test/feature-map";
import { fixedPlacement } from "@/test/fixed-placement";
import { scratchDir } from "@/test/scratch-dir";
import { captureMapEvidence, type SourceSnapshotReading } from "./map-evidence";
import { judgeFeatures, judgeMap } from "./map-verdict";
import { countVerdicts, featureEvidenceState } from "./map-verdict-model";

// Judging is deterministic: a spawned Agent would fail the test that checks none ran.
vi.mock("@/lib/agents/invoke", async (actual) => ({
  ...(await actual<typeof import("@/lib/agents/invoke")>()),
  invokeAgent: vi.fn(() => {
    throw new Error("The map verdict must not invoke an Agent.");
  }),
}));

const COMMIT = "0123456789ab";
const READING: SourceSnapshotReading = {
  commit: COMMIT,
  head: `${COMMIT}${"0".repeat(28)}`,
  cleanliness: null,
};
const NOW = new Date("2026-11-26T09:00:00.000Z");

const PLAN = `export function runBatch(pages: string[]): number {
  return pages.length;
}

export function cancelBatch(): void {}
`;

async function captured(cwd: string, reference: ReferenceAnchor): Promise<MapEvidence> {
  const result = await captureMapEvidence(cwd, reference, READING, NOW);
  if (!result.ok) throw new Error(result.refusal.message);
  return { reference, capture: result.capture };
}

function citing(name: string, evidence: MapEvidence[]): Feature {
  return { ...testFeature(name), evidence };
}

describe("the map verdict", () => {
  let cwd: string;
  const placement = fixedPlacement();

  beforeAll(async () => {
    cwd = await scratchDir("codewiki-map-verdict-");
  });

  beforeEach(async () => {
    await rm(join(cwd, "src"), { recursive: true, force: true });
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "plan.ts"), PLAN, "utf8");
    await writeFile(join(cwd, "src", "read.ts"), "export const read = 1;\n", "utf8");
  });

  afterAll(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("reads Fresh while the cited code matches its capture, whatever kind of Reference cites it", async () => {
    const feature = citing("plan", [
      await captured(cwd, { kind: "symbol", path: "src/plan.ts", symbol: "runBatch" }),
      await captured(cwd, { kind: "lines", path: "src/plan.ts", lines: [1, 3] }),
      await captured(cwd, { kind: "file", path: "src/read.ts" }),
    ]);
    const verdicts = await judgeFeatures([feature], { cwd, placement });
    expect(verdicts[feature.featureId]!.state).toBe("fresh");
    expect(verdicts[feature.featureId]!.evidence.map((entry) => entry.status)).toEqual(["fresh", "fresh", "fresh"]);
    expect(verdicts[feature.featureId]!.evidence[0]!.reason).toBe(`Matches the hash captured at commit ${COMMIT}.`);
  });

  it("reads Stale when the cited code changed since its capture, and names the commit it was captured at", async () => {
    const feature = citing("plan", [await captured(cwd, { kind: "symbol", path: "src/plan.ts", symbol: "runBatch" })]);
    await writeFile(join(cwd, "src", "plan.ts"), PLAN.replace("pages.length", "pages.length + 1"), "utf8");
    const verdict = (await judgeFeatures([feature], { cwd, placement }))[feature.featureId]!;
    expect(verdict.state).toBe("stale");
    expect(verdict.evidence[0]!.reason).toBe(`Changed since it was captured at commit ${COMMIT}.`);
  });

  it.each<[string, ReferenceAnchor, () => Promise<void>]>([
    ["its file is gone", { kind: "file", path: "src/read.ts" }, () => rm(join(cwd, "src", "read.ts"))],
    [
      "its symbol no longer resolves",
      { kind: "symbol", path: "src/plan.ts", symbol: "cancelBatch" },
      () => writeFile(join(cwd, "src", "plan.ts"), PLAN.replace("cancelBatch", "abortBatch"), "utf8"),
    ],
    [
      "its line range is past the end of the file",
      { kind: "lines", path: "src/plan.ts", lines: [4, 5] },
      () => writeFile(join(cwd, "src", "plan.ts"), "export const x = 1;\n", "utf8"),
    ],
  ])("reads Broken when %s", async (_name, reference, change) => {
    const feature = citing("plan", [await captured(cwd, reference)]);
    await change();
    const verdict = (await judgeFeatures([feature], { cwd, placement }))[feature.featureId]!;
    expect(verdict.state).toBe("broken");
  });

  it("never reads an uncaptured entry as Fresh, and keeps the reason it gives", async () => {
    const uncaptured = testFeature("read", { files: ["src/read.ts"] });
    const withReason = citing("why", [
      { reference: { kind: "file", path: "src/read.ts" }, capture: { state: "uncaptured", reason: "Recorded by hand." } },
    ]);
    const mixed = citing("mixed", [
      await captured(cwd, { kind: "file", path: "src/read.ts" }),
      { reference: { kind: "file", path: "src/plan.ts" }, capture: { state: "uncaptured" } },
    ]);
    const verdicts = await judgeFeatures([uncaptured, withReason, mixed], { cwd, placement });
    expect(verdicts[uncaptured.featureId]!.state).toBe("uncaptured");
    expect(verdicts[withReason.featureId]!.evidence[0]!.reason).toBe("Recorded by hand.");
    // One capture matches, and the other entry claims nothing: the Feature is not Fresh.
    expect(verdicts[mixed.featureId]!.state).toBe("unknown");
    expect(verdicts[mixed.featureId]!.evidence.map((entry) => entry.status)).toEqual(["fresh", "uncaptured"]);
  });

  it("does not compare a capture taken at a commit newer than this checkout", async () => {
    const feature = citing("plan", [await captured(cwd, { kind: "file", path: "src/read.ts" })]);
    await writeFile(join(cwd, "src", "read.ts"), "export const read = 2;\n", "utf8");
    const behind = fixedPlacement((value) => ({ class: "newer", full: value, line: "local" }));
    const verdict = (await judgeFeatures([feature], { cwd, placement: behind }))[feature.featureId]!;
    expect(verdict.state).toBe("unknown");
    expect(verdict.evidence[0]!.notCompared).toEqual({ cause: "checkout-behind", value: "evidence", commit: COMMIT });
  });

  it("judges each Feature on its own evidence: one going Stale leaves another Fresh", async () => {
    const plan = citing("plan", [await captured(cwd, { kind: "file", path: "src/plan.ts" })]);
    const read = citing("read", [await captured(cwd, { kind: "file", path: "src/read.ts" })]);
    await writeFile(join(cwd, "src", "plan.ts"), `${PLAN}// edited\n`, "utf8");
    const verdicts = await judgeMap(testMap([plan, read]), { cwd, placement });
    expect(verdicts[plan.featureId]!.state).toBe("stale");
    expect(verdicts[read.featureId]!.state).toBe("fresh");
  });

  it("places every capture's commit once for all the Features judged together", async () => {
    const place = vi.fn(placement.place);
    const features = [
      citing("a", [await captured(cwd, { kind: "file", path: "src/plan.ts" })]),
      citing("b", [await captured(cwd, { kind: "file", path: "src/read.ts" })]),
    ];
    await judgeFeatures(features, { cwd, placement: { ...placement, place } });
    expect(place).toHaveBeenCalledTimes(1);
    expect(place).toHaveBeenCalledWith([COMMIT]);
  });
});

describe("judging a whole map", () => {
  it("invokes no Agent", async () => {
    const { invokeAgent } = await import("@/lib/agents/invoke");
    const cwd = await scratchDir("codewiki-map-verdict-agent-");
    try {
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src", "plan.ts"), PLAN, "utf8");
      const feature = citing("plan", [await captured(cwd, { kind: "file", path: "src/plan.ts" })]);
      await judgeMap(testMap([feature, testFeature("read")]), { cwd, placement: fixedPlacement() });
      expect(invokeAgent).not.toHaveBeenCalled();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("featureEvidenceState", () => {
  it.each<[string[], string]>([
    [["fresh", "fresh"], "fresh"],
    [["fresh", "stale"], "stale"],
    [["stale", "broken", "unknown"], "broken"],
    [["fresh", "uncaptured"], "unknown"],
    [["uncaptured", "uncaptured"], "uncaptured"],
  ])("rolls %j up to %s", (statuses, state) => {
    expect(featureEvidenceState(statuses.map((status) => ({ status }) as never))).toBe(state);
  });
});

describe("countVerdicts", () => {
  it("counts the Features named, and skips one not judged", () => {
    const [a, b, c] = [testFeature("a"), testFeature("b"), testFeature("c")];
    const counts = countVerdicts([a.featureId, b.featureId, c.featureId], {
      [a.featureId]: { state: "stale", evidence: [] },
      [b.featureId]: { state: "stale", evidence: [] },
    });
    expect(counts).toEqual({ fresh: 0, unknown: 0, stale: 2, broken: 0, uncaptured: 0 });
  });
});
