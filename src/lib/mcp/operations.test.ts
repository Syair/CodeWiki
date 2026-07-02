import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSourceOp, resolveAgentWikiTarget, McpUserError } from "./operations";
import { WIKI_DIR } from "@/lib/wiki/read";

describe("resolveAgentWikiTarget", () => {
  let cwd: string;
  const prevTarget = process.env.CODEWIKI_TARGET;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "agent-target-"));
    delete process.env.CODEWIKI_TARGET;
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
    if (prevTarget === undefined) delete process.env.CODEWIKI_TARGET;
    else process.env.CODEWIKI_TARGET = prevTarget;
  });

  it("resolves cwd + the in-repo wikiDir when .codewiki exists", async () => {
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    const t = await resolveAgentWikiTarget(cwd);
    expect(t).toEqual({ cwd, wikiDir: join(cwd, WIKI_DIR) });
  });

  it("throws McpUserError when .codewiki is missing", async () => {
    await expect(resolveAgentWikiTarget(cwd)).rejects.toBeInstanceOf(McpUserError);
  });

  it("falls back to CODEWIKI_TARGET when no callCwd is given", async () => {
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    process.env.CODEWIKI_TARGET = cwd;
    const t = await resolveAgentWikiTarget();
    expect(t).toEqual({ cwd, wikiDir: join(cwd, WIKI_DIR) });
  });

  it("bypasses the registry — wikiDir is always the in-repo .codewiki", async () => {
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    const t = await resolveAgentWikiTarget(cwd);
    expect(t.wikiDir).toBe(join(cwd, WIKI_DIR));
  });
});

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
      { slug: "util-internals", title: "Util internals" },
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
