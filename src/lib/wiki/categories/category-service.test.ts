import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { GitPort } from "@/lib/git";
import { stampingGit } from "@/test/stamping-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Agent } from "@/lib/agents/agent";
import { joinPage } from "@/lib/wiki/page/frontmatter";
import { readPage } from "@/lib/wiki/store/read";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { writePage } from "@/test/page-file";
import { loadPageDocs } from "@/lib/wiki/store/wiki-pages";
import * as wikiPages from "@/lib/wiki/store/wiki-pages";
import { roleOf } from "@/lib/wiki/page/schema";
import { readCommittedRoutingMap } from "@/test/routing-map-file";
import { rebalanceCategories } from "./category-service";
import { scratchDir } from "@/test/scratch-dir";
import { createFakeAgent } from "@/test/agents";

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

/**
 * These fixtures are plain temp dirs; the fake supplies an anchor on
 * origin/main (ADR-0059, I2), whose work tree is each test's own root.
 */
let testGit: GitPort;

describe("rebalanceCategories with no Category tier yet (the seed pass, ADR-0032)", () => {
  let root: string;
  let wikiDir: string;
  beforeEach(async () => {
    root = await scratchDir("codewiki-catsvc-");
    testGit = stampingGit({ cwd: root }).git;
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
    const r = await rebalanceCategories({ wikiDir, agent, cwd: root, authority: "human", git: testGit, targetRootCount: 7 });
    expect(r).toEqual({ ok: true, status: "skipped-small", pageCount: 3 });
    expect(agent.calls).toHaveLength(0); // never spends an agent call
  });

  it("groups Areas into Categories and files them once past the gate", async () => {
    await seedAreas(4);
    const plan = {
      categories: [
        { title: "Front half", purpose: "First two.", pages: ["P0", "P1"] },
        { title: "Back half", purpose: "Last two.", pages: ["P2", "P3"] },
      ],
    };
    const agent = createFakeAgent({ respond: fence(JSON.stringify(plan)) });
    const r = await rebalanceCategories({ wikiDir, agent, cwd: root, authority: "human", git: testGit, targetRootCount: 3 });
    expect(r.ok).toBe(true);
    if (r.ok && r.status === "applied") {
      expect(r.created).toHaveLength(2);
      const docs = await loadPageDocs(wikiDir);
      const cats = docs.filter((d) => roleOf({ type: d.data.type as never, role: d.data.role as never }) === "category");
      expect(cats).toHaveLength(2);
      // Every seeded Area is now filed under some category.
      const areas = docs.filter((d) => d.id?.startsWith("ID_"));
      expect(areas.every((a) => typeof a.data.parent === "string")).toBe(true);
      const map = await readCommittedRoutingMap(wikiDir);
      expect(map?.pages.filter((entry) => entry.role === "category")).toHaveLength(2);
    }
  });

  it("threads an unchanged planning corpus into apply without a second parse load", async () => {
    await seedAreas(4);
    const plan = {
      categories: [
        { title: "Front half", purpose: "First two.", pages: ["P0", "P1"] },
        { title: "Back half", purpose: "Last two.", pages: ["P2", "P3"] },
      ],
    };
    const load = vi.spyOn(wikiPages, "loadPageDocs");
    try {
      const result = await rebalanceCategories({
        wikiDir,
        agent: createFakeAgent({ respond: fence(JSON.stringify(plan)) }),
        cwd: root,
        authority: "human",
      git: testGit,
        targetRootCount: 3,
      });
      expect(result.ok).toBe(true);
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      load.mockRestore();
    }
  });

  it("reloads after an agent-time edit and preserves that edit", async () => {
    await seedAreas(4);
    const plan = {
      categories: [
        { title: "Front half", purpose: "First two.", pages: ["P0", "P1"] },
        { title: "Back half", purpose: "Last two.", pages: ["P2", "P3"] },
      ],
    };
    let edited = false;
    const agent: Agent = {
      id: "fake",
      version: "test",
      model: null,
      effort: null,
      toolChannel: null,
      async invoke() {
        if (!edited) {
          edited = true;
          const current = await readPage("area-0", wikiDir);
          await writePage(
            "area-0",
            current!.source.replace("Area 0 groups", "Intervening edit groups"),
            { wikiDir, overwrite: true },
          );
        }
        return { stdout: fence(JSON.stringify(plan)), stderr: "", code: 0 };
      },
    };
    const load = vi.spyOn(wikiPages, "loadPageDocs");
    try {
      const result = await rebalanceCategories({
        wikiDir,
        agent,
        cwd: root,
        authority: "human",
      git: testGit,
        targetRootCount: 3,
      });
      expect(result.ok).toBe(true);
      // Initial planning snapshot + fingerprint-mismatch fallback in apply.
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      load.mockRestore();
    }

    const area = (await loadPageDocs(wikiDir)).find((doc) => doc.id === "ID_0");
    expect(area?.body).toContain("Intervening edit groups");
  });
});

const catPage = (id: string, title: string) =>
  joinPage(
    { id, title, type: "overview", role: "category", provenance: "structural", generated_at_sha: "abc1234", references: [] },
    `${title} shelf.\n`,
  );

const filedAreaPage = (id: string, title: string, path: string, parent: string | null) =>
  joinPage(
    {
      id,
      title,
      type: "overview",
      role: "area",
      ...(parent ? { parent } : {}),
      generated_at_sha: "abc1234",
      references: [{ kind: "file", path }],
    },
    `${title} area.\n`,
  );

const contentPage = (id: string, title: string, path: string, parent: string | null) =>
  joinPage(
    {
      id,
      title,
      type: "module",
      role: "content",
      ...(parent ? { parent } : {}),
      generated_at_sha: "abc1234",
      references: [{ kind: "file", path }],
    },
    `${title} content.\n`,
  );

describe("rebalanceCategories (2c — id-preserving maintenance)", () => {
  let root: string;
  let wikiDir: string;
  beforeEach(async () => {
    root = await scratchDir("codewiki-rebal-");
    testGit = stampingGit({ cwd: root }).git;
    wikiDir = join(root, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
    // Existing tier: CAT_COV{area-0,area-1}, CAT_OLD{area-2}; a new unfiled area-3.
    await writePage("coverage-shelf", catPage("CAT_COV", "Coverage"), { wikiDir });
    await writePage("old-cat", catPage("CAT_OLD", "Old shelf"), { wikiDir });
    await writePage("area-0", filedAreaPage("ID_0", "Cov dashboard", "src/a0.ts", "CAT_COV"), { wikiDir });
    await writePage("area-1", filedAreaPage("ID_1", "Live coverage", "src/a1.ts", "CAT_COV"), { wikiDir });
    await writePage("area-2", filedAreaPage("ID_2", "Planning", "src/a2.ts", "CAT_OLD"), { wikiDir });
    await writePage("area-3", filedAreaPage("ID_3", "Fresh subsystem", "src/a3.ts", null), { wikiDir });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("preserves a matched Category id, creates the new one, dissolves the orphan", async () => {
    // A0,A1,A2 → the (persisting) coverage shelf; A3 → a brand-new shelf.
    const plan = {
      categories: [
        { title: "Coverage & planning", purpose: "Coverage + planning.", pages: ["P0", "P1", "P2"] },
        { title: "Fresh systems", purpose: "New area.", pages: ["P3"] },
      ],
    };
    const agent = createFakeAgent({ respond: fence(JSON.stringify(plan)) });
    const r = await rebalanceCategories({ wikiDir, agent, cwd: root, authority: "human", git: testGit, targetRootCount: 3 });

    expect(r.ok).toBe(true);
    if (r.ok && r.status === "applied") {
      expect(r.reused).toEqual(["CAT_COV"]);
      expect(r.dissolved).toEqual(["CAT_OLD"]);
      expect(r.created).toHaveLength(1);

      const docs = await loadPageDocs(wikiDir);
      const byId = new Map(docs.map((d) => [d.id, d]));
      // CAT_COV kept its id, refreshed its title.
      expect(byId.get("CAT_COV")!.data.title).toBe("Coverage & planning");
      // CAT_OLD was deleted.
      expect(byId.has("CAT_OLD")).toBe(false);
      // The moved and the new areas are filed correctly.
      expect(byId.get("ID_2")!.data.parent).toBe("CAT_COV");
      expect(byId.get("ID_3")!.data.parent).toBe(r.created[0].id);

      const map = await readCommittedRoutingMap(wikiDir);
      expect(map?.pages.map((entry) => entry.id)).toContain("CAT_COV");
      expect(map?.pages.map((entry) => entry.id)).toContain(r.created[0].id);
      expect(map?.pages.map((entry) => entry.id)).not.toContain("CAT_OLD");
    }
  });

  it("maintains an existing Category tier even below the initial size gate", async () => {
    const plan = {
      categories: [
        {
          title: "Combined systems",
          purpose: "All current top-level Pages.",
          pages: ["P0", "P1", "P2", "P3"],
        },
      ],
    };
    const agent = createFakeAgent({ respond: fence(JSON.stringify(plan)) });
    const result = await rebalanceCategories({
      wikiDir,
      agent,
      cwd: root,
      authority: "human",
      git: testGit,
      targetRootCount: 7,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("applied");
    expect(agent.calls).toHaveLength(1);
    const docs = await loadPageDocs(wikiDir);
    const categoryIds = new Set(
      docs
        .filter((doc) => doc.data.role === "category")
        .map((doc) => doc.id),
    );
    expect(
      docs
        .filter((doc) => doc.data.role !== "category")
        .every((doc) => categoryIds.has(doc.data.parent as string)),
    ).toBe(true);
  });

  it("categorizes every top-level page and preserves content roles", async () => {
    await writePage(
      "content-child",
      contentPage("CONTENT_CHILD", "Existing shelf entry", "src/child.ts", "CAT_COV"),
      { wikiDir },
    );
    await writePage(
      "root-content",
      contentPage("CONTENT_ROOT", "Unfiled root", "src/root.ts", null),
      { wikiDir },
    );

    // Candidate order follows the stable slug order: area-0..3, content-child, root-content.
    const plan = {
      categories: [
        {
          title: "Coverage & planning",
          purpose: "Coverage, planning, and their top-level documentation.",
          pages: ["P0", "P1", "P2", "P4", "P5"],
        },
        { title: "Fresh systems", purpose: "New subsystem.", pages: ["P3"] },
      ],
    };
    const agent = createFakeAgent({ respond: fence(JSON.stringify(plan)) });
    const r = await rebalanceCategories({
      wikiDir,
      agent,
      cwd: root,
      authority: "human",
      git: testGit,
      targetRootCount: 3,
      maxAttempts: 1,
    });

    expect(r.ok).toBe(true);
    if (r.ok && r.status === "applied") {
      const docs = await loadPageDocs(wikiDir);
      const byId = new Map(docs.map((d) => [d.id, d]));
      expect(byId.get("CONTENT_CHILD")!.data.parent).toBe("CAT_COV");
      expect(byId.get("CONTENT_ROOT")!.data.parent).toBe("CAT_COV");
      expect(byId.get("CONTENT_CHILD")!.data.role).toBe("content");
      expect(byId.get("CONTENT_ROOT")!.data.role).toBe("content");
    }
  });
});
