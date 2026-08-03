import { describe, expect, it } from "vitest";
import {
  buildImportEdges,
  extractSpecifiers,
  isExcluded,
  resolveSpecifier,
} from "./imports";

describe("extractSpecifiers", () => {
  it("pulls static, re-export, require, and dynamic-import specifiers (TS)", async () => {
    const src = [
      `import { a } from "./a";`,
      `import b from "@/lib/b";`,
      `export { x } from "./x";`,
      `const c = require("c");`,
      `const d = await import("./dyn");`,
      `import type { T } from "../types";`,
    ].join("\n");
    const specs = await extractSpecifiers(src, "typescript");
    expect(new Set(specs)).toEqual(
      new Set(["./a", "@/lib/b", "./x", "c", "./dyn", "../types"]),
    );
  });

  it("pulls from-imports (Python), keeping relative dots", async () => {
    const src = ["from .foo import bar", "from ..pkg import baz", "import os"].join("\n");
    const specs = await extractSpecifiers(src, "python");
    expect(new Set(specs)).toEqual(new Set([".foo", "..pkg"]));
  });

  it("returns nothing for an unsupported language", async () => {
    expect(await extractSpecifiers("use std::collections;", "rust")).toEqual([]);
  });
});

describe("resolveSpecifier", () => {
  const files = new Set([
    "src/lib/a.ts",
    "src/lib/b/index.ts",
    "src/lib/c.ts",
    "pkg/mod/__init__.py",
    "pkg/mod/thing.py",
  ]);

  it("resolves relative imports against the importer dir", () => {
    expect(resolveSpecifier("src/lib/c.ts", "./a", files)).toBe("src/lib/a.ts");
  });

  it("resolves a directory import to its index file", () => {
    expect(resolveSpecifier("src/lib/c.ts", "./b", files)).toBe("src/lib/b/index.ts");
  });

  it("resolves the @/ alias to src/", () => {
    expect(resolveSpecifier("src/lib/c.ts", "@/lib/a", files)).toBe("src/lib/a.ts");
  });

  it("drops bare (external) specifiers", () => {
    expect(resolveSpecifier("src/lib/c.ts", "react", files)).toBeNull();
    expect(resolveSpecifier("src/lib/c.ts", "next/link", files)).toBeNull();
  });

  it("resolves Python relative imports including __init__", () => {
    expect(
      resolveSpecifier("pkg/mod/thing.py", ".", files, { kind: "py" }),
    ).toBe("pkg/mod/__init__.py");
  });
});

describe("isExcluded", () => {
  it("drops tests, configs, generated and vendored files", () => {
    expect(isExcluded("src/lib/wiki/read.test.ts")).toBe(true);
    expect(isExcluded("next.config.ts")).toBe(true);
    expect(isExcluded("node_modules/x/index.js")).toBe(true);
    expect(isExcluded(".next/server/page.js")).toBe(true);
    expect(isExcluded("src/lib/wiki/read.ts")).toBe(false);
  });
});

describe("buildImportEdges", () => {
  it("builds weighted intra-repo edges and skips excluded files", async () => {
    const sources: Record<string, string> = {
      "src/a.ts": `import { f } from "./b";\nimport { g } from "./b";\nimport React from "react";`,
      "src/b.ts": `export const f = 1;\nexport const g = 2;`,
      "src/a.test.ts": `import { a } from "./a";`, // excluded
    };
    const { nodes, edges } = await buildImportEdges(
      Object.keys(sources),
      async (p) => sources[p],
      {},
    );
    expect(nodes).toEqual(["src/a.ts", "src/b.ts"]); // test file excluded
    expect(edges).toEqual([{ from: "src/a.ts", to: "src/b.ts", weight: 2 }]);
  });

  it("reports honest indexing progress over only readable graph sources", async () => {
    const progress: Array<{ completed: number; total: number }> = [];
    await buildImportEdges(
      ["src/a.ts", "src/b.ts", "src/native.rs", "src/a.test.ts"],
      async () => "export {};",
      { onFileProgress: (event) => progress.push(event) },
    );

    expect(progress).toEqual([
      { completed: 0, total: 2 },
      { completed: 1, total: 2 },
      { completed: 2, total: 2 },
    ]);
  });
});
