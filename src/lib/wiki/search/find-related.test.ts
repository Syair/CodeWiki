import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { findRelated, findRelatedHits } from "./find-related";
import { buildRoutingMap, type PageInput } from "@/lib/wiki/store/routing-map";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";

const page = (id: string, slug: string, title: string): PageInput => ({
  id,
  slug,
  title,
  type: "flow",
  parent: null,
  provenance: "outline",
  referencePaths: [],
});

describe("findRelated (pure title retrieval)", () => {
  const map = buildRoutingMap([
    page("ID_DRIFT", "drift-module", "The drift detection module"),
    page("ID_SEARCH", "command-palette-search-flow", "Command-palette search flow"),
    page("ID_REF", "resolving-a-reference", "Resolving a reference to a source location"),
  ]);

  it("returns ranked related pages above the loose threshold", () => {
    const rel = findRelated(map, "drift detection search");
    expect(rel.map((r) => r.entry.id)).toEqual(["ID_DRIFT", "ID_SEARCH"]);
    expect(rel[0].score).toBeGreaterThan(rel[1].score);
  });

  it("honors the limit", () => {
    expect(
      findRelated(map, "drift detection search", { limit: 1 }).map((r) => r.entry.id),
    ).toEqual(["ID_DRIFT"]);
  });

  it("returns nothing for an unrelated query", () => {
    expect(findRelated(map, "kubernetes ingress autoscaling")).toEqual([]);
  });
});

describe("findRelatedHits", () => {
  let cwd: string;
  let wikiDir: string;
  beforeEach(async () => {
    cwd = await scratchDir("find-related-");
    wikiDir = join(cwd, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
    const source = (id: string, title: string) =>
      [
        "---",
        `id: ${id}`,
        `title: ${title}`,
        "type: module",
        "generated_at_sha: abc1234",
        "references: []",
        "---",
        "",
        `${title} body.`,
        "",
      ].join("\n");
    await writeFile(join(wikiDir, "retry-logic.mdx"), source("ID1", "Retry logic"));
    await writeFile(join(wikiDir, "drift-detection.mdx"), source("ID2", "Drift detection"));
    const map = {
      version: 4,
      pages: [
        { id: "ID1", slug: "retry-logic", url: "/wiki/retry-logic--ID1", title: "Retry logic", type: "module", parent: null },
        { id: "ID2", slug: "drift-detection", url: "/wiki/drift-detection--ID2", title: "Drift detection", type: "module", parent: null },
      ],
      byFile: {},
      bySymbol: {},
    };
    await writeFile(join(wikiDir, "index.json"), JSON.stringify(map));
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("returns ranked hits as page refs for a matching query", async () => {
    const hits = await findRelatedHits(wikiDir, "retry");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]).toMatchObject({
      id: "ID1",
      slug: "retry-logic",
      title: "Retry logic",
      url: "/wiki/retry-logic--ID1",
    });
  });

  it("returns an empty list when nothing matches", async () => {
    const hits = await findRelatedHits(wikiDir, "completely unrelated zzz");
    expect(hits).toEqual([]);
  });
});
