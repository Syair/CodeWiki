import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { relatedPagesForReader } from "./related";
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

describe("relatedPagesForReader", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await scratchDir("related-rail-");
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("ranks a cross-linked overlap above a pure overlap and enriches each row", async () => {
    // A overlaps both B and C via shared.ts; A also cross-links C.
    await page(cwd, "page-a", { id: "A", title: "Page A", type: "module", refs: ["shared.ts", "common.ts"] },
      `It connects to <CrossLink id="C" page="Page C" />.`);
    await page(cwd, "page-b", { id: "B", title: "Page B", type: "flow", refs: ["shared.ts"] }, `B.`);
    await page(cwd, "page-c", { id: "C", title: "Page C", type: "glossary", refs: ["shared.ts"] }, `C.`);
    // D shares nothing with A — must not appear.
    await page(cwd, "page-d", { id: "D", title: "Page D", type: "module", refs: ["unrelated.ts"] }, `D.`);

    const related = await relatedPagesForReader(join(cwd, WIKI_DIR), "A");

    expect(related.map((r) => r.pageId)).toEqual(["C", "B"]); // link bonus floats C to the top
    const [c, b] = related;
    expect(c).toMatchObject({ pageId: "C", slug: "page-c", title: "Page C", type: "glossary", linked: true });
    expect(b).toMatchObject({ pageId: "B", slug: "page-b", title: "Page B", type: "flow", linked: false });
    expect(c.sharedUnits).toEqual(["shared.ts"]);
    expect(c.score).toBeGreaterThan(b.score);
  });

  it("returns [] for a page with no overlapping citations", async () => {
    await page(cwd, "lonely", { id: "L", title: "Lonely", type: "module", refs: ["only-mine.ts"] }, `Alone.`);
    await page(cwd, "other", { id: "O", title: "Other", type: "module", refs: ["elsewhere.ts"] }, `Elsewhere.`);

    expect(await relatedPagesForReader(join(cwd, WIKI_DIR), "L")).toEqual([]);
  });

  it("returns [] for an unknown page id", async () => {
    await page(cwd, "page-a", { id: "A", title: "Page A", type: "module", refs: ["shared.ts"] }, `A.`);
    await page(cwd, "page-b", { id: "B", title: "Page B", type: "module", refs: ["shared.ts"] }, `B.`);

    expect(await relatedPagesForReader(join(cwd, WIKI_DIR), "NOPE")).toEqual([]);
  });
});
