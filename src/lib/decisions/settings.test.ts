import { describe, expect, it } from "vitest";
import { DecisionSettingsSchema, StoredDecisionSettingsSchema, DEFAULT_DECISION_SETTINGS, decisionsEnabled } from "./settings";

describe("feature-scoped decisions", () => {
  it.each([false, true])("migrates legacy enabled=%s without enabling either Planning task", (enabled) => {
    const migrated = StoredDecisionSettingsSchema.parse({ version: 1, enabled, mode: "active", provider: "typesafe", model: "jev-1.13.0" });
    expect(migrated.tasks).toEqual({ consolidation: enabled ? "active" : "off", frontierAlias: "off", scoutContext: "off" });
  });
  it("requires explicit modes for every task and rejects unknown tasks/models", () => {
    expect(DecisionSettingsSchema.safeParse({ ...DEFAULT_DECISION_SETTINGS, tasks: { consolidation: "off" } }).success).toBe(false);
    expect(DecisionSettingsSchema.safeParse({ ...DEFAULT_DECISION_SETTINGS, tasks: { ...DEFAULT_DECISION_SETTINGS.tasks, other: "active" } }).success).toBe(false);
    expect(StoredDecisionSettingsSchema.safeParse({ version: 1, enabled: true, mode: "active", provider: "unknown", model: "latest" }).success).toBe(false);
  });
  it("Planning can be enabled while Consolidate remains off", () => {
    expect(decisionsEnabled(DEFAULT_DECISION_SETTINGS)).toBe(false);
    expect(decisionsEnabled({ ...DEFAULT_DECISION_SETTINGS, tasks: { ...DEFAULT_DECISION_SETTINGS.tasks, frontierAlias: "shadow" } })).toBe(true);
  });
});
