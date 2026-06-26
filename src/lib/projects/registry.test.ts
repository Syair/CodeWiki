import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { samePath } from "./registry";

/**
 * `samePath` backs the ADR-0023 collision guard and migrate no-op check. These
 * exercise only the pure comparison helper — they never load or write the
 * registry, so the real `~/.codewiki/config.json` is untouched.
 */
describe("samePath (ADR-0023 wiki-dir comparison)", () => {
  it("treats an identical path as the same directory", () => {
    expect(samePath("/home/u/wiki", "/home/u/wiki")).toBe(true);
  });

  it("treats distinct directories as different", () => {
    expect(samePath("/home/u/wiki", "/home/u/other")).toBe(false);
  });

  it("normalizes `.` and `..` before comparing", () => {
    expect(samePath("/home/u/x/../wiki", "/home/u/wiki")).toBe(true);
    expect(samePath("/home/u/./wiki", join("/home/u", "wiki"))).toBe(true);
  });

  it("folds case to match the host filesystem's case sensitivity", () => {
    // Case-insensitive on Windows + default macOS, case-sensitive on Linux.
    // Asserting the platform contract catches a regression to a raw
    // case-sensitive `===` (which would miss a real collision on Win/macOS).
    const caseInsensitive =
      process.platform === "win32" || process.platform === "darwin";
    expect(samePath("/Home/U/Wiki", "/home/u/wiki")).toBe(caseInsensitive);
  });
});
