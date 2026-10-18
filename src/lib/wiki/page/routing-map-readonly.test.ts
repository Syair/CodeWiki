import { afterEach, describe, expect, it } from "vitest";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findRelatedHits } from "@/lib/wiki/search/find-related";
import {
  citingPagesFor,
  loadOrBuildRoutingMapReadOnly,
  writeRoutingMap,
} from "./routing-map";
import { routingMapPath } from "@/lib/wiki/runtime/layout";
import { scratchDir } from "@/test/scratch-dir";

const page = (id: string, slug: string, title: string, path = "src/auth.ts") =>
  [
    "---",
    `id: ${id}`,
    `title: ${title}`,
    "type: module",
    "purpose: auth behavior",
    "generated_at_sha: abc123",
    "references:",
    "  - kind: file",
    `    path: ${path}`,
    "---",
    "",
    `# ${title}`,
    "",
  ].join("\n");

describe("read-only routing-map readers", () => {
  let root = "";
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("does not create a missing wiki directory or index", async () => {
    root = await scratchDir("routing-readonly-");
    const wikiDir = join(root, "custom-output");

    expect(await citingPagesFor(wikiDir, "src/auth.ts")).toEqual([]);
    expect(await findRelatedHits(wikiDir, "auth")).toEqual([]);
    await expect(stat(wikiDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rebuilds a stale map ephemerally and leaves the persisted bytes untouched", async () => {
    root = await scratchDir("routing-readonly-stale-");
    const wikiDir = join(root, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(wikiDir, "auth.mdx"), page("AUTH", "auth", "Auth"), "utf8");
    await writeRoutingMap(wikiDir);
    const before = await readFile(routingMapPath(wikiDir), "utf8");
    await writeFile(join(wikiDir, "other.mdx"), page("OTHER", "other", "Other"), "utf8");

    const related = await findRelatedHits(wikiDir, "other");
    expect(related.map((hit) => hit.slug)).toEqual(["other"]);
    expect(await readFile(routingMapPath(wikiDir), "utf8")).toBe(before);
  });

  it("uses a current persisted map without rewriting it", async () => {
    root = await scratchDir("routing-readonly-valid-");
    const wikiDir = join(root, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(wikiDir, "auth.mdx"), page("AUTH", "auth", "Auth"), "utf8");
    await writeRoutingMap(wikiDir);
    const before = await readFile(routingMapPath(wikiDir), "utf8");

    expect(await citingPagesFor(wikiDir, "src/auth.ts")).toMatchObject([
      { id: "AUTH", slug: "auth" },
    ]);
    expect(await readFile(routingMapPath(wikiDir), "utf8")).toBe(before);
    expect((await loadOrBuildRoutingMapReadOnly(wikiDir)).pages).toHaveLength(1);
  });
});
