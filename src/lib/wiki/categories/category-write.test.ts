import { access, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { GitPort } from "@/lib/git";
import { stampingGit } from "@/test/stamping-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { joinPage } from "@/lib/wiki/page/frontmatter";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { writePage } from "@/test/page-file";
import * as publication from "@/lib/wiki/publication/publication";
import { loadPageDocs } from "@/lib/wiki/store/wiki-pages";
import { pageInputsFromDisk, buildRoutingMap } from "@/lib/wiki/store/routing-map";
import { roleOf } from "@/lib/wiki/page/schema";
import { validateForest, type ForestNode } from "@/lib/wiki/page/navigation-forest";
import { applyRebalance } from "./category-write";
import { scratchDir } from "@/test/scratch-dir";
import { stateChartBody } from "@/test/state-chart-page";
import { holdWikiLock, pastPlainWriteWait } from "@/test/hold-wiki-lock";

// Every Page removal goes through the wiki transaction, the one
// place a slug is validated before a filesystem path is derived from it. The
// record is what keeps the dissolve path from quietly regressing to a raw
// `unlink(doc.path)` — a behavioural assertion cannot tell the two apart.
const removals = vi.hoisted(() => [] as string[]);

// Called through. A carry (a re-parent, a rebound link) judges nothing against
// its prior, so only the prior each write hands Publication shows that it
// names the Page it read; and only when the pass is judged shows
// that it is judged whole, before any Page of it lands.
vi.mock("@/lib/wiki/publication/publication", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki/publication/publication")>();
  return {
    ...actual,
    prepareStructural: vi.fn(actual.prepareStructural),
    openWikiTransaction: (...args: Parameters<typeof actual.openWikiTransaction>) => {
      const transaction = actual.openWikiTransaction(...args);
      return {
        ...transaction,
        delete: (slug: string) => {
          removals.push(slug);
          transaction.delete(slug);
        },
      };
    },
  };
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
 * origin/main (I2), whose work tree is each test's own root.
 */
let testGit: GitPort;

/** A fresh seed: a rebalance with no existing Category to reuse or dissolve. */
function seedCategories(
  input: Omit<Parameters<typeof applyRebalance>[0], "matches" | "dissolved">,
) {
  return applyRebalance({ ...input, matches: input.plan.categories.map(() => null), dissolved: [] });
}

describe("Category seed (structural write)", () => {
  let root: string;
  let wikiDir: string;
  beforeEach(async () => {
    root = await scratchDir("codewiki-cat-");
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
    const { created } = await seedCategories({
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

  it("waits out a writer holding the lock past a plain write's wait, never filing unlocked", async () => {
    // A pass decides its tier from the corpus it read under the lock; reading
    // and writing while another writer still holds it builds the tier on a
    // corpus that writer is changing.
    const release = await holdWikiLock(wikiDir);
    let settled = false;
    const applying = seedCategories({
      wikiDir,
      cwd: root,
      authority: "human",
      git: testGit,
      plan: { categories: [{ title: "Drift", purpose: "Keeping pages fresh.", pageIds: ["ID_C"] }] },
    }).finally(() => {
      settled = true;
    });
    await pastPlainWriteWait();
    expect(settled).toBe(false);
    expect((await loadPageDocs(wikiDir)).map((doc) => doc.data.parent ?? null)).toEqual([null, null, null]);
    await release();
    const { created } = await applying;
    expect(created).toHaveLength(1);
  });

  it("produces a forest that passes the invariants", async () => {
    await seedCategories({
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

  it("reports the forest violations a pass leaves, as every structural change does", async () => {
    // Filing one Area of three leaves the other two at root while a Category
    // tier exists. The pass still lands (refusal belongs at the op), but the
    // structural commit's backstop must say so rather than stay silent.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await seedCategories({
        wikiDir,
        cwd: root,
        authority: "human",
        git: testGit,
        plan: { categories: [{ title: "Drift", purpose: "Freshness.", pageIds: ["ID_C"] }] },
      });
      const reports = warn.mock.calls.map((call) => String(call[0]));
      expect(reports.some((report) => report.includes("area-unfiled-while-categorized"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("persists the detected trunk for a person's pass, never for an Unattended one", async () => {
    // `pnpm categorize` off a TTY runs Unattended, and an
    // Unattended run never persists auto-detected policy.
    const plan = {
      categories: [{ title: "Coverage", purpose: "Coverage.", pageIds: ["ID_A", "ID_B"] }],
    };
    await seedCategories({ wikiDir, cwd: root, authority: "unattended", git: testGit, plan });
    await expect(access(join(wikiDir, "policy.json"))).rejects.toMatchObject({ code: "ENOENT" });

    await seedCategories({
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

  it("never mints a Category over a Page whose frontmatter does not parse", async () => {
    // Not a doc (its type fails the schema), so its slug looks free to the
    // corpus; its evidence and its body are still a human's, never judged.
    const handWritten = [
      "---",
      "title: Security",
      "type: not-a-type",
      "generated_at_sha: 0123456789ab",
      "references:",
      "  - kind: file",
      "    path: src/auth.ts",
      "    located_at: 0123456789ab",
      "---",
      "",
      "What I meant this Page to be.",
      "",
    ].join("\n");
    await writeFile(join(wikiDir, "security.mdx"), handWritten, "utf8");
    expect((await loadPageDocs(wikiDir)).some((doc) => doc.slug === "security")).toBe(false);

    const { created } = await seedCategories({
      wikiDir,
      cwd: root,
      authority: "human",
      git: testGit,
      plan: { categories: [{ title: "Security", purpose: "Security.", pageIds: ["ID_A"] }] },
    });

    expect(created.map((category) => category.slug)).toEqual(["security-2"]);
    expect(await readFile(join(wikiDir, "security.mdx"), "utf8")).toBe(handWritten);
  });
});

describe("applyRebalance cross-link integrity", () => {
  let root: string;
  let wikiDir: string;

  beforeEach(async () => {
    root = await scratchDir("codewiki-rebalance-links-");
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
    removals.length = 0;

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

    // Removed by slug through the wiki transaction, not by a raw path unlink,
    // so the slug validation and the write lock both apply.
    expect(removals).toEqual(["category-b"]);
    await expect(
      access(join(wikiDir, "category-b.mdx")),
    ).rejects.toThrow();
  });

  const rebalance = (git: GitPort) =>
    applyRebalance({
      wikiDir,
      cwd: root,
      authority: "human",
      git,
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

  it("judges every Page of the pass once, against its bytes on disk, before writing any", async () => {
    // Area A is touched twice in this pass (re-filed, then its link to the
    // dissolved Category rebound): one write, judged against the bytes the
    // pass read, never against what an earlier write of its own left.
    const prepareStructural = vi.mocked(publication.prepareStructural);
    prepareStructural.mockClear();
    const original = prepareStructural.getMockImplementation()!;
    const before = await wikiFiles(wikiDir);
    const seen: Array<{ slug: string; prior: string | null; onDisk: string | null }> = [];
    let unwrittenWhenJudged = false;
    prepareStructural.mockImplementation(async (drafts, target) => {
      unwrittenWhenJudged = JSON.stringify(await wikiFiles(wikiDir)) === JSON.stringify(before);
      for (const draft of drafts) {
        const path = join(wikiDir, `${draft.slug}.mdx`);
        seen.push({
          slug: draft.slug,
          prior: draft.prior,
          onDisk: existsSync(path) ? readFileSync(path, "utf8") : null,
        });
      }
      return original(drafts, target);
    });
    try {
      await rebalance(testGit);
    } finally {
      prepareStructural.mockImplementation(original);
    }

    expect(prepareStructural).toHaveBeenCalledTimes(1);
    expect(unwrittenWhenJudged).toBe(true);
    // The dissolved Category is deleted, never written first.
    expect(seen.map(({ slug }) => slug).sort()).toEqual(["area-a", "area-b", "category-a"]);
    for (const { slug, prior, onDisk } of seen) {
      expect(onDisk, slug).not.toBeNull();
      expect(prior, slug).toBe(onDisk);
    }
  });

  // A Category's body is the purpose line an Agent wrote for it, so a State
  // chart in that line is an Agent authoring one.
  it.each([
    ["seeds", [null, "CAT_B"]],
    ["rewrites in place", ["CAT_A", "CAT_B"]],
  ] as const)("refuses a pass that %s a Category from a purpose holding a State chart, writing nothing", async (_how, matches) => {
    const before = await wikiFiles(wikiDir);

    await expect(
      applyRebalance({
        wikiDir,
        cwd: root,
        authority: "human",
        git: testGit,
        plan: {
          categories: [
            { title: "Category A", purpose: stateChartBody(), pageIds: ["AREA_A"] },
            { title: "Category B", purpose: "The second category.", pageIds: ["AREA_B"] },
          ],
        },
        matches: [...matches],
        dissolved: matches[0] === null ? ["CAT_A"] : [],
      }),
    ).rejects.toThrow(/may not add or change a State chart \("sign-in"\)/);

    expect(await wikiFiles(wikiDir)).toEqual(before);
  });

  it("judges a Category rewritten in place against its Page on disk, writing nothing when it is newer", async () => {
    const tip = stampingGit({ cwd: root, extraCommits: 1 });
    const categoryPath = join(wikiDir, "category-a.mdx");
    const newer = (await readFile(categoryPath, "utf8")).replace(
      "generated_at_sha: old0000",
      `generated_at_sha: ${tip.stamp}`,
    );
    await writePage("category-a", newer, { wikiDir, overwrite: true });
    const before = await pages(wikiDir);

    await expect(
      rebalance(stampingGit({ cwd: root, extraCommits: 1, behind: 1 }).git),
    ).rejects.toThrow(/category-a: This Page holds evidence newer than/);
    expect(await pages(wikiDir)).toEqual(before);
  });

  it("writes nothing of a pass whose later Category is refused, not even the Categories before it", async () => {
    // A new Category planned ahead of a reused one that is Checkout behind:
    // were the pass published Page by Page, the new Category and its member
    // would land, with the trunk its anchor detected, before the refusal.
    const tip = stampingGit({ cwd: root, extraCommits: 1 });
    const categoryPath = join(wikiDir, "category-a.mdx");
    await writePage(
      "category-a",
      (await readFile(categoryPath, "utf8")).replace(
        "generated_at_sha: old0000",
        `generated_at_sha: ${tip.stamp}`,
      ),
      { wikiDir, overwrite: true },
    );
    const before = await wikiFiles(wikiDir);

    await expect(
      applyRebalance({
        wikiDir,
        cwd: root,
        authority: "human",
        git: stampingGit({ cwd: root, extraCommits: 1, behind: 1 }).git,
        plan: {
          categories: [
            { title: "Brand new category", purpose: "Something new.", pageIds: ["AREA_B"] },
            { title: "Category A", purpose: "The first category.", pageIds: ["AREA_A"] },
          ],
        },
        matches: [null, "CAT_A"],
        dissolved: ["CAT_B"],
      }),
    ).rejects.toThrow(/category-a: This Page holds evidence newer than/);

    // No Category created, no member re-filed, no link rebound, nothing
    // dissolved, and no policy.json: byte for byte the wiki dir it found.
    expect(await wikiFiles(wikiDir)).toEqual(before);
  });

  it("refuses an Unattended pass that would rewrite a Category in place, writing nothing", async () => {
    // An Unattended run creates Pages but never rewrites one, and a
    // reused Category is retitled, re-introduced and restamped.
    const before = await wikiFiles(wikiDir);
    await expect(
      applyRebalance({
        wikiDir,
        cwd: root,
        authority: "unattended",
        git: testGit,
        plan: {
          categories: [
            { title: "Brand new category", purpose: "Something new.", pageIds: ["AREA_B"] },
            { title: "Category A", purpose: "The first category.", pageIds: ["AREA_A"] },
          ],
        },
        matches: [null, "CAT_A"],
        dissolved: ["CAT_B"],
      }),
    ).rejects.toThrow(/category-a: An Unattended run may create Pages but never rewrite an existing one/);
    expect(await wikiFiles(wikiDir)).toEqual(before);

    // Creating Categories and re-filing Pages under them stays open to it.
    const { created } = await applyRebalance({
      wikiDir,
      cwd: root,
      authority: "unattended",
      git: testGit,
      plan: {
        categories: [
          { title: "Brand new category", purpose: "Something new.", pageIds: ["AREA_A", "AREA_B"] },
        ],
      },
      matches: [null],
      dissolved: [],
    });
    expect(created).toHaveLength(1);
    const docs = await loadPageDocs(wikiDir);
    expect(docs.find((doc) => doc.id === "AREA_A")?.data.parent).toBe(created[0].id);
    expect(docs.find((doc) => doc.id === "CAT_A")?.source).toBe(before["category-a.mdx"]);
  });
});

/**
 * Every file under the wiki dir, path to bytes: the Pages and whatever a write
 * persists beside them (policy.json above all).
 */
async function wikiFiles(wikiDir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of (await readdir(wikiDir, { recursive: true, withFileTypes: true }))
    .filter((dirent) => dirent.isFile())
    .map((dirent) => join(dirent.parentPath, dirent.name))
    .sort()) {
    out[relative(wikiDir, entry)] = await readFile(entry, "utf8");
  }
  return out;
}

/** Every Page in the wiki dir, file name to bytes. */
async function pages(wikiDir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await readdir(wikiDir)).filter((file) => file.endsWith(".mdx")).sort()) {
    out[name] = await readFile(join(wikiDir, name), "utf8");
  }
  return out;
}
