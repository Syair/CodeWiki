import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stampingGit } from "@/test/stamping-git";
import { splitPage } from "@/lib/drift/frontmatter";
import { readPage, WIKI_DIR } from "./read";
import { applyAreaRefresh } from "./refresh-areas-apply";
import type { AreaRefreshPlan } from "./refresh-areas";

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
  const root = await mkdtemp(join(tmpdir(), "codewiki-refresh-areas-"));
  const wikiDir = join(root, WIKI_DIR);
  await mkdir(wikiDir, { recursive: true });
  for (const [slug, source] of Object.entries(files)) {
    await writeFile(join(wikiDir, `${slug}.mdx`), source);
  }
  return root;
}

/**
 * These fixtures are plain temp dirs; the fake supplies an anchor on
 * origin/main (ADR-0059, I2), whose work tree is the seeded root.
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

    const result = await applyAreaRefresh({
      wikiDir: join(root, WIKI_DIR),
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
    });

    expect(result.assigned).toBe(1);
    expect(result.created).toHaveLength(1);
    expect(result.map.byFile["src/new.ts"]).toEqual(["AREA_A"]);
    expect(result.map.byFile["src/skip.ts"]).toBeUndefined();
    expect(result.map.byFile["src/fresh.ts"]).toEqual([result.created[0].id]);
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
});
