import { describe, it, expect } from "vitest";
import { shouldCategorize, DEFAULT_TARGET_ROOT_COUNT } from "./categories";

describe("shouldCategorize (size gate)", () => {
  it("stays flat at or below the target root count", () => {
    expect(shouldCategorize(DEFAULT_TARGET_ROOT_COUNT)).toBe(false);
    expect(shouldCategorize(3)).toBe(false);
  });
  it("engages once Areas would sprawl past the target", () => {
    expect(shouldCategorize(DEFAULT_TARGET_ROOT_COUNT + 1)).toBe(true);
    expect(shouldCategorize(25)).toBe(true);
  });
});
