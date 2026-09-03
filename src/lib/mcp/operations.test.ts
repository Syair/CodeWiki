import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeGraphOp, fileImportsOp, getSourceOp, McpUserError } from "./operations";
import { createFakeGit } from "@/lib/git";
import { WIKI_DIR } from "@/lib/wiki/read";

describe("getSourceOp", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "get-source-"));
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(
      join(cwd, "src", "util.ts"),
      "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
      "utf8",
    );
    // A page citing src/util.ts, so the (rebuilt) routing map's byFile has it.
    await writeFile(
      join(cwd, WIKI_DIR, "util-internals.mdx"),
      [
        "---",
        "id: PAGE_UTIL",
        "title: Util internals",
        "type: module",
        "generated_at_sha: abc1234",
        "references:",
        "  - kind: file",
        "    path: src/util.ts",
        "---",
        "",
        "# Util internals",
        "",
      ].join("\n"),
      "utf8",
    );
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("opens a window and composes citedBy from the reverse index", async () => {
    const res = await getSourceOp({ path: "src/util.ts" }, cwd);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.window.body).toContain("export const a = 1;");
    expect(res.window.truncated).toBe(false);
    expect(res.citedBy).toEqual([
      { id: "PAGE_UTIL", slug: "util-internals", title: "Util internals" },
    ]);
  });

  it("honors an explicit lines range", async () => {
    const res = await getSourceOp({ path: "src/util.ts", lines: [2, 3] }, cwd);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.window.startLine).toBe(2);
    expect(res.window.endLine).toBe(3);
    expect(res.window.truncated).toBe(true);
  });

  it("passes the seam's domain failures through untouched", async () => {
    expect(await getSourceOp({ path: "../evil.ts" }, cwd)).toMatchObject({
      ok: false,
      code: "escapes-root",
    });
    expect(await getSourceOp({ path: "src/nope.ts" }, cwd)).toMatchObject({
      ok: false,
      code: "not-found",
    });
  });
});

describe("import-graph ops (ADR-0053)", () => {
  let cwd: string;
  // A fake git that lists files but vouches for no identity: the graph is
  // built uncached from the files on disk, which is all these ops need.
  const git = createFakeGit({ files: ["src/a.ts", "src/b.ts", "src/c.ts"] });

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "graph-ops-"));
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "a.ts"), 'import { b } from "./b";\nexport const a = b;\n', "utf8");
    await writeFile(join(cwd, "src", "b.ts"), 'import { c } from "./c";\nexport const b = c;\n', "utf8");
    await writeFile(join(cwd, "src", "c.ts"), "export const c = 1;\n", "utf8");
    await writeFile(
      join(cwd, WIKI_DIR, "b-internals.mdx"),
      ["---", "id: PAGE_B", "title: B internals", "type: module", "generated_at_sha: abc1234", "references:", "  - kind: file", "    path: src/b.ts", "---", "", "# B internals", ""].join("\n"),
      "utf8",
    );
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("fileImportsOp answers from the graph and the reverse index", async () => {
    const result = await fileImportsOp("src/b.ts", cwd, {}, git);
    expect(result.importers.map((n) => n.path)).toEqual(["src/a.ts"]);
    expect(result.imports.map((n) => n.path)).toEqual(["src/c.ts"]);
    expect(result.pages.map((p) => p.slug)).toEqual(["b-internals"]);
    expect(result.cycles).toEqual([]);
  });

  it("fileImportsOp turns a non-node into a caller-facing error", async () => {
    await expect(fileImportsOp("src/nope.ts", cwd, {}, git)).rejects.toBeInstanceOf(
      McpUserError,
    );
  });

  it("codeGraphOp summarizes the same snapshot", async () => {
    const summary = await codeGraphOp(cwd, {}, git);
    expect(summary.fileCount).toBe(3);
    expect(summary.loadBearing[0].file).toBe("src/b.ts");
  });
});
