import { afterEach, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { legacyRegistryHome } from "@/test/legacy-registry";
import type { PlanningDecision } from "./planning-contract";

const decision = (key: string): PlanningDecision => ({
  key,
  title: key,
  type: "flow",
  reason: "defer",
  evidenceHash: "hash-" + key,
  createdAt: "2026-01-01T00:00:00.000Z",
});

describe("planning decision store", () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  it("keeps the decisions an old-format registry stored on the project record", async () => {
    const legacy = await legacyRegistryHome({
      planningDecisions: [decision("page-a"), { key: "broken" }],
    });
    cleanup = legacy.cleanup;
    const store = await import("./planning-decision-store");

    // The malformed entry is dropped rather than trusted; the valid one survives.
    expect(await store.getPlanningDecisions(legacy.projectDir)).toEqual([decision("page-a")]);
    await store.savePlanningDecision(legacy.projectDir, decision("page-b"));
    expect((await store.getPlanningDecisions(legacy.projectDir)).map((d) => d.key)).toEqual([
      "page-a",
      "page-b",
    ]);
    const record = JSON.parse(await readFile(legacy.configPath, "utf8")).projects[0];
    expect(record).not.toHaveProperty("planningDecisions");
  });

  it("removes and clears decisions", async () => {
    const legacy = await legacyRegistryHome({});
    cleanup = legacy.cleanup;
    const store = await import("./planning-decision-store");

    await store.savePlanningDecision(legacy.projectDir, decision("page-a"));
    await store.savePlanningDecision(legacy.projectDir, decision("page-b"));
    await store.removePlanningDecision(legacy.projectDir, "page-a");
    expect((await store.getPlanningDecisions(legacy.projectDir)).map((d) => d.key)).toEqual([
      "page-b",
    ]);
    await store.clearPlanningDecisions(legacy.projectDir);
    expect(await store.getPlanningDecisions(legacy.projectDir)).toEqual([]);
  });
});
