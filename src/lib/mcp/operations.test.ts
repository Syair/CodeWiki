import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSourceOp } from "./operations";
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
