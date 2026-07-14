import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeAgent } from "@/lib/agents";
import { joinPage } from "@/lib/drift/frontmatter";
import { WIKI_DIR } from "./read";
import { writePage } from "./write";
import { loadPageDocs } from "./wiki-pages";
import { roleOf } from "./schema";
import { categorizeAreas } from "./category-service";

const fence = (json: string) => "```json\n" + json + "\n```";

const areaPage = (id: string, slug: string, title: string, path: string) =>
  writePageArgs(id, title, path).then((mdx) => ({ slug, mdx }));

async function writePageArgs(id: string, title: string, path: string) {
  return joinPage(
    {
      id,
      title,
      type: "overview",
      role: "area",
      generated_at_sha: "abc1234",
      references: [{ kind: "file", path }],
    },
    `${title} groups the ${path} subsystem.\n`,
  );
}

describe("categorizeAreas (orchestration seam, ADR-0032)", () => {
  let root: string;
  let wikiDir: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "codewiki-catsvc-"));
    wikiDir = join(root, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const seedAreas = async (n: number) => {
    for (let i = 0; i < n; i++) {
      const { slug, mdx } = await areaPage(`ID_${i}`, `area-${i}`, `Area ${i}`, `src/a${i}.ts`);
      await writePage(slug, mdx, { wikiDir });
    }
  };

  it("skips categorization below the size gate", async () => {
    await seedAreas(3);
    const agent = createFakeAgent({ respond: "unused" });
    const r = await categorizeAreas({ wikiDir, agent, sha: "deadbee", targetRootCount: 7 });
    expect(r).toEqual({ ok: true, status: "skipped-small", areaCount: 3 });
    expect(agent.calls).toHaveLength(0); // never spends an agent call
  });

  it("groups Areas into Categories and files them once past the gate", async () => {
    await seedAreas(4);
    const plan = {
      categories: [
        { title: "Front half", purpose: "First two.", areas: ["A0", "A1"] },
        { title: "Back half", purpose: "Last two.", areas: ["A2", "A3"] },
      ],
    };
    const agent = createFakeAgent({ respond: fence(JSON.stringify(plan)) });
    const r = await categorizeAreas({ wikiDir, agent, sha: "deadbee", targetRootCount: 3 });
    expect(r.ok).toBe(true);
    if (r.ok && r.status === "applied") {
      expect(r.created).toHaveLength(2);
      const docs = await loadPageDocs(wikiDir);
      const cats = docs.filter((d) => roleOf({ type: d.data.type as never, role: d.data.role as never }) === "category");
      expect(cats).toHaveLength(2);
      // Every seeded Area is now filed under some category.
      const areas = docs.filter((d) => d.id?.startsWith("ID_"));
      expect(areas.every((a) => typeof a.data.parent === "string")).toBe(true);
    }
  });
});
