import { describe, expect, it } from "vitest";
import * as legacy from "./page";
import * as canonical from "@/app/(app)/p/[projectId]/wiki/models/page";
import { setupReturn } from "@/lib/wiki/placement/setup-return";

describe("Model setup at runtime", () => {
  it("resolves both reader trees on the running machine", () => {
    expect(legacy.dynamic).toBe("force-dynamic");
    expect(canonical.dynamic).toBe("force-dynamic");
  });

  it("keeps the initiating task, excluding external and unrelated URLs", () => {
    const url = "/wiki/plan?scope=coverage#start";
    expect(setupReturn(url)).toBe(url);
    expect(setupReturn("/w/w1/ask")).toBe("/w/w1/ask");
    for (const unsafe of ["https://example.com", "//example.com", "/\\example.com", "/api/agents", "/wiki/models", [url]]) {
      expect(setupReturn(unsafe)).toBeNull();
    }
  });
});
