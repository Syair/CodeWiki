import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitPort } from "@/lib/git";
import { stampingGit } from "@/test/stamping-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { joinPage } from "@/lib/drift/frontmatter";
import { WIKI_DIR } from "./read";
import { writePage } from "./write";
import * as writeModule from "./write";
import { loadPageDocs } from "./wiki-pages";
import { pageInputsFromDisk, buildRoutingMap } from "./routing-map";
import { roleOf } from "./schema";
import { validateForest, type ForestNode } from "./categories";
import { applyCategoryPlan, applyRebalance } from "./category-write";

// ADR-0047: every Page removal goes through `deletePage`, which is the one
// place a slug is validated before a filesystem path is derived from it. The
// spy is what keeps the dissolve path from quietly regressing to a raw
// `unlink(doc.path)` — a behavioural assertion cannot tell the two apart.
vi.mock("./write", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./write")>();
  return { ...actual, deletePage: vi.fn(actual.deletePage) };
});

const areaPage = (id: string, title: string, refs: string[]) =>
  joinPage(
    {
      id,
      title,
      type: "overview",
      role: "area",
      generated_at_sha: "abc1234",
      references: refs.map((path) => ({ kind: "file", path })),
    },
    `Overview of ${title}.\n`,
  );

/**
 * These fixtures are plain temp dirs; the fake supplies an anchor on
 * origin/main (ADR-0059, I2), whose work tree is each test's own root.
 */
let testGit: GitPort;

describe("applyCategoryPlan (structural write, ADR-0032)", () => {
  let root: string;
  let wikiDir: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "codewiki-cat-"));
    testGit = stampingGit({ cwd: root }).git;
    wikiDir = join(root, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
    await writePage("coverage-dashboard", areaPage("ID_A", "Coverage dashboard", ["src/cov.ts"]), { wikiDir });
    await writePage("live-coverage", areaPage("ID_B", "Live coverage", ["src/live.ts"]), { wikiDir });
    await writePage("drift-detection", areaPage("ID_C", "Drift detection", ["src/drift.ts"]), { wikiDir });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("mints a reference-less category page and re-parents its areas", async () => {
    const { created } = await applyCategoryPlan({
      wikiDir,
      cwd: root,
      authority: "human",
      git: testGit,
      now: new Date("2026-07-14T00:00:00.000Z"),
      plan: {
        categories: [
          { title: "Coverage & planning", purpose: "How the wiki tracks coverage.", pageIds: ["ID_A", "ID_B"] },
          { title: "Drift", purpose: "Keeping pages fresh.", pageIds: ["ID_C"] },
        ],
      },
    });
    expect(created).toHaveLength(2);

    const docs = await loadPageDocs(wikiDir);
    const byId = new Map(docs.map((d) => [d.id, d]));

    const cat = byId.get(created[0].id)!;
    expect(cat.data.role).toBe("category");
    expect(cat.data.type).toBe("overview");
    expect(cat.data.provenance).toBe("structural");
    expect(cat.data.parent).toBeUndefined(); // categories are roots
    expect(cat.data.references).toEqual([]); // reference-less: Coverage never sees it

    // The areas are now filed under their category, with an explicit role.
    expect(byId.get("ID_A")!.data.parent).toBe(created[0].id);
    expect(byId.get("ID_A")!.data.role).toBe("area");
    expect(byId.get("ID_B")!.data.parent).toBe(created[0].id);
    expect(byId.get("ID_C")!.data.parent).toBe(created[1].id);
  });

  it("produces a forest that passes the invariants", async () => {
    await applyCategoryPlan({
      wikiDir,
      cwd: root,
      authority: "human",
      git: testGit,
      plan: {
        categories: [
          { title: "Coverage & planning", purpose: "Coverage.", pageIds: ["ID_A", "ID_B"] },
          { title: "Drift", purpose: "Freshness.", pageIds: ["ID_C"] },
        ],
      },
    });
    const map = buildRoutingMap(await pageInputsFromDisk(wikiDir));
    const nodes: ForestNode[] = map.pages.map((p) => ({
      id: p.id,
      label: p.slug,
      role: roleOf(p),
      parent: p.parent,
      referenceCount: p.references.length,
    }));
    expect(validateForest(nodes)).toEqual([]);
  });

  it("persists the detected trunk for a person's pass, never for an Unattended one", async () => {
    // `pnpm categorize` off a TTY runs Unattended (ADR-0059), and an
    // Unattended run never persists auto-detected policy.
    const plan = {
      categories: [{ title: "Coverage", purpose: "Coverage.", pageIds: ["ID_A", "ID_B"] }],
    };
    await applyCategoryPlan({ wikiDir, cwd: root, authority: "unattended", git: testGit, plan });
    await expect(access(join(wikiDir, "policy.json"))).rejects.toMatchObject({ code: "ENOENT" });

    await applyCategoryPlan({
      wikiDir,
      cwd: root,
      authority: "human",
      git: testGit,
      plan: { categories: [{ title: "Drift", purpose: "Freshness.", pageIds: ["ID_C"] }] },
    });
    expect(JSON.parse(await readFile(join(wikiDir, "policy.json"), "utf8"))).toEqual({
      trunk: "main",
    });
  });
});

describe("applyRebalance cross-link integrity", () => {
  let root: string;
  let wikiDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "codewiki-rebalance-links-"));
    testGit = stampingGit({ cwd: root }).git;
    wikiDir = join(root, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });

    const category = (id: string, title: string) =>
      joinPage(
        {
          id,
          title,
          type: "overview",
          role: "category",
          provenance: "structural",
          generated_at_sha: "old0000",
          references: [],
        },
        `${title}.\n`,
      );
    const child = (id: string, title: string, parent: string, body: string) =>
      joinPage(
        {
          id,
          title,
          type: "overview",
          role: "area",
          parent,
          generated_at_sha: "old0000",
          references: [],
        },
        body,
      );

    await writePage("category-a", category("CAT_A", "Category A"), { wikiDir });
    await writePage("category-b", category("CAT_B", "Category B"), { wikiDir });
    await writePage(
      "area-a",
      child(
        "AREA_A",
        "Area A",
        "CAT_A",
        'See <CrossLink id="CAT_B" page="Category B" />.\n',
      ),
      { wikiDir },
    );
    await writePage(
      "area-b",
      child("AREA_B", "Area B", "CAT_B", "Area B.\n"),
      { wikiDir },
    );
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("repoints inbound links before deleting a dissolved Category", async () => {
    const deletePage = vi.mocked(writeModule.deletePage);
    deletePage.mockClear();

    await applyRebalance({
      wikiDir,
      cwd: root,
      authority: "human",
      git: testGit,
      plan: {
        categories: [
          {
            title: "Combined category",
            purpose: "The combined category.",
            pageIds: ["AREA_A", "AREA_B"],
          },
        ],
      },
      matches: ["CAT_A"],
      dissolved: ["CAT_B"],
    });

    const docs = await loadPageDocs(wikiDir);
    expect(docs.some((doc) => doc.id === "CAT_B")).toBe(false);
    const areaA = docs.find((doc) => doc.id === "AREA_A");
    expect(areaA?.body).toContain('id="CAT_A"');
    expect(areaA?.body).not.toContain('id="CAT_B"');

    // Removed by slug through the Publication-adjacent write seam, not by a
    // raw path unlink, so the slug validation and the write lock both apply.
    expect(deletePage).toHaveBeenCalledTimes(1);
    expect(deletePage).toHaveBeenCalledWith("category-b", { wikiDir });
    await expect(
      access(join(wikiDir, "category-b.mdx")),
    ).rejects.toThrow();
  });
});
