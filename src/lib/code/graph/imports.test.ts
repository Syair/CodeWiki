import { describe, expect, it } from "vitest";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import {
  buildImportEdges,
  extractSpecifiers,
  IMPORT_GRAPH_POLICY_VERSION,
  MAX_IMPORT_CONCURRENCY,
  MAX_IMPORT_SOURCE_BYTES,
  loadModuleResolutionConfig,
  readImportSourceFile,
  isExcluded,
  isGraphNodePath,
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

  it("keeps nested imports in source order with duplicates and ignores nonliteral calls", async () => {
    const source = [
      'export const load = () => wrap(require("./a"), import("./b"));',
      'function inner() { return condition ? require("./a") : require(name); }',
      'export * from "./c";',
    ].join("\n");
    await expect(extractSpecifiers(source, "typescript")).resolves.toEqual(["./a", "./b", "./a", "./c"]);
    await expect(extractSpecifiers("def load():\n    import a\n    from .b import c\nimport a", "python"))
      .resolves.toEqual(["a", ".b", ".b.c", "a"]);
  });

  it("pulls from-imports (Python), keeping relative dots", async () => {
    const src = ["from .foo import bar", "from ..pkg import baz", "import os"].join("\n");
    const specs = await extractSpecifiers(src, "python");
    expect(new Set(specs)).toEqual(
      new Set([".foo", ".foo.bar", "..pkg", "..pkg.baz", "os"]),
    );
  });

  it.each([
    ["from . import sibling", [".", ".sibling"]],
    ["from .. import shared", ["..", "..shared"]],
    ["from . import value as alias", [".", ".value"]],
    ["from . import *", ["."]],
    [
      "from app.core import settings, Config",
      ["app.core", "app.core.settings", "app.core.Config"],
    ],
  ] as const)("keeps package semantics for %s", async (src, expected) => {
    await expect(extractSpecifiers(src, "python")).resolves.toEqual(expected);
  });

  it("pulls plain imports (Python), leaving external resolution to the file set", async () => {
    const src = [
      "import app.core.settings",
      "import app.cache.store as store",
      "import os",
      "import json",
    ].join("\n");
    const specs = await extractSpecifiers(src, "python");
    expect(new Set(specs)).toEqual(
      new Set(["app.core.settings", "app.cache.store", "os", "json"]),
    );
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

  it("resolves a relative import from a file at the repository root", () => {
    expect(resolveSpecifier("next.config.ts", "./src/lib/a", files)).toBe("src/lib/a.ts");
    expect(resolveSpecifier("next.config.ts", "../src/lib/a", files)).toBeNull();
  });

  it("resolves a directory import to its index file", () => {
    expect(resolveSpecifier("src/lib/c.ts", "./b", files)).toBe("src/lib/b/index.ts");
  });

  it.each([
    ["./modern", ["src/lib/modern.mts"], "src/lib/modern.mts"],
    ["./modern", ["src/lib/modern.cts"], "src/lib/modern.cts"],
    ["./modern", ["src/lib/modern/index.mts"], "src/lib/modern/index.mts"],
    ["./modern", ["src/lib/modern/index.cts"], "src/lib/modern/index.cts"],
  ] as const)("resolves modern TypeScript candidate %s", (specifier, candidates, expected) => {
    expect(resolveSpecifier("src/lib/c.ts", specifier, new Set(candidates))).toBe(expected);
  });

  it("resolves the @/ alias to src/", () => {
    expect(resolveSpecifier("src/lib/c.ts", "@/lib/a", files)).toBe("src/lib/a.ts");
  });

  it("drops bare (external) specifiers", () => {
    expect(resolveSpecifier("src/lib/c.ts", "react", files)).toBeNull();
    expect(resolveSpecifier("src/lib/c.ts", "next/link", files)).toBeNull();
  });

  it("resolves TypeScript paths/baseUrl with deterministic precedence", () => {
    const ts = new Set([
      "src/lib/a.ts",
      "src/exact/special.ts",
      "src/utils.ts",
      "src/fallback.ts",
    ]);
    expect(
      resolveSpecifier("src/app.ts", "@lib/a", ts, {
        paths: { "@lib/*": ["lib/*"] },
        baseUrl: "src",
      }),
    ).toBe("src/lib/a.ts");
    expect(
      resolveSpecifier("src/app.ts", "utils", ts, { baseUrl: "src" }),
    ).toBe("src/utils.ts");
    expect(
      resolveSpecifier("src/app.ts", "@/special", ts, {
        baseUrl: "src",
        paths: {
          "@/*": ["fallback/*"],
          "@/special": ["exact/special"],
        },
      }),
    ).toBe("src/exact/special.ts");
    // A paths miss still keeps the repository's historical @/ alias.
    expect(
      resolveSpecifier("src/app.ts", "@/fallback", ts, {
        paths: { "@lib/*": ["src/lib/*"] },
      }),
    ).toBe("src/fallback.ts");
  });

  it("rejects paths that escape the repository", () => {
    const files = new Set(["outside.ts", "src/ok.ts"]);
    expect(
      resolveSpecifier("src/app.ts", "@bad/thing", files, {
        baseUrl: "src",
        paths: { "@bad/*": ["../../outside/*"] },
      }),
    ).toBeNull();
    expect(
      resolveSpecifier("src/app.ts", "@abs/thing", files, {
        paths: { "@abs/*": ["/tmp/*"] },
      }),
    ).toBeNull();
  });

  it("loads JSONC tsconfig paths through a relative extends chain", async () => {
    const dir = await scratchDir("cw-module-config-");
    try {
      await writeFile(
        join(dir, "base.json"),
        '{\n  "compilerOptions": {\n    "baseUrl": "./src",\n    "paths": { "@core/*": ["core/*",], },\n  },\n}\n',
        "utf8",
      );
      await writeFile(
        join(dir, "tsconfig.json"),
        '{\n  // inherited module resolution\n  "extends": "./base.json",\n}\n',
        "utf8",
      );
      const config = await loadModuleResolutionConfig(dir);
      expect(config).toEqual({
        baseUrl: "src",
        paths: { "@core/*": ["core/*"] },
      });
      expect(
        resolveSpecifier("src/app.ts", "@core/service", new Set(["src/core/service.ts"]), config),
      ).toBe("src/core/service.ts");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps a root-relative baseUrl usable for bare imports", async () => {
    const dir = await scratchDir("cw-root-config-");
    try {
      await writeFile(
        join(dir, "jsconfig.json"),
        '{ "compilerOptions": { "baseUrl": "." } }',
        "utf8",
      );
      const config = await loadModuleResolutionConfig(dir);
      expect(config).toEqual({ baseUrl: "" });
      expect(resolveSpecifier("src/app.ts", "shared", new Set(["shared.ts"]), config)).toBe(
        "shared.ts",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves Python relative imports including __init__", () => {
    expect(
      resolveSpecifier("pkg/mod/thing.py", ".", files, { kind: "py" }),
    ).toBe("pkg/mod/__init__.py");
  });

  it("resolves Python dotted relative imports within and above the package", () => {
    const py = new Set([
      "backend/app/api/routes/reports.py",
      "backend/app/api/deps.py",
      "backend/app/cache/postgres/store.py",
      "backend/app/cache/__init__.py",
    ]);
    // one leading dot = the importer's own package
    expect(
      resolveSpecifier("backend/app/api/routes/reports.py", ".deps", py, { kind: "py" }),
    ).toBeNull(); // deps.py is one level up, not a sibling
    expect(
      resolveSpecifier("backend/app/api/deps.py", ".routes.reports", py, { kind: "py" }),
    ).toBe("backend/app/api/routes/reports.py");
    // each extra dot climbs one package level
    expect(
      resolveSpecifier(
        "backend/app/api/routes/reports.py",
        "...cache.postgres.store",
        py,
        { kind: "py" },
      ),
    ).toBe("backend/app/cache/postgres/store.py");
    // a dotted relative module can land on a package __init__
    expect(
      resolveSpecifier("backend/app/api/routes/reports.py", "...cache", py, { kind: "py" }),
    ).toBe("backend/app/cache/__init__.py");
  });

  it.each([
    {
      name: "one dot stays in the importer's package",
      importer: "backend/app/api/routes/reports.py",
      specifier: ".sibling",
      files: ["backend/app/api/routes/reports.py", "backend/app/api/routes/sibling.py"],
      expected: "backend/app/api/routes/sibling.py",
    },
    {
      name: "two dots climb to the parent package",
      importer: "backend/app/api/routes/reports.py",
      specifier: "..deps",
      files: ["backend/app/api/routes/reports.py", "backend/app/api/deps.py"],
      expected: "backend/app/api/deps.py",
    },
    {
      name: "bare from-dot resolves a namespace-package child",
      importer: "backend/app/api/routes/reports.py",
      specifier: ".sibling",
      files: ["backend/app/api/routes/reports.py", "backend/app/api/routes/sibling.py"],
      expected: "backend/app/api/routes/sibling.py",
    },
    {
      name: "bare from-dot package itself resolves its initializer",
      importer: "pkg/sub/mod.py",
      specifier: ".",
      files: ["pkg/sub/mod.py", "pkg/sub/__init__.py"],
      expected: "pkg/sub/__init__.py",
    },
    {
      name: "missing relative child does not fall back to the initializer",
      importer: "pkg/sub/mod.py",
      specifier: ".missing",
      files: ["pkg/sub/mod.py", "pkg/sub/__init__.py"],
      expected: null,
    },
    {
      name: "same-name module wins over package initializer",
      importer: "pkg/mod.py",
      specifier: ".feature",
      files: ["pkg/mod.py", "pkg/feature.py", "pkg/feature/__init__.py"],
      expected: "pkg/feature.py",
    },
    {
      name: "relative levels beyond the top-level package are ignored",
      importer: "pkg/mod.py",
      specifier: "..outside",
      files: ["pkg/mod.py", "outside.py"],
      expected: null,
    },
  ] as const)("$name", ({ importer, specifier, files, expected }) => {
    expect(resolveSpecifier(importer, specifier, new Set(files), { kind: "py" })).toBe(
      expected,
    );
  });

  it("resolves Python absolute modules at the repo root and under a source root", () => {
    const py = new Set([
      "app/config.py",
      "backend/app/core/settings.py",
      "backend/app/core/__init__.py",
    ]);
    // repo-root anchored
    expect(resolveSpecifier("app/main.py", "app.config", py, { kind: "py" })).toBe(
      "app/config.py",
    );
    // nested source root, found by unique suffix
    expect(
      resolveSpecifier("backend/app/main.py", "app.core.settings", py, { kind: "py" }),
    ).toBe("backend/app/core/settings.py");
    // external modules match nothing
    expect(resolveSpecifier("app/main.py", "fastapi", py, { kind: "py" })).toBeNull();
  });

  it.each([
    {
      name: "absolute package child",
      importer: "backend/app/main.py",
      specifier: "app.core.settings",
      files: ["backend/app/core/settings.py"],
      expected: "backend/app/core/settings.py",
    },
    {
      name: "absolute package initializer",
      importer: "backend/app/main.py",
      specifier: "app.core",
      files: ["backend/app/core/__init__.py"],
      expected: "backend/app/core/__init__.py",
    },
    {
      name: "single-segment absolute package",
      importer: "backend/main.py",
      specifier: "app",
      files: ["backend/app/__init__.py"],
      expected: "backend/app/__init__.py",
    },
    {
      name: "absolute package attribute uses its base candidate",
      importer: "backend/app/main.py",
      specifier: "app.core",
      files: ["backend/app/core/__init__.py"],
      expected: "backend/app/core/__init__.py",
    },
    {
      name: "missing absolute child does not fall back to the package",
      importer: "backend/app/main.py",
      specifier: "app.core.Config",
      files: ["backend/app/core/__init__.py", "backend/app/core.py"],
      expected: null,
    },
    {
      name: "missing absolute import does not fall back to a parent module",
      importer: "backend/app/main.py",
      specifier: "app.core.missing",
      files: ["backend/app/core.py", "backend/app/core/__init__.py"],
      expected: null,
    },
  ] as const)("resolves $name", ({ importer, specifier, files, expected }) => {
    expect(resolveSpecifier(importer, specifier, new Set(files), { kind: "py" })).toBe(
      expected,
    );
  });

  it("refuses an ambiguous Python suffix match instead of guessing", () => {
    const py = new Set(["backend/app/config.py", "worker/app/config.py"]);
    expect(
      resolveSpecifier("backend/app/main.py", "app.config", py, { kind: "py" }),
    ).toBeNull();
  });

  it("refuses a module/package match split across source roots", () => {
    const py = new Set(["backend/app.py", "worker/app/__init__.py"]);
    expect(resolveSpecifier("backend/main.py", "app", py, { kind: "py" })).toBeNull();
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

  it("drops Python test trees, test modules, and conftest fixtures", () => {
    expect(isExcluded("backend/tests/test_api.py")).toBe(true);
    expect(isExcluded("backend/test/helpers.py")).toBe(true);
    expect(isExcluded("backend/app/api/test_routes.py")).toBe(true);
    expect(isExcluded("backend/app/api/routes_test.py")).toBe(true);
    expect(isExcluded("backend/conftest.py")).toBe(true);
    // near-misses stay in the universe
    expect(isExcluded("backend/app/latest/report.py")).toBe(false);
    expect(isExcluded("backend/app/protest_parser.py")).toBe(false);
    expect(isExcluded("backend/app/attestation.py")).toBe(false);
  });

  it.each([
    { path: "pkg/server/handler_test.go", convention: "Go _test.go basename" },
    { path: "src/main_test.go", convention: "Go _test.go basename at root" },
    { path: "src/FooTest.java", convention: "Java *Test.java basename" },
    { path: "vendor/github.com/x/y.go", convention: "vendor path segment" },
    { path: "third_party/lib/a.py", convention: "third_party path segment" },
    { path: "api/v1/service.pb.go", convention: "protobuf-generated Go basename" },
    { path: "src/generated/api.gen.ts", convention: "generated path segment" },
    { path: "src/client.gen.ts", convention: "generated .gen. basename" },
    { path: "target/debug/build.rs", convention: "Rust target build output" },
    { path: "out/index.js", convention: "build output path segment" },
    { path: "gen/schema.ts", convention: "generated path segment" },
    { path: "web/static/jquery.min.js", convention: "minified JavaScript basename" },
    { path: "src/tests/fixture.rs", convention: "Rust tests path" },
  ] as const)("excludes $path ($convention) from the graph universe", ({ path }) => {
    expect(isExcluded(path)).toBe(true);
    expect(isGraphNodePath(path)).toBe(false);
  });

  it.each([
    "src/contest.go",
    "src/main_test.ts",
    "src/FooTest.ts",
    "src/foottest.java",
    "src/vendorized/client.go",
    "src/third_partyish/client.py",
    "src/targeted/parser.rs",
    "src/outcome.ts",
    "src/generated_data.ts",
    "src/generator.ts",
    "src/client.genesis.ts",
    "src/jquery.min.ts",
    "src/main.go",
  ] as const)("keeps near-miss/control %s in the graph universe", (path) => {
    expect(isExcluded(path)).toBe(false);
    expect(isGraphNodePath(path)).toBe(true);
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

  it("builds Python namespace/package and modern TypeScript edges from source fixtures", async () => {
    const sources: Record<string, string> = {
      "backend/app/api/routes/reports.py": [
        "from . import sibling",
        "from .. import deps",
        "from ...shared import value",
        "from app.core import settings",
        "import app",
      ].join("\n"),
      // No __init__.py in routes/: this is a namespace package fixture.
      "backend/app/api/routes/sibling.py": "exported = 1",
      "backend/app/api/deps.py": "",
      "backend/app/shared.py": "",
      "backend/app/__init__.py": "",
      "backend/app/core/settings.py": "",
      "pkg/sub/mod.py": "from . import exported",
      "pkg/sub/__init__.py": "exported = 1",
      "src/entry.ts": `import "./modern";\nimport "./directory";`,
      "src/modern.mts": "export const modern = true;",
      "src/directory/index.cts": "export const directory = true;",
    };
    const { nodes, edges } = await buildImportEdges(
      Object.keys(sources),
      async (p) => sources[p],
    );

    expect(nodes).toEqual(Object.keys(sources));
    expect(edges).toEqual([
      {
        from: "backend/app/api/routes/reports.py",
        to: "backend/app/api/routes/sibling.py",
        weight: 1,
      },
      {
        from: "backend/app/api/routes/reports.py",
        to: "backend/app/api/deps.py",
        weight: 1,
      },
      {
        from: "backend/app/api/routes/reports.py",
        to: "backend/app/shared.py",
        weight: 1,
      },
      {
        from: "backend/app/api/routes/reports.py",
        to: "backend/app/core/settings.py",
        weight: 1,
      },
      {
        from: "backend/app/api/routes/reports.py",
        to: "backend/app/__init__.py",
        weight: 1,
      },
      { from: "pkg/sub/mod.py", to: "pkg/sub/__init__.py", weight: 1 },
      { from: "src/entry.ts", to: "src/modern.mts", weight: 1 },
      { from: "src/entry.ts", to: "src/directory/index.cts", weight: 1 },
    ]);
  });

  it("overlaps bounded source reads up to the cap while preserving file order", async () => {
    const sources: Record<string, string> = {
      "src/a.ts": `import "./b";`,
      "src/b.ts": `import "./c";`,
      "src/c.ts": `import "./d";`,
      "src/d.ts": `export const d = 1;`,
      "src/e.ts": `export const e = 1;`,
    };
    const files = Object.keys(sources);
    let active = 0;
    let peak = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const progress: Array<{ completed: number; total: number }> = [];
    const resultPromise = buildImportEdges(
      files,
      async (path) => {
        active++;
        peak = Math.max(peak, active);
        if (peak >= 3) release();
        await gate;
        active--;
        return sources[path];
      },
      { concurrency: 3, onFileProgress: (event) => progress.push(event) },
    );
    const result = await resultPromise;

    expect(peak).toBe(3);
    expect(result.nodes).toEqual(files);
    expect(result.edges).toEqual([
      { from: "src/a.ts", to: "src/b.ts", weight: 1 },
      { from: "src/b.ts", to: "src/c.ts", weight: 1 },
      { from: "src/c.ts", to: "src/d.ts", weight: 1 },
    ]);
    expect(progress[0]).toEqual({ completed: 0, total: files.length });
    expect(progress.at(-1)).toEqual({ completed: files.length, total: files.length });
    expect(progress.slice(1).map((event) => event.completed)).toEqual([1, 2, 3, 4, 5]);

    let serialActive = 0;
    let serialPeak = 0;
    await buildImportEdges(
      files,
      async (path) => {
        serialActive++;
        serialPeak = Math.max(serialPeak, serialActive);
        await Promise.resolve();
        serialActive--;
        return sources[path];
      },
      { concurrency: 1 },
    );
    expect(serialPeak).toBe(1);
  });

  it("clamps an unsafe concurrency value and skips oversized injected sources", async () => {
    const many = Array.from({ length: MAX_IMPORT_CONCURRENCY * 3 }, (_, i) => `src/f${i}.ts`);
    let active = 0;
    let peak = 0;
    const built = await buildImportEdges(
      many,
      async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        return "export {};";
      },
      { concurrency: Number.POSITIVE_INFINITY },
    );
    expect(built.nodes).toHaveLength(many.length);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(MAX_IMPORT_CONCURRENCY);

    const progress: Array<{ completed: number; total: number }> = [];
    const oversized = `import "./b";\n${"x".repeat(MAX_IMPORT_SOURCE_BYTES)}`;
    await expect(
      buildImportEdges(
        ["src/a.ts", "src/b.ts"],
        async (path) => (path === "src/a.ts" ? oversized : "export {};"),
        { onFileProgress: (event) => progress.push(event) },
      ),
    ).resolves.toMatchObject({
      nodes: ["src/a.ts", "src/b.ts"],
      edges: [],
    });
    expect(progress.at(-1)?.completed).toBe(2);
  });

  it("skips reader errors while settling progress for every worker", async () => {
    const progress: Array<{ completed: number; total: number }> = [];
    const sources: Record<string, string> = {
      "src/a.ts": "export const a = 1;",
      "src/b.ts": "export const b = 2;",
    };
    await expect(
      buildImportEdges(
        Object.keys(sources),
        async (path) => {
          if (path === "src/a.ts") throw new Error("unreadable");
          return sources[path];
        },
        { onFileProgress: (event) => progress.push(event) },
      ),
    ).resolves.toMatchObject({ edges: [] });
    expect(progress.at(-1)?.completed).toBe(2);

    // Malformed source remains a readable graph node with no resolved edges;
    // progress still settles even when the parser cannot derive specifiers.
    const settled: Array<{ completed: number; total: number }> = [];
    await expect(
      buildImportEdges(["src/a.ts"], async () => "\u0000", {
        onFileProgress: (event) => settled.push(event),
      }),
    ).resolves.toMatchObject({ nodes: ["src/a.ts"] });
    expect(settled.at(-1)?.completed).toBe(1);
  });
});

describe("readImportSourceFile", () => {
  it("rejects a file over the fixed resource limit before parsing", async () => {
    const dir = await scratchDir("cw-import-limit-");
    const path = join(dir, "large.ts");
    try {
      await writeFile(path, Buffer.alloc(MAX_IMPORT_SOURCE_BYTES + 1, 0x78));
      await expect(readImportSourceFile(path)).rejects.toThrow(
        `Import source exceeds the ${MAX_IMPORT_SOURCE_BYTES}-byte limit`,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/**
 * The per-file extraction memo: identity-matched files skip the tree-sitter
 * pass, resolution always re-runs globally, and the graph is byte-identical
 * to a cold build either way.
 */
describe("buildImportEdges extraction memo", () => {
  const V1: Record<string, string> = {
    "src/a.ts": `import { b } from "./b";`,
    "src/b.ts": `import { c } from "./c";`,
    "src/c.ts": `export const c = 1;`,
  };
  const ids = (m: Record<string, string>) => new Map(Object.entries(m));

  it("re-parses only files whose identity moved, matching a cold build exactly", async () => {
    const cold = await buildImportEdges(Object.keys(V1), async (p) => V1[p], {
      identities: ids({ "src/a.ts": "a1", "src/b.ts": "b1", "src/c.ts": "c1" }),
    });
    expect([...cold.extraction.keys()].sort()).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
    ]);

    // One file changes: b.ts stops importing c.ts.
    const V2: Record<string, string> = { ...V1, "src/b.ts": `export const b = 1;` };
    const identities2 = ids({ "src/a.ts": "a1", "src/b.ts": "b2", "src/c.ts": "c1" });
    const reads: string[] = [];
    const warm = await buildImportEdges(
      Object.keys(V2),
      async (p) => {
        reads.push(p);
        return V2[p];
      },
      { identities: identities2, memo: cold.extraction },
    );
    expect(reads).toEqual(["src/b.ts"]); // the moved identity, nothing else

    const coldAgain = await buildImportEdges(Object.keys(V2), async (p) => V2[p], {
      identities: identities2,
    });
    expect(warm.nodes).toEqual(coldAgain.nodes);
    expect(warm.edges).toEqual(coldAgain.edges);
    expect(warm.extraction).toEqual(coldAgain.extraction);
  });

  it("re-resolves globally: a deleted target drops the edge without re-parsing the importer", async () => {
    const cold = await buildImportEdges(
      ["src/a.ts", "src/b.ts"],
      async (p) => V1[p],
      { identities: ids({ "src/a.ts": "a1", "src/b.ts": "b1" }) },
    );
    expect(cold.edges).toEqual([{ from: "src/a.ts", to: "src/b.ts", weight: 1 }]);

    // b.ts deleted: a.ts is untouched (memo hit, zero reads) but its edge
    // must vanish — resolution is path arithmetic over the *current* file set.
    const reads: string[] = [];
    const after = await buildImportEdges(
      ["src/a.ts"],
      async (p) => {
        reads.push(p);
        return V1[p];
      },
      { identities: ids({ "src/a.ts": "a1" }), memo: cold.extraction },
    );
    expect(reads).toEqual([]);
    expect(after.edges).toEqual([]);
  });

  it("keeps today's behavior when no identities are supplied (no memo emitted)", async () => {
    const { extraction } = await buildImportEdges(
      Object.keys(V1),
      async (p) => V1[p],
    );
    expect(extraction.size).toBe(0);
  });

  it("re-parses when a memo entry was produced under a different extractor policy", async () => {
    const identities = ids({ "src/a.ts": "a1", "src/b.ts": "b1", "src/c.ts": "c1" });
    const cold = await buildImportEdges(Object.keys(V1), async (p) => V1[p], {
      identities,
    });

    // Same bytes, older extractor: identity matches, policy doesn't. The
    // cross-key memo path must not let old-semantics specifiers survive a
    // policy bump.
    const stale = new Map(cold.extraction);
    stale.set("src/b.ts", {
      ...stale.get("src/b.ts")!,
      policy: `${IMPORT_GRAPH_POLICY_VERSION}-stale`,
    });
    const reads: string[] = [];
    const warm = await buildImportEdges(
      Object.keys(V1),
      async (p) => {
        reads.push(p);
        return V1[p];
      },
      { identities, memo: stale },
    );
    expect(reads).toEqual(["src/b.ts"]);
    expect(warm.edges).toEqual(cold.edges);
    // The refreshed entry is re-stamped with the live policy.
    expect(warm.extraction.get("src/b.ts")!.policy).toBe(IMPORT_GRAPH_POLICY_VERSION);
  });
});
