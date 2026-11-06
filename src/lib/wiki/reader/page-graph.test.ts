import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import {
  buildPageGraphData,
  checkPageGraph,
  crossLinkEdges,
  scanCrossLinks,
  suggestRepoint,
} from "./page-graph";
import { loadWikiPages, type LoadedPage } from "@/lib/wiki/store/wiki-pages";
import { buildRoutingMap, loadOrBuildRoutingMap, type PageInput } from "@/lib/wiki/store/routing-map";
import { scratchDir } from "@/test/scratch-dir";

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

function injectedPage(
  id: string,
  slug: string,
  title: string,
  body: string,
): LoadedPage {
  return {
    slug,
    source: `---\nid: ${id}\ntitle: ${title}\ntype: flow\n---\n${body}`,
    frontmatter: { id, title, type: "flow" } as NonNullable<LoadedPage["frontmatter"]>,
    body,
    id,
  };
}

describe("buildPageGraphData", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await scratchDir("kg-graph-");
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

describe("checkPageGraph", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await scratchDir("kg-health-");
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("reports a healthy graph when links resolve and pages are reachable", async () => {
    await page(cwd, "overview", { id: "OV", title: "Overview", type: "overview" },
      '<CrossLink page="Login flow" />');
    await page(cwd, "login-flow", { id: "FA", title: "Login flow", type: "flow" },
      '<CrossLink page="Overview" />');

    const health = await checkPageGraph(join(cwd, WIKI_DIR));
    expect(health.dangling).toEqual([]);
    expect(health.orphans).toEqual([]);
  });

  it("sees bound links regardless of attribute order (id stamped first)", async () => {
    // Regression: bindCrossLinkIds writes the id as the FIRST attribute; the
    // old title-only extraction required page= first, so every bound link was
    // invisible — its target reported orphaned.
    await page(cwd, "overview", { id: "OV", title: "Overview", type: "overview" },
      '<CrossLink id="FA" page="Login flow" />');
    await page(cwd, "login-flow", { id: "FA", title: "Login flow", type: "flow" },
      '<CrossLink page="Overview" />');

    const health = await checkPageGraph(join(cwd, WIKI_DIR));
    expect(health.dangling).toEqual([]);
    expect(health.orphans).toEqual([]);
  });

  it("does not flag a bound link whose target was merely retitled", async () => {
    // The id resolves, so the reader's click still lands (ADR-0013) — the
    // stale visible label is not a dangling link.
    await page(cwd, "overview", { id: "OV", title: "Overview", type: "overview" },
      '<CrossLink id="FA" page="Old title" />');
    await page(cwd, "login-flow", { id: "FA", title: "Login flow", type: "flow" },
      '<CrossLink page="Overview" />');

    const health = await checkPageGraph(join(cwd, WIKI_DIR));
    expect(health.dangling).toEqual([]);
    expect(health.orphans).toEqual([]);
  });

  it("resolves a dead id by its title fallback before calling it dangling", async () => {
    await page(cwd, "overview", { id: "OV", title: "Overview", type: "overview" },
      '<CrossLink id="GONE" page="Login flow" />');
    await page(cwd, "login-flow", { id: "FA", title: "Login flow", type: "flow" },
      '<CrossLink page="Overview" />');

    const health = await checkPageGraph(join(cwd, WIKI_DIR));
    expect(health.dangling).toEqual([]);
    expect(health.orphans).toEqual([]);
  });

  it("flags a CrossLink neither id nor title can resolve, with a suggestion", async () => {
    await page(cwd, "login-flow", { id: "FA", title: "Login flow", type: "flow" },
      '<CrossLink page="Password reset" /> and <CrossLink page="login Flow!" />');

    const health = await checkPageGraph(join(cwd, WIKI_DIR));
    expect(health.dangling).toEqual([
      {
        fromId: "FA",
        fromSlug: "login-flow",
        fromTitle: "Login flow",
        target: "Password reset",
        suggestion: null, // nothing close
      },
      {
        fromId: "FA",
        fromSlug: "login-flow",
        fromTitle: "Login flow",
        target: "login Flow!",
        // Case/punctuation-only drift → confident one-click re-point.
        suggestion: {
          id: "FA",
          title: "Login flow",
          slug: "login-flow",
          confident: true,
        },
      },
    ]);
  });

  it("flags unreachable pages as orphans but exempts the overview", async () => {
    await page(cwd, "overview", { id: "OV", title: "Overview", type: "overview" }, "No links.");
    await page(cwd, "login-flow", { id: "FA", title: "Login flow", type: "flow" }, "None here.");

    const health = await checkPageGraph(join(cwd, WIKI_DIR));
    expect(health.orphans).toEqual([
      { id: "FA", slug: "login-flow", title: "Login flow", type: "flow" },
    ]);
  });

  it("does not let a self-link rescue a page from orphanhood", async () => {
    await page(cwd, "login-flow", { id: "FA", title: "Login flow", type: "flow" },
      '<CrossLink page="Login flow" />');

    const health = await checkPageGraph(join(cwd, WIKI_DIR));
    expect(health.dangling).toEqual([]);
    expect(health.orphans.map((o) => o.slug)).toEqual(["login-flow"]);
  });

  it("skips pages with unparseable frontmatter", async () => {
    await writeFile(join(cwd, WIKI_DIR, "bad.mdx"), "no frontmatter at all", "utf8");
    await page(cwd, "login-flow", { id: "FA", title: "Login flow", type: "flow" }, "Body.");

    const health = await checkPageGraph(join(cwd, WIKI_DIR));
    expect(health.dangling).toEqual([]);
    expect(health.orphans.map((o) => o.slug)).toEqual(["login-flow"]);
  });
});

describe("suggestRepoint", () => {
  const titles = [
    { id: "ID_DRIFT", title: "Drift Detection & the Reader Shell", slug: "drift" },
    { id: "ID_OUTLINE", title: "Outline pipeline & plan phase", slug: "outline" },
    { id: "ID_AGENT", title: "How CodeWiki Runs an Agent", slug: "agent" },
  ];

  it("flags a case/punctuation-only difference as a confident match", () => {
    // Differs only in casing → safe one-click + bulk re-point.
    expect(suggestRepoint("how codewiki runs an agent", titles)).toEqual({
      id: "ID_AGENT",
      title: "How CodeWiki Runs an Agent",
      slug: "agent",
      confident: true,
    });
  });

  it("offers a strong token match as a non-confident (review) suggestion", () => {
    const s = suggestRepoint("Outline Pipeline", titles);
    expect(s).toMatchObject({ title: "Outline pipeline & plan phase", confident: false });
  });

  it("returns null when nothing is close", () => {
    expect(suggestRepoint("Stripe checkout flow", titles)).toBeNull();
    expect(suggestRepoint("MCP Server", titles)).toBeNull();
  });

  it("returns null for an empty/punctuation-only target", () => {
    expect(suggestRepoint("—", titles)).toBeNull();
  });
});

describe("crossLinkEdges injected pages (COD-47)", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await scratchDir("kg-xlink-");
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

describe("cross-link scan at scale and its memo (COD-159)", () => {
  it("resolves 15,000 id-bound links across a 1,000-page corpus", async () => {
    const pageInputs: PageInput[] = Array.from({ length: 1_000 }, (_, i) => ({
      id: `ID_${i}`,
      slug: `page-${i}`,
      title: `Page ${i}`,
      type: "flow",
      parent: null,
      provenance: "outline",
      referencePaths: [],
    }));
    const map = buildRoutingMap(pageInputs);
    const pages = pageInputs.map((input) => {
      const body = Array.from(
        { length: 15 },
        (_, offset) => `<CrossLink id="ID_${(Number(input.id.slice(3)) + offset + 1) % 1_000}" />`,
      ).join(" ");
      return injectedPage(input.id, input.slug, input.title, body);
    });

    const scan = await scanCrossLinks("/cod-159-large", map, pages);

    expect(scan.edges).toHaveLength(15_000);
    expect(scan.edges[0]).toEqual({ source: "ID_0", target: "ID_1" });
    expect(scan.unresolved).toEqual([]);
  });

  // In-flight sharing, rejected-load eviction and the LRU bound are memoAsync's
  // and LruMap's own contract (src/lib/util/memo.test.ts). What is the scan's
  // own: a memoized result is never shared mutably and never outlives its inputs.
  it("agrees across reader and graph scans, isolates results, and invalidates on exact inputs", async () => {
    const map = buildRoutingMap([
      {
        id: "A",
        slug: "alpha",
        title: "Alpha",
        type: "flow",
        parent: null,
        provenance: "outline",
        referencePaths: [],
      },
      {
        id: "B",
        slug: "beta",
        title: "Beta",
        type: "flow",
        parent: null,
        provenance: "outline",
        referencePaths: [],
      },
    ]);
    const pages = [
      injectedPage("A", "alpha", "Alpha", '<CrossLink page="Beta" />'),
      injectedPage("B", "beta", "Beta", "Leaf."),
    ];
    const wikiDir = "/cod-159-cache";

    const [readerEdges, graphScan] = await Promise.all([
      // Reader/related projection.
      crossLinkEdges(wikiDir, map, pages),
      // Graph/drift projection calls the shared scan directly.
      scanCrossLinks(wikiDir, map, pages),
    ]);
    expect(readerEdges).toEqual([{ source: "A", target: "B" }]);
    expect(graphScan.edges).toEqual(readerEdges);

    // Every caller receives a fresh projection, not the cached mutable arrays.
    readerEdges.push({ source: "A", target: "A" });
    expect(await crossLinkEdges(wikiDir, map, pages)).toEqual([
      { source: "A", target: "B" },
    ]);

    // A body-only mutation invalidates even when an injected source string is
    // unchanged (the key includes the exact loaded read projection).
    const changedBody = [
      { ...pages[0], body: '<CrossLink page="Ghost" />' },
      pages[1],
    ];
    const bodyScan = await scanCrossLinks(wikiDir, map, changedBody);
    expect(bodyScan.edges).toEqual([]);
    expect(bodyScan.unresolved.map((link) => link.target)).toEqual(["Ghost"]);

    // A routing-map title mutation invalidates title resolution, independent
    // of the page-source snapshot.
    const changedMap = {
      ...map,
      pages: map.pages.map((entry) =>
        entry.id === "B" ? { ...entry, title: "Renamed beta" } : entry,
      ),
    };
    const mapScan = await scanCrossLinks(wikiDir, changedMap, pages);
    expect(mapScan.edges).toEqual([]);
    expect(mapScan.unresolved.map((link) => link.target)).toEqual(["Beta"]);
  });
});
