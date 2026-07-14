import { describe, it, expect } from "vitest";
import { roleOf } from "./schema";

describe("roleOf (ADR-0032)", () => {
  it("returns the explicit role when present", () => {
    // An `overview`-typed page carrying an explicit role is NOT treated as an
    // Area — this is the seam that lets a Category page reuse the overview lens.
    expect(roleOf({ type: "overview", role: "category" })).toBe("category");
    expect(roleOf({ type: "overview", role: "content" })).toBe("content");
    expect(roleOf({ type: "module", role: "area" })).toBe("area");
  });

  it("infers area for a legacy overview so pre-role pages behave unchanged", () => {
    expect(roleOf({ type: "overview" })).toBe("area");
    expect(roleOf({ type: "overview", role: null })).toBe("area");
  });

  it("infers content for every other type", () => {
    expect(roleOf({ type: "flow" })).toBe("content");
    expect(roleOf({ type: "module" })).toBe("content");
    expect(roleOf({ type: "glossary" })).toBe("content");
  });
});
