import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WIKI_DIR } from "./read";
import { buildPageGraphData } from "./page-graph";

/** Write a page with the minimal valid frontmatter the schema requires. */
async function page(
  dir: string,
  slug: string,
  fm: { id: string; title: string; type: string },
  body: string,
) {
  const front = [
    "---",
    `id: ${fm.id}`,
    `title: ${fm.title}`,
    `type: ${fm.type}`,
    "generated_at_sha: abc1234",
    "---",
    "",
    body,
    "",
  ].join("\n");
  await writeFile(join(dir, WIKI_DIR, `${slug}.mdx`), front, "utf8");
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

    const { nodes, edges } = await buildPageGraphData(cwd);

    expect(nodes.map((n) => n.id).sort()).toEqual(["FA", "GL", "MX", "OV"]);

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

  it("returns an empty graph when there are no pages", async () => {
    expect(await buildPageGraphData(cwd)).toEqual({ nodes: [], edges: [] });
  });
});
