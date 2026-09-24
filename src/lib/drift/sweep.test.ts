/**
 * Selection, not caching (COD-170). What each mode picks — and what it refuses
 * to pick — is the whole public contract of the sweep; the caches, resolver and
 * concurrency behind it are covered by `check.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeGit } from "@/lib/git";
import { sweepDrift } from "./sweep";

let cwd: string;
let wikiDir: string;

const page = (slug: string, paths: string[]) =>
  [
    "---",
    `id: ${slug.toUpperCase().replace(/-/g, "_")}`,
    `title: ${slug}`,
    "type: flow",
    "generated_at_sha: abc1234",
    ...(paths.length
      ? ["references:", ...paths.flatMap((path) => ["  - kind: file", `    path: ${path}`])]
      : ["references: []"]),
    "---",
    "",
    `# ${slug}`,
    "",
  ].join("\n");

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "drift-sweep-"));
  wikiDir = join(cwd, ".codewiki");
  await mkdir(join(cwd, "src"), { recursive: true });
  await mkdir(wikiDir, { recursive: true });
  for (const name of ["a", "b", "c"]) {
    await writeFile(join(cwd, "src", `${name}.ts`), `export const ${name} = 1;\n`, "utf8");
  }
  await writeFile(join(wikiDir, "alpha.mdx"), page("alpha", ["src/a.ts", "src/b.ts"]), "utf8");
  await writeFile(join(wikiDir, "beta.mdx"), page("beta", ["src/b.ts"]), "utf8");
  await writeFile(join(wikiDir, "gamma.mdx"), page("gamma", []), "utf8");
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

const git = () => createFakeGit({ changedFiles: [], files: ["src/a.ts", "src/b.ts", "src/c.ts"] });

const slugs = (result: Awaited<ReturnType<typeof sweepDrift>>) =>
  result.ok ? result.pages.map((row) => row.slug) : [];

describe("selection", () => {
  it("covers every Page, including one that cites nothing", async () => {
    const result = await sweepDrift({ target: { cwd, wikiDir }, selection: { kind: "all" }, git: git() });

    expect(slugs(result).sort()).toEqual(["alpha", "beta", "gamma"]);
  });

  it("marks a Page whose frontmatter does not parse unreadable, never as citing nothing", async () => {
    await writeFile(join(wikiDir, "delta.mdx"), "---\ntitle: [unclosed\n---\n\n# delta\n", "utf8");

    const result = await sweepDrift({ target: { cwd, wikiDir }, selection: { kind: "all" }, git: git() });
    const rows = new Map((result.ok ? result.pages : []).map((row) => [row.slug, row]));

    // Both have empty refs; only the flag tells missing evidence from a
    // Page that cites nothing, which the wiki freshness summary leaves out.
    expect(rows.get("delta")).toMatchObject({ state: "unknown", refs: [], unreadable: true });
    expect(rows.get("gamma")?.refs).toEqual([]);
    expect(rows.get("gamma")?.unreadable).toBeUndefined();
  });

  it("covers exactly the named Pages, deduped and in slug order", async () => {
    const result = await sweepDrift({
      target: { cwd, wikiDir },
      selection: { kind: "slugs", slugs: ["beta", "alpha", "beta"] },
      git: git(),
    });

    expect(slugs(result)).toEqual(["alpha", "beta"]);
  });

  it("ignores a named Page that does not exist rather than failing the sweep", async () => {
    const result = await sweepDrift({
      target: { cwd, wikiDir },
      selection: { kind: "slugs", slugs: ["alpha", "nope"] },
      git: git(),
    });

    expect(slugs(result)).toEqual(["alpha"]);
  });

  it("covers the Pages citing a path, and narrows their References to it", async () => {
    // Overlapping selection: `src/b.ts` is cited by both Pages, and `alpha`
    // cites `src/a.ts` too — which this selection must not report on.
    const result = await sweepDrift({
      target: { cwd, wikiDir },
      selection: { kind: "citing", paths: ["src/b.ts"] },
      git: git(),
    });

    expect(slugs(result)).toEqual(["alpha", "beta"]);
    expect(result.ok && result.pages.flatMap((row) => row.refs.map((ref) => ref.ref.path))).toEqual(
      ["src/b.ts", "src/b.ts"],
    );
  });

  it("reports a Page once when several selected paths overlap on it", async () => {
    const result = await sweepDrift({
      target: { cwd, wikiDir },
      selection: { kind: "citing", paths: ["src/a.ts", "src/b.ts", "src/a.ts"] },
      git: git(),
    });

    expect(slugs(result)).toEqual(["alpha", "beta"]);
    expect(result.ok && result.paths.sort()).toEqual(["src/a.ts", "src/b.ts"]);
    expect(result.ok && result.pages[0].refs).toHaveLength(2);
  });

  it("selects nothing for an uncited path, and nothing for no paths at all", async () => {
    const uncited = await sweepDrift({
      target: { cwd, wikiDir },
      selection: { kind: "citing", paths: ["src/c.ts"] },
      git: git(),
    });
    const empty = await sweepDrift({
      target: { cwd, wikiDir },
      selection: { kind: "citing", paths: [] },
      git: git(),
    });

    expect(uncited).toMatchObject({ ok: true, pages: [] });
    expect(empty).toMatchObject({ ok: true, paths: [], pages: [] });
  });

  it("follows the dirty tree when no path is named", async () => {
    const result = await sweepDrift({
      target: { cwd, wikiDir },
      selection: { kind: "dirty" },
      git: createFakeGit({ dirtyFiles: ["src/a.ts"], changedFiles: ["src/a.ts"] }),
    });

    expect(slugs(result)).toEqual(["alpha"]);
    expect(result.ok && result.paths).toEqual(["src/a.ts"]);
  });

  it("reports no-git rather than guessing when the dirty set is unknowable", async () => {
    const result = await sweepDrift({
      target: { cwd, wikiDir },
      selection: { kind: "dirty" },
      git: { ...createFakeGit({}), dirtyFiles: async () => null },
    });

    expect(result).toMatchObject({ ok: false, code: "no-git" });
  });

  it("narrows a corpus the caller already read instead of reading again", async () => {
    // COD-47's shared read: the dashboard hands its one corpus to every
    // consumer, and a selection must respect it rather than walking the dir.
    const { loadWikiPages } = await import("@/lib/wiki/wiki-pages");
    const loaded = await loadWikiPages(wikiDir);
    await rm(join(wikiDir, "beta.mdx"));

    const result = await sweepDrift({
      target: { cwd, wikiDir },
      selection: { kind: "citing", paths: ["src/b.ts"] },
      pages: loaded,
      git: git(),
    });

    expect(slugs(result)).toEqual(["alpha", "beta"]);
  });
});
