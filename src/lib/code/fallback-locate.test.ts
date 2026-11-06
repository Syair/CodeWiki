/**
 * The shared symbol locator: tree-sitter wherever it can parse the file, the
 * regex fallback for the file types it cannot (COD-45).
 */

import { describe, expect, it } from "vitest";
import { locateSymbolLine } from "./fallback-locate";

describe("locateSymbolLine (COD-45: tree-sitter-first, regex fallback)", () => {
  it("uses tree-sitter for a parseable file", async () => {
    const body = "// export function login() {}\n\nexport function login() {\n  return true;\n}\n";
    // The comment contains a regex-shaped decoy; tree-sitter finds line 3.
    expect(await locateSymbolLine(body, "src/a.ts", "login")).toBe(3);
  });

  it("falls back to the regex for an unsupported language", async () => {
    // Ruby isn't a tree-sitter grammar here; the regex finds `def login`.
    const body = "class Session\n  def login\n  end\nend\n";
    expect(await locateSymbolLine(body, "lib/session.rb", "login")).toBe(2);
  });

  it("returns null when the symbol is nowhere to be found", async () => {
    const body = "export function login() {}\n";
    expect(await locateSymbolLine(body, "src/a.ts", "logout")).toBeNull();
  });
});
