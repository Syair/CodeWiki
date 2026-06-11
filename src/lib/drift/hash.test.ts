import { describe, expect, it } from "vitest";
import { contentHash, normalizeForHash } from "./hash";

describe("normalizeForHash", () => {
  it("converts CRLF to LF", () => {
    expect(normalizeForHash("a\r\nb")).toBe("a\nb");
  });

  it("strips trailing spaces and tabs per line", () => {
    expect(normalizeForHash("a  \nb\t\nc")).toBe("a\nb\nc");
  });

  it("trims leading and trailing whitespace of the whole text", () => {
    expect(normalizeForHash("\n\nfoo\n\n")).toBe("foo");
  });

  it("preserves leading indentation within lines", () => {
    expect(normalizeForHash("if x:\n    return 1")).toBe("if x:\n    return 1");
  });
});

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

  it("changes when content changes", () => {
    expect(contentHash("return 1")).not.toBe(contentHash("return 2"));
  });
});
