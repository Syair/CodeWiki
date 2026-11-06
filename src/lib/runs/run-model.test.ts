import { describe, expect, it } from "vitest";
import { describeRunLiveness, RUN_HEARTBEAT_MS } from "./run-model";

describe("describeRunLiveness", () => {
  it("counts its thresholds in missed heartbeats", () => {
    expect(describeRunLiveness({ activityAgeMs: 0, heartbeatAgeMs: null }).label).toBe(
      "Waiting for heartbeat",
    );
    expect(describeRunLiveness({ activityAgeMs: 0, heartbeatAgeMs: 0 }).kind).toBe("active");
    expect(
      describeRunLiveness({ activityAgeMs: 2 * RUN_HEARTBEAT_MS, heartbeatAgeMs: 0 }).kind,
    ).toBe("quiet");
    expect(
      describeRunLiveness({ activityAgeMs: 0, heartbeatAgeMs: 6 * RUN_HEARTBEAT_MS }).kind,
    ).toBe("stalled");
  });
});
