import { describe, expect, it } from "vitest";
import {
  buildImportEdges,
  extractSpecifiers,
  IMPORT_GRAPH_POLICY_VERSION,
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

  it("pulls dotted plain imports (Python) but skips single-segment ones", async () => {
    const src = [
      "import app.core.settings",
      "import app.cache.store as store",
      "import os",
      "import json",
    ].join("\n");
    const specs = await extractSpecifiers(src, "python");
    expect(new Set(specs)).toEqual(
      new Set(["app.core.settings", "app.cache.store"]),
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

  it("refuses an ambiguous Python suffix match instead of guessing", () => {
    const py = new Set(["backend/app/config.py", "worker/app/config.py"]);
    expect(
      resolveSpecifier("backend/app/main.py", "app.config", py, { kind: "py" }),
    ).toBeNull();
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
