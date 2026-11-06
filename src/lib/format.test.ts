import { describe, expect, it } from "vitest";
import { ageMs, formatAge, formatCount, formatDuration, formatTokens, pct, plural } from "./format";
import { describeRunLiveness, RUN_HEARTBEAT_MS } from "@/lib/runs/run-model";

describe("format", () => {
  it("counts with the right noun", () => {
    expect(formatCount(1, "Page")).toBe("1 Page");
    expect(formatCount(0, "Page")).toBe("0 Pages");
    expect(plural(2, "is", "are")).toBe("are");
  });

  it("reads a share of nothing as 0%, never NaN", () => {
    expect(pct(0, 0)).toBe("0%");
    expect(pct(1, 3)).toBe("33%");
  });

  it("names durations and ages in their largest units", () => {
    expect(formatDuration(65_000)).toBe("1m 5s");
    expect(formatDuration(3_725_000)).toBe("1h 2m");
    expect(formatAge(59_000)).toBe("59s");
    expect(formatAge(3_725_000)).toBe("1h 2m");
    expect(ageMs("not a date", 10)).toBe(0);
    expect(ageMs(undefined, 10)).toBe(0);
  });

  it("compacts token counts", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(12_345)).toBe("12k");
    expect(formatTokens(1_234)).toBe("1.2k");
  });
});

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
