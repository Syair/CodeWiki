import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OperationError } from "@/lib/outcome";
import {
  codeGraphOp,
  fileImportsOp,
  getSourceOp,
  savePageOp,
  sinceRangeOp,
} from "./operations";
import { createFakeGit } from "@/test/fake-git";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { SavePageError } from "@/lib/wiki/generation/save-page";
import { scratchDir } from "@/test/scratch-dir";

/** The WikiTarget an op runs on: a source root and its in-repo wiki. */
const target = (cwd: string) => ({ cwd, wikiDir: join(cwd, WIKI_DIR) });

describe("getSourceOp", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await scratchDir("get-source-");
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
    const res = await getSourceOp(target(cwd), { path: "src/util.ts" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.window.body).toContain("export const a = 1;");
    expect(res.window.truncated).toBe(false);
    expect(res.citedBy).toEqual([
      { id: "PAGE_UTIL", slug: "util-internals", title: "Util internals" },
    ]);
  });

  it("honors an explicit lines range", async () => {
    const res = await getSourceOp(target(cwd), { path: "src/util.ts", lines: [2, 3] });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.window.startLine).toBe(2);
    expect(res.window.endLine).toBe(3);
    expect(res.window.truncated).toBe(true);
  });

  it("passes the seam's domain failures through untouched", async () => {
    expect(await getSourceOp(target(cwd), { path: "../evil.ts" })).toMatchObject({
      ok: false,
      code: "escapes-root",
    });
    expect(await getSourceOp(target(cwd), { path: "src/nope.ts" })).toMatchObject({
      ok: false,
      code: "not-found",
    });
  });
});

describe("savePageOp authority (ADR-0059)", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await scratchDir("save-page-op-");
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  const update = {
    id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    title: "Retry logic",
    type: "flow" as const,
    body: "# Retry logic\n\nProse.\n",
  };

  it("forwards unattended authority, so an update is forbidden before anything is read", async () => {
    // No such Page exists: were the authority dropped on the way to savePage,
    // the update would go looking for it and fail with "No page with id".
    expect(await savePageOp(target(cwd), update, "unattended")).toMatchObject({
      status: "forbidden",
    });
    // Not even the routing map was built.
    expect(await readdir(join(cwd, WIKI_DIR))).toEqual([]);
  });

  it("forwards direct authority, so the same update reaches the Page lookup", async () => {
    // No such Page: a refusal the caller reads, of the class every transport reports.
    const refused = savePageOp(target(cwd), update, "direct");
    await expect(refused).rejects.toBeInstanceOf(SavePageError);
    await expect(refused).rejects.toMatchObject({ outcome: "conflict" });
  });
});

describe("import-graph ops (ADR-0053)", () => {
  let cwd: string;
  // A fake git that lists files but vouches for no identity: the graph is
  // built uncached from the files on disk, which is all these ops need.
  const git = createFakeGit({ files: ["src/a.ts", "src/b.ts", "src/c.ts"] });

  beforeEach(async () => {
    cwd = await scratchDir("graph-ops-");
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
    const result = await fileImportsOp(target(cwd), "src/b.ts", {}, git);
    expect(result.importers.map((n) => n.path)).toEqual(["src/a.ts"]);
    expect(result.imports.map((n) => n.path)).toEqual(["src/c.ts"]);
    expect(result.pages.map((p) => p.slug)).toEqual(["b-internals"]);
    expect(result.cycles).toEqual([]);
  });

  it("fileImportsOp turns a non-node into a caller-facing error", async () => {
    const refused = fileImportsOp(target(cwd), "src/nope.ts", {}, git);
    await expect(refused).rejects.toBeInstanceOf(OperationError);
    await expect(refused).rejects.toMatchObject({ outcome: "not-found" });
  });

  it("codeGraphOp summarizes the same snapshot", async () => {
    const summary = await codeGraphOp(target(cwd), {}, git);
    expect(summary.fileCount).toBe(3);
    expect(summary.loadBearing[0].file).toBe("src/b.ts");
  });
});

describe("sinceRangeOp", () => {
  const SINCE = "a".repeat(40);
  const HEAD = "b".repeat(40);
  const BASE = "c".repeat(40);
  type Bases = Awaited<ReturnType<ReturnType<typeof createFakeGit>["mergeBases"]>>;
  const git = (bases: Bases) => ({
    ...createFakeGit({ revisions: { main: SINCE, HEAD } }),
    mergeBases: async () => bases,
  });
  const at = target("/repo");

  it("runs from the merge base to HEAD, and records whether the revision was HEAD's ancestor", async () => {
    await expect(sinceRangeOp(at, "main", git({ ok: true, value: [BASE] }))).resolves.toEqual({
      before: BASE,
      after: HEAD,
      since: { revision: "main", commit: SINCE, ancestor: false },
    });
    expect((await sinceRangeOp(at, "main", git({ ok: true, value: [SINCE] }))).since.ancestor).toBe(true);
  });

  it("refuses a revision it cannot plan from, and tells git failing apart", async () => {
    const outcome = (promise: Promise<unknown>) =>
      promise.then(
        () => null,
        (err: unknown) => (err instanceof OperationError ? err.outcome : err),
      );
    expect(await outcome(sinceRangeOp(at, "nope", git({ ok: true, value: [BASE] })))).toBe("bad-request");
    expect(await outcome(sinceRangeOp(at, "main", git({ ok: true, value: [] })))).toBe("bad-request");
    expect(await outcome(sinceRangeOp(at, "main", git({ ok: true, value: [BASE, SINCE] })))).toBe("bad-request");
    expect(await outcome(sinceRangeOp(at, "main", git({ ok: false, cause: "git-timed-out" })))).toBe("conflict");
  });
});
