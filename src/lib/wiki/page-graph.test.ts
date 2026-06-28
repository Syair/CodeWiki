import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WIKI_DIR } from "./read";
import { buildPageGraphData, crossLinkEdges } from "./page-graph";
import { loadWikiPages } from "./wiki-pages";
import { loadOrBuildRoutingMap } from "./routing-map";

/** Write a page with the minimal valid frontmatter the schema requires. */
async function page(
  dir: string,
  slug: string,
  fm: { id: string; title: string; type: string; refs?: string[] },
  body: string,
) {
  const lines = [
    "---",
    `id: ${fm.id}`,
    `title: ${fm.title}`,
    `type: ${fm.type}`,
    "generated_at_sha: abc1234",
  ];
  if (fm.refs?.length) {
    lines.push("references:");
    for (const p of fm.refs) lines.push(`  - kind: file`, `    path: ${p}`);
  }
  lines.push("---", "", body, "");
  await writeFile(join(dir, WIKI_DIR, `${slug}.mdx`), lines.join("\n"), "utf8");
}

describe("buildPageGraphData", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "kg-graph-"));
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("builds id-keyed edges, dropping self-links, dupes, and dangling links", async () => {
    // overview → flow (resolved by title, link not yet bound)
    await page(cwd, "overview", { id: "OV", title: "Overview", type: "overview" },
      `See <CrossLink page="Login flow" />.`);
    // flow → module (bound by id), a dangling link, a self-link, and a dupe
    await page(cwd, "login-flow", { id: "FA", title: "Login flow", type: "flow" },
      `<CrossLink id="MX" page="Module X" /> and again <CrossLink id="MX" page="Module X" />.
       <CrossLink page="Ghost" /> and <CrossLink page="Login flow" />.`);
    // module: no outbound
    await page(cwd, "module-x", { id: "MX", title: "Module X", type: "module" }, `Leaf.`);
    // glossary: orphan — nothing links to it
    await page(cwd, "terms", { id: "GL", title: "Terms", type: "glossary" }, `Words.`);

    const { nodes, edges, files } = await buildPageGraphData(join(cwd, WIKI_DIR));

    expect(nodes.map((n) => n.id).sort()).toEqual(["FA", "GL", "MX", "OV"]);
    // No references in these fixtures → no cited files.
    expect(files).toEqual([]);

    // Only resolved, deduped, non-self edges: OV→FA and FA→MX.
    expect(edges).toEqual([
      { source: "FA", target: "MX" },
      { source: "OV", target: "FA" },
    ]);

    // Orphans: no inbound and not the Overview → only the glossary page.
    const orphans = nodes.filter((n) => n.isOrphan).map((n) => n.id);
    expect(orphans).toEqual(["GL"]);
    // The Overview is exempt even with zero inbound links.
    expect(nodes.find((n) => n.id === "OV")!.isOrphan).toBe(false);
  });

  it("derives cited files (reverse index) for the code neighborhood", async () => {
    await page(cwd, "alpha", { id: "A", title: "Alpha", type: "flow", refs: ["src/shared.ts"] }, `A`);
    await page(cwd, "bravo", { id: "B", title: "Bravo", type: "flow", refs: ["src/shared.ts", "src/solo.ts"] }, `B`);

    const { files } = await buildPageGraphData(join(cwd, WIKI_DIR));

    expect(files).toEqual([
      { path: "src/shared.ts", pageIds: ["A", "B"] }, // both cite it, sorted by slug
      { path: "src/solo.ts", pageIds: ["B"] },
    ]);
  });

  it("adds shared-citation overlap edges for unlinked, co-citing pages", async () => {
    // A and B both cite rare.ts but never cross-link → one overlap edge.
    // C cites a different file → no overlap.
    await page(cwd, "alpha", { id: "A", title: "Alpha", type: "flow", refs: ["src/rare.ts"] }, `A`);
    await page(cwd, "bravo", { id: "B", title: "Bravo", type: "flow", refs: ["src/rare.ts"] }, `B`);
    await page(cwd, "charlie", { id: "C", title: "Charlie", type: "flow", refs: ["src/solo.ts"] }, `C`);

    const { overlapEdges } = await buildPageGraphData(join(cwd, WIKI_DIR));
    expect(overlapEdges).toHaveLength(1);
    expect(overlapEdges[0]).toMatchObject({
      source: "A",
      target: "B",
      sharedUnits: ["src/rare.ts"],
    });
  });

  it("excludes a co-citing pair from overlap edges when they are cross-linked", async () => {
    await page(cwd, "alpha", { id: "A", title: "Alpha", type: "flow", refs: ["src/rare.ts"] },
      `<CrossLink id="B" page="Bravo" />`);
    await page(cwd, "bravo", { id: "B", title: "Bravo", type: "flow", refs: ["src/rare.ts"] }, `B`);

    const { edges, overlapEdges } = await buildPageGraphData(join(cwd, WIKI_DIR));
    expect(edges).toEqual([{ source: "A", target: "B" }]); // authored cross-link
    expect(overlapEdges).toEqual([]); // already linked → not duplicated as overlap
  });

  it("returns an empty graph when there are no pages", async () => {
    expect(await buildPageGraphData(join(cwd, WIKI_DIR))).toEqual({
      nodes: [],
      edges: [],
      files: [],
      overlapEdges: [],
    });
  });
});

describe("crossLinkEdges injected pages (COD-47)", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "kg-xlink-"));
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("produces the same edges from injected pages as from disk", async () => {
    await page(cwd, "a", { id: "A", title: "Alpha", type: "module" },
      `<CrossLink id="B" page="Beta" />`);
    await page(cwd, "b", { id: "B", title: "Beta", type: "module" }, `Leaf.`);

    const wikiDir = join(cwd, WIKI_DIR);
    const map = await loadOrBuildRoutingMap(wikiDir);
    const pages = await loadWikiPages(wikiDir);

    const fromDisk = await crossLinkEdges(wikiDir, map);
    // A bogus dir proves the injected pages are used, not the filesystem.
    const injected = await crossLinkEdges("/no/such/dir", map, pages);

    expect(injected).toEqual(fromDisk);
    expect(injected).toEqual([{ source: "A", target: "B" }]);
  });
});
