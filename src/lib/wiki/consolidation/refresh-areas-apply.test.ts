import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stampingGit } from "@/test/stamping-git";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import * as publication from "@/lib/wiki/publication/publication";
import { readPage } from "@/lib/wiki/store/read";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { applyAreaRefresh } from "./refresh-areas-apply";
import type { AreaRefreshPlan } from "./refresh-areas";
import { scratchDir } from "@/test/scratch-dir";
import { stateChartBody } from "@/test/state-chart-page";

// Called through, so a test can see which prior each Area write names.
vi.mock("@/lib/wiki/publication/publication", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki/publication/publication")>();
  return { ...actual, prepareStructural: vi.fn(actual.prepareStructural) };
});

function page(input: {
  id: string;
  title: string;
  role?: string;
  parent?: string;
  files?: string[];
  body?: string;
}): string {
  const references = (input.files ?? [])
    .map((path) => `  - kind: file\n    path: ${path}`)
    .join("\n");
  return [
    "---",
    `id: ${input.id}`,
    `title: ${input.title}`,
    "type: overview",
    ...(input.role ? [`role: ${input.role}`] : []),
    ...(input.parent ? [`parent: ${input.parent}`] : []),
    "generated_at_sha: abc1234",
    references ? `references:\n${references}` : "references: []",
    "---",
    "",
    input.body ?? "Body.",
    "",
  ].join("\n");
}

async function seed(files: Record<string, string>): Promise<string> {
  const root = await scratchDir("codewiki-refresh-areas-");
  const wikiDir = join(root, WIKI_DIR);
  await mkdir(wikiDir, { recursive: true });
  for (const [slug, source] of Object.entries(files)) {
    await writeFile(join(wikiDir, `${slug}.mdx`), source);
  }
  return root;
}

/**
 * These fixtures are plain temp dirs; the fake supplies an anchor on
 * origin/main (I2), whose work tree is the seeded root.
 */
const testGit = (root: string) => stampingGit({ cwd: root }).git;

describe("applyAreaRefresh", () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("applies only the approved incremental assignments and creates reviewed Areas", async () => {
    root = await seed({
      alpha: page({
        id: "AREA_A",
        title: "Alpha",
        role: "area",
        files: ["src/a.ts"],
      }),
    });
    const plan: AreaRefreshPlan = {
      strategy: "assign",
      beforeUnmapped: 3,
      afterUnmapped: 0,
      assignments: [
        { path: "src/new.ts", areaId: "AREA_A", areaTitle: "Alpha", weight: 4 },
        { path: "src/skip.ts", areaId: "AREA_A", areaTitle: "Alpha", weight: 2 },
      ],
      newAreas: [{ key: "new-0", files: ["src/fresh.ts"] }],
      reclusteredAreas: [],
      dissolvedAreas: [],
      possiblyMisparentedPages: [],
    };

    const wikiDir = join(root, WIKI_DIR);
    const priors = recordPriors(wikiDir);
    const result = await applyAreaRefresh({
      authority: "human",
      wikiDir,
      plan,
      names: [
        {
          key: "new-0",
          title: "Fresh subsystem",
          purpose: "Owns the fresh subsystem.",
          files: ["src/fresh.ts"],
        },
      ],
      cwd: root,
      git: testGit(root),
      selectedAssignments: ["src/new.ts"],
      selectedNewAreas: ["new-0"],
      now: new Date("2026-01-02T03:04:05.000Z"),
    }).finally(priors.stop);

    expect(result.assigned).toBe(1);
    expect(result.created).toHaveLength(1);
    expect(result.map.byFile["src/new.ts"]).toEqual(["AREA_A"]);
    expect(result.map.byFile["src/skip.ts"]).toBeUndefined();
    expect(result.map.byFile["src/fresh.ts"]).toEqual([result.created[0].id]);

    // The existing Area is judged against its bytes on disk; the
    // new one, not on disk yet, against nothing.
    expect(priors.seen).toHaveLength(2);
    const existing = priors.seen.find(({ slug }) => slug === "alpha")!;
    const created = priors.seen.find(({ slug }) => slug !== "alpha")!;
    expect(existing.prior).not.toBeNull();
    expect(existing.prior).toBe(existing.onDisk);
    expect(created).toMatchObject({ prior: null, onDisk: null });
  });

  describe("a State chart", () => {
    const plan = (overrides: Partial<AreaRefreshPlan>): AreaRefreshPlan => ({
      strategy: "assign",
      beforeUnmapped: 1,
      afterUnmapped: 0,
      assignments: [],
      newAreas: [],
      reclusteredAreas: [],
      dissolvedAreas: [],
      possiblyMisparentedPages: [],
      ...overrides,
    });

    it("is refused in the purpose an Agent wrote for a new Area, writing nothing", async () => {
      root = await seed({
        alpha: page({ id: "AREA_A", title: "Alpha", role: "area", files: ["src/a.ts"] }),
      });
      const wikiDir = join(root, WIKI_DIR);
      const before = await snapshot(wikiDir);

      await expect(
        applyAreaRefresh({
          authority: "human",
          wikiDir,
          plan: plan({ newAreas: [{ key: "new-0", files: ["src/fresh.ts"] }] }),
          names: [
            { key: "new-0", title: "Fresh subsystem", purpose: stateChartBody(), files: ["src/fresh.ts"] },
          ],
          cwd: root,
          git: testGit(root),
        }),
      ).rejects.toThrow(/may not add or change a State chart \("sign-in"\)/);

      expect(await snapshot(wikiDir)).toEqual(before);
    });

    it("stays in an Area written by hand whose jurisdiction is rewritten", async () => {
      root = await seed({
        alpha: page({
          id: "AREA_A",
          title: "Alpha",
          role: "area",
          files: ["src/a.ts"],
          body: stateChartBody(),
        }),
      });
      const wikiDir = join(root, WIKI_DIR);

      const result = await applyAreaRefresh({
        authority: "human",
        wikiDir,
        plan: plan({
          assignments: [{ path: "src/new.ts", areaId: "AREA_A", areaTitle: "Alpha", weight: 4 }],
        }),
        names: [],
        cwd: root,
        git: testGit(root),
      });

      expect(result.assigned).toBe(1);
      expect(result.map.byFile["src/new.ts"]).toEqual(["AREA_A"]);
      expect((await readPage("alpha", wikiDir))?.source).toContain(stateChartBody().trim());
    });
  });

  it("applies a re-cluster as one write, preserving the survivor and rewriting the dissolved id", async () => {
    root = await seed({
      keep: page({
        id: "AREA_KEEP",
        title: "Keep",
        role: "area",
        files: ["src/a.ts"],
      }),
      old: page({
        id: "AREA_OLD",
        title: "Old",
        role: "area",
        files: ["src/b.ts"],
      }),
      detail: page({
        id: "DETAIL",
        title: "Detail",
        parent: "AREA_OLD",
        body: '<CrossLink id="AREA_OLD" page="Old" />',
      }),
    });
    const plan: AreaRefreshPlan = {
      strategy: "recluster",
      beforeUnmapped: 1,
      afterUnmapped: 0,
      assignments: [],
      newAreas: [],
      reclusteredAreas: [
        {
          areaId: "AREA_KEEP",
          title: "Keep",
          slug: "keep",
          files: ["src/a.ts", "src/b.ts", "src/new.ts"],
          added: ["src/b.ts", "src/new.ts"],
          removed: [],
          overlap: 1 / 3,
        },
      ],
      dissolvedAreas: [
        {
          areaId: "AREA_OLD",
          title: "Old",
          successor: { kind: "existing", areaId: "AREA_KEEP" },
        },
      ],
      possiblyMisparentedPages: [],
    };

    const result = await applyAreaRefresh({
      authority: "human",
      wikiDir: join(root, WIKI_DIR),
      plan,
      names: [],
      cwd: root,
      git: testGit(root),
    });

    expect(await readPage("old", join(root, WIKI_DIR))).toBeNull();
    const detail = splitPage(
      (await readPage("detail", join(root, WIKI_DIR)))!.source,
    )!;
    expect(detail.frontmatter.parent).toBe("AREA_KEEP");
    expect(detail.body).toContain('id="AREA_KEEP"');
    expect(result.map.byFile["src/new.ts"]).toEqual(["AREA_KEEP"]);
    expect(result.dissolved).toEqual(["AREA_OLD"]);
  });

  it("re-anchors a survivor that also carries a link to the dissolved Area", async () => {
    // The survivor is touched twice: its jurisdiction is rewritten, and its
    // body links to the Area being dissolved. The jurisdiction edit is the
    // stronger claim — downgrading it to a link rewrite would publish the new
    // file set with hash-less citations against an unadvanced anchor.
    root = await seed({
      keep: page({
        id: "AREA_KEEP",
        title: "Keep",
        role: "area",
        files: ["src/a.ts"],
        body: 'Superseding <CrossLink id="AREA_OLD" page="Old" />.',
      }),
      old: page({ id: "AREA_OLD", title: "Old", role: "area", files: ["src/b.ts"] }),
    });
    const wikiDir = join(root, WIKI_DIR);
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "b.ts"), "export const b = 1;\n", "utf8");

    const before = splitPage((await readPage("keep", wikiDir))!.source)!;
    expect(before.frontmatter.generated_at_sha).toBe("abc1234");

    await applyAreaRefresh({
      authority: "human",
      wikiDir,
      plan: {
        strategy: "recluster",
        beforeUnmapped: 0,
        afterUnmapped: 0,
        assignments: [],
        newAreas: [],
        reclusteredAreas: [
          {
            areaId: "AREA_KEEP",
            title: "Keep",
            slug: "keep",
            files: ["src/a.ts", "src/b.ts"],
            added: ["src/b.ts"],
            removed: [],
            overlap: 0.5,
          },
        ],
        dissolvedAreas: [
          { areaId: "AREA_OLD", title: "Old", successor: null },
        ],
        possiblyMisparentedPages: [],
      },
      names: [],
      cwd: root,
      git: testGit(root),
    });

    const after = splitPage((await readPage("keep", wikiDir))!.source)!;
    // The link was still rewritten…
    expect(after.body).not.toContain("AREA_OLD");
    // …and the jurisdiction edit still re-anchored and captured its evidence.
    expect(after.frontmatter.generated_at_sha).toBe(stampingGit({ cwd: root }).stamp);
    const added = after.frontmatter.references.find((ref) => ref.path === "src/b.ts");
    expect(added?.body_hash).toEqual(expect.any(String));
  });

  it("judges a re-clustered Area by its Page on disk, and one Checkout-behind Area refuses the whole apply", async () => {
    // The survivor's Reference was re-pointed at the trunk's tip; this
    // checkout is one commit behind it. The re-cluster rebuilds the Area's
    // References from its file list, so only the Page on disk still names
    // that Location commit: I6 reads it there.
    const tip = stampingGit({ cwd: tmpdir(), extraCommits: 1 });
    root = await seed({
      keep: page({ id: "AREA_KEEP", title: "Keep", role: "area", files: ["src/a.ts"] }).replace(
        "    path: src/a.ts",
        `    path: src/a.ts\n    located_at: ${tip.stamp}`,
      ),
      old: page({ id: "AREA_OLD", title: "Old", role: "area", files: ["src/b.ts"] }),
      detail: page({
        id: "DETAIL",
        title: "Detail",
        parent: "AREA_OLD",
        body: '<CrossLink id="AREA_OLD" page="Old" />',
      }),
    });
    const wikiDir = join(root, WIKI_DIR);
    const before = await snapshot(wikiDir);

    await expect(
      applyAreaRefresh({
        authority: "human",
        wikiDir,
        plan: {
          strategy: "recluster",
          beforeUnmapped: 0,
          afterUnmapped: 0,
          assignments: [],
          newAreas: [],
          reclusteredAreas: [
            {
              areaId: "AREA_KEEP",
              title: "Keep",
              slug: "keep",
              files: ["src/a.ts", "src/b.ts"],
              added: ["src/b.ts"],
              removed: [],
              overlap: 0.5,
            },
          ],
          dissolvedAreas: [
            {
              areaId: "AREA_OLD",
              title: "Old",
              successor: { kind: "existing", areaId: "AREA_KEEP" },
            },
          ],
          possiblyMisparentedPages: [],
        },
        names: [],
        cwd: root,
        git: stampingGit({ cwd: root, extraCommits: 1, behind: 1 }).git,
      }),
    ).rejects.toThrow(/keep: This Page holds evidence newer than/);
    // A refusal, not a failure: the route answers it with its remedy (409),
    // where a plain Error would read as an internal one.
    await expect(
      applyAreaRefresh({
        authority: "human",
        wikiDir,
        plan: {
          strategy: "recluster",
          beforeUnmapped: 0,
          afterUnmapped: 0,
          assignments: [],
          newAreas: [],
          reclusteredAreas: [
            {
              areaId: "AREA_KEEP",
              title: "Keep",
              slug: "keep",
              files: ["src/a.ts"],
              added: [],
              removed: [],
              overlap: 1,
            },
          ],
          dissolvedAreas: [],
          possiblyMisparentedPages: [],
        },
        names: [],
        cwd: root,
        git: stampingGit({ cwd: root, extraCommits: 1, behind: 1 }).git,
      }),
    ).rejects.toMatchObject({ name: "StructuralRefusal", code: "checkout-behind" });

    // Nothing moved: not the survivor, not the dissolved Area, not its child.
    expect(await snapshot(wikiDir)).toEqual(before);
  });

  it("never creates an Area over a Page whose frontmatter does not parse", async () => {
    const handWritten = [
      "---",
      "title: Fresh subsystem",
      "type: not-a-type",
      "generated_at_sha: 0123456789ab",
      "---",
      "",
      "What I meant this Page to be.",
      "",
    ].join("\n");
    root = await seed({
      alpha: page({ id: "AREA_A", title: "Alpha", role: "area", files: ["src/a.ts"] }),
      "fresh-subsystem": handWritten,
    });
    const wikiDir = join(root, WIKI_DIR);

    const result = await applyAreaRefresh({
      authority: "human",
      wikiDir,
      plan: {
        strategy: "assign",
        beforeUnmapped: 1,
        afterUnmapped: 0,
        assignments: [],
        newAreas: [{ key: "new-0", files: ["src/fresh.ts"] }],
        reclusteredAreas: [],
        dissolvedAreas: [],
        possiblyMisparentedPages: [],
      },
      names: [
        { key: "new-0", title: "Fresh subsystem", purpose: "Owns the fresh subsystem.", files: ["src/fresh.ts"] },
      ],
      cwd: root,
      git: testGit(root),
    });

    expect(result.created.map((area) => area.slug)).toEqual(["fresh-subsystem-2"]);
    expect(await readFile(join(wikiDir, "fresh-subsystem.mdx"), "utf8")).toBe(handWritten);
  });
});

/**
 * Record, for every draft handed to Publication, the prior it names and the
 * Page's bytes on disk at that moment. `stop` restores the plain call-through.
 */
function recordPriors(wikiDir: string) {
  const prepareStructural = vi.mocked(publication.prepareStructural);
  const original = prepareStructural.getMockImplementation()!;
  const seen: Array<{ slug: string; prior: string | null; onDisk: string | null }> = [];
  prepareStructural.mockImplementation(async (drafts, target) => {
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
  return { seen, stop: () => void prepareStructural.mockImplementation(original) };
}

/** Every Page in the wiki dir, file name to bytes: what a refused apply must leave alone. */
async function snapshot(wikiDir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await readdir(wikiDir)).filter((file) => file.endsWith(".mdx")).sort()) {
    out[name] = await readFile(join(wikiDir, name), "utf8");
  }
  return out;
}
