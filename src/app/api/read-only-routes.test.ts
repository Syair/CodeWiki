import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";

const state = vi.hoisted(() => ({ cwd: "", wikiDir: "" }));

vi.mock("@/lib/wiki/runtime/target", () => ({
  resolveAppWikiTarget: async () => ({ cwd: state.cwd, wikiDir: state.wikiDir }),
}));
vi.mock("@/app/api/http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/api/http")>()),
  requireProjectTarget: async () => ({
    cwd: state.cwd,
    wikiDir: state.wikiDir,
    project: { path: state.cwd, name: "read-only", addedAt: "2026-01-01" },
  }),
}));

const { GET: sourceGET } = await import("./source/route");
const { POST: findRelatedPOST } = await import("./find-related/route");
const { writeRoutingMap } = await import("@/lib/wiki/page/routing-map");
const { routingMapPath } = await import("@/lib/wiki/runtime/layout");

describe("read-only source and related routes", () => {
  let root = "";
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    state.cwd = "";
    state.wikiDir = "";
  });

  it("does not materialise a missing wiki while opening source or finding related pages", async () => {
    root = await scratchDir("readonly-routes-");
    state.cwd = root;
    state.wikiDir = join(root, "custom-output");
    await writeFile(join(root, "sample.ts"), "export const sample = 1;\n", "utf8");

    const source = await sourceGET(
      new Request("http://localhost/api/source?path=sample.ts"),
    );
    expect(source.status).toBe(200);
    const related = await findRelatedPOST(
      new Request("http://localhost/api/find-related", {
        method: "POST",
        body: JSON.stringify({ query: "sample" }),
      }),
    );
    expect(related.status).toBe(200);
    await expect(stat(state.wikiDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("answers from a stale map without rewriting its index", async () => {
    root = await scratchDir("readonly-routes-stale-");
    state.cwd = root;
    state.wikiDir = join(root, ".codewiki");
    await mkdir(state.wikiDir, { recursive: true });
    await writeFile(join(root, "sample.ts"), "export const sample = 1;\n", "utf8");
    const page = [
      "---",
      "id: SAMPLE",
      "title: Sample",
      "type: module",
      "purpose: sample",
      "generated_at_sha: abc123",
      "references: []",
      "---",
      "",
      "# Sample",
      "",
    ].join("\n");
    await writeFile(join(state.wikiDir, "sample.mdx"), page, "utf8");
    await writeRoutingMap(state.wikiDir);
    const before = await readFile(routingMapPath(state.wikiDir), "utf8");
    await writeFile(join(state.wikiDir, "new.mdx"), page.replaceAll("SAMPLE", "NEW"), "utf8");

    const response = await findRelatedPOST(
      new Request("http://localhost/api/find-related", {
        method: "POST",
        body: JSON.stringify({ query: "new" }),
      }),
    );
    expect(response.status).toBe(200);
    expect(await readFile(routingMapPath(state.wikiDir), "utf8")).toBe(before);
  });
});
