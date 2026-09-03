import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  langForPath,
  grammarSearchPaths,
  _loadLanguageForTests,
  _resetTreeSitterRuntimeForTests,
  _setTreeSitterRuntimeForTests,
} from "./treesitter";

describe("langForPath", () => {
  it.each([
    ["src/a.ts", "typescript"],
    ["src/a.mts", "typescript"],
    ["src/a.cts", "typescript"],
    ["src/a.tsx", "tsx"],
    ["src/a.js", "javascript"],
    ["src/a.mjs", "javascript"],
    ["src/a.cjs", "javascript"],
    ["src/a.jsx", "javascript"],
    ["src/a.py", "python"],
    ["src/a.go", "go"],
    ["src/a.rs", "rust"],
    ["src/A.java", "java"],
  ] as const)("%s → %s", (path, lang) => {
    expect(langForPath(path)).toBe(lang);
  });

  it("returns null for unsupported extensions", () => {
    expect(langForPath("src/a.rb")).toBeNull();
    expect(langForPath("Makefile")).toBeNull();
    expect(langForPath("src/a.TS".toLowerCase())).toBe("typescript");
  });
});

describe("tree-sitter runtime memo rejection recovery", () => {
  afterEach(() => {
    _resetTreeSitterRuntimeForTests();
  });

  it("evicts a failed runtime init and shares each concurrent attempt", async () => {
    let initCalls = 0;
    const init = vi.fn(async () => {
      initCalls += 1;
      if (initCalls === 1) throw new Error("runtime unavailable");
    });
    const load = vi.fn(async () => ({} as never));
    _setTreeSitterRuntimeForTests({ init, load });

    const failed = await Promise.allSettled([
      _loadLanguageForTests("typescript"),
      _loadLanguageForTests("typescript"),
    ]);
    expect(failed.every((result) => result.status === "rejected")).toBe(true);
    expect(init).toHaveBeenCalledTimes(1);
    expect(load).not.toHaveBeenCalled();

    const [first, second] = await Promise.all([
      _loadLanguageForTests("typescript"),
      _loadLanguageForTests("typescript"),
    ]);

    expect(first).toBe(second);
    expect(init).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("evicts a failed language load while retaining the initialized runtime", async () => {
    let loadCalls = 0;
    const init = vi.fn(async () => {});
    const load = vi.fn(async () => {
      loadCalls += 1;
      if (loadCalls === 1) throw new Error("grammar unavailable");
      return {} as never;
    });
    _setTreeSitterRuntimeForTests({ init, load });

    await expect(_loadLanguageForTests("go")).rejects.toThrow(
      "grammar unavailable",
    );
    const [first, second] = await Promise.all([
      _loadLanguageForTests("go"),
      _loadLanguageForTests("go"),
    ]);

    expect(first).toBe(second);
    expect(init).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(2);
  });
});

/**
 * `scripts/build-mcp.mjs` vendors the grammars into `dist/node_modules`, shared
 * with the Next standalone server. The probe used to look only *inside* the
 * running module's directory, so `dist/mcp/server.mjs` — spawned by an external
 * agent with cwd set to the target repo — found none of its three candidates and
 * fell back to a path it knew was absent, taking down symbol resolution on the
 * one surface agents actually use.
 */
describe("grammarSearchPaths (where the published bundle looks for wasm)", () => {
  const rel = "tree-sitter-typescript/tree-sitter-typescript.wasm";
  const vendored = resolve("/pkg/dist", "node_modules", rel);

  it("reaches dist/node_modules from dist/mcp", () => {
    expect(grammarSearchPaths("/target/repo", "/pkg/dist/mcp", rel)).toContain(
      vendored,
    );
  });

  it("reaches dist/node_modules from dist", () => {
    expect(grammarSearchPaths("/target/repo", "/pkg/dist", rel)).toContain(vendored);
  });

  it("tries the target repo's cwd first, then the module's own homes", () => {
    const paths = grammarSearchPaths("/target/repo", "/pkg/dist/mcp", rel);
    expect(paths[0]).toBe(resolve("/target/repo", "node_modules", rel));
    expect(paths.indexOf(resolve("/pkg/dist/mcp", "node_modules", rel))).toBeLessThan(
      paths.indexOf(vendored),
    );
  });

  it("falls back to cwd alone when there is no import.meta.url", () => {
    expect(grammarSearchPaths("/target/repo", null, rel)).toEqual([
      resolve("/target/repo", "node_modules", rel),
    ]);
  });
});
