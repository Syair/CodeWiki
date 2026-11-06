import { describe, expect, it } from "vitest";
import { contentHash } from "./hash";

/**
 * A capture-time hash and a check-time hash must agree whenever only line
 * endings or trailing whitespace differ (ADR-0002), and disagree for any
 * change a reader would call a code change.
 */
describe("contentHash", () => {
  it("returns 16 hex characters", () => {
    expect(contentHash("hello")).toMatch(/^[0-9a-f]{16}$/);
  });

  it("is identical across line-ending and trailing-whitespace variants", () => {
    const unix = contentHash("function f() {\n  return 1;\n}");
    const windows = contentHash("function f() {\r\n  return 1;\r\n}");
    const trailing = contentHash("function f() {  \n  return 1;\t\n}\n");
    expect(windows).toBe(unix);
    expect(trailing).toBe(unix);
  });

  it("ignores blank lines around the whole text", () => {
    expect(contentHash("\n\nfoo\n\n")).toBe(contentHash("foo"));
  });

  it("keeps leading indentation significant", () => {
    expect(contentHash("if x:\n    return 1")).not.toBe(contentHash("if x:\nreturn 1"));
  });

  it("changes when content changes", () => {
    expect(contentHash("return 1")).not.toBe(contentHash("return 2"));
  });
});
