/**
 * Selection, not caching (COD-170). What each mode picks — and what it refuses
 * to pick — is the whole public contract of the sweep; the caches, resolver and
 * concurrency behind it are covered by `check.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import { createFakeGit, type FakeCommitGraph } from "@/test/fake-git";
import {
  _resetPlacementMemoForTests,
  openEvidencePlacement,
  sweepCacheBasisKey,
} from "@/lib/wiki/placement/evidence-placement";
import { fixedPlacement } from "@/test/fixed-placement";
import type { Placement } from "@/lib/wiki/placement/placement-summary";
import { contentHash } from "@/lib/code/hash";
import { sweepDrift, type DriftSelection } from "./sweep";
import { scratchDir } from "@/test/scratch-dir";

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
  cwd = await scratchDir("drift-sweep-");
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
      git: createFakeGit({}),
    });

    expect(result).toMatchObject({ ok: false, code: "no-git" });
    expect(!result.ok && result.message).toContain("is not a git repository");
  });

  it("words a dirty listing that timed out as a timeout, not as a missing repository", async () => {
    const result = await sweepDrift({
      target: { cwd, wikiDir },
      selection: { kind: "dirty" },
      git: { ...createFakeGit({}), dirtyFiles: async () => ({ ok: false, cause: "git-timed-out" }) },
    });

    expect(result).toMatchObject({ ok: false, code: "no-git" });
    expect(!result.ok && result.message).toContain("did not answer in time");
    expect(!result.ok && result.message).not.toContain("is not a git repository");
  });

  it("narrows a corpus the caller already read instead of reading again", async () => {
    // COD-47's shared read: the dashboard hands its one corpus to every
    // consumer, and a selection must respect it rather than walking the dir.
    const { loadWikiPages } = await import("@/lib/wiki/store/wiki-pages");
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

describe("one Evidence placement per sweep", () => {
  const c1 = "c1".repeat(20);
  const c2 = "c2".repeat(20);
  const c3 = "c3".repeat(20);

  beforeEach(() => {
    _resetPlacementMemoForTests();
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** c1 ─ c2 ─ c3; main at c2, HEAD checked out behind it at c1. */
  function clone(): FakeCommitGraph {
    return {
      commits: [
        { sha: c1 },
        { sha: c2, parents: [c1] },
        { sha: c3, parents: [c2] },
      ],
      refs: { "refs/heads/main": c2 },
      head: c1,
      gitVersion: "git version 2.45.0",
    };
  }

  /** Counts opens: every placement reads the clone's facts exactly once. */
  function counting(graph: FakeCommitGraph): { git: GitPort; opens: () => number } {
    const fake = createFakeGit({
      graph,
      changedFiles: [],
      dirtyFiles: ["src/a.ts"],
      files: ["src/a.ts", "src/b.ts", "src/c.ts"],
    });
    let opens = 0;
    return {
      git: {
        ...fake,
        async repoFacts(dir) {
          opens += 1;
          return fake.repoFacts(dir);
        },
      },
      opens: () => opens,
    };
  }

  it("opens exactly one placement for every selection, and hands it back", async () => {
    const selections: DriftSelection[] = [
      { kind: "all" },
      { kind: "slugs", slugs: ["alpha", "beta"] },
      { kind: "citing", paths: ["src/b.ts"] },
      { kind: "citing", paths: ["src/c.ts"] },
      { kind: "dirty" },
    ];
    for (const selection of selections) {
      const { git, opens } = counting(clone());
      const result = await sweepDrift({ target: { cwd, wikiDir }, selection, git });

      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(opens()).toBe(1);
      expect(result.placement.facts.head).toBe(c1);
      expect(result.placement.facts.basis?.label).toBe(`main@${c2.slice(0, 12)}`);
    }
  });

  it("reads the working tree during the one placement open for a cached whole-wiki sweep", async () => {
    const { git, opens } = counting(clone());
    const pending = Promise.withResolvers<void>();
    const facts = git.repoFacts;
    vi.spyOn(git, "repoFacts").mockImplementation(async (dir) => {
      await pending.promise;
      return facts(dir);
    });
    const dirty = vi.spyOn(git, "dirtyFiles");
    const sweep = sweepDrift({ target: { cwd, wikiDir }, selection: { kind: "all" }, git, cached: true });
    try {
      await vi.waitFor(() => expect(dirty).toHaveBeenCalledWith(cwd));
    } finally {
      pending.resolve();
    }
    const result = await sweep;
    expect(opens()).toBe(1);
    expect(dirty).toHaveBeenCalledOnce();
    expect(result.ok && result.placement.facts.head).toBe(c1);
    expect(slugs(result).sort()).toEqual(["alpha", "beta", "gamma"]);
  });

  it("uses a placement the caller opened, and opens none of its own", async () => {
    const { git, opens } = counting(clone());
    const placement = fixedPlacement();
    const result = await sweepDrift({ target: { cwd, wikiDir }, selection: { kind: "all" }, git, placement });

    expect(opens()).toBe(0);
    expect(result.ok && result.placement).toBe(placement);
  });

  it("keeps each kept Reference's located_at when it narrows a Page to the paths", async () => {
    const hash = contentHash("export const b = 1;\n");
    await writeFile(
      join(wikiDir, "located.mdx"),
      [
        "---",
        "id: LOCATED",
        "title: located",
        "type: flow",
        "generated_at_sha: abc1234",
        "references:",
        "  - kind: file",
        "    path: src/a.ts",
        "    located_at: aaaa111",
        "  - kind: file",
        "    path: src/b.ts",
        `    body_hash: ${hash}`,
        "    located_at: bbbb222",
        "---",
        "",
        "# located",
        "",
      ].join("\n"),
      "utf8",
    );
    const placement = fixedPlacement(
      (value): Placement =>
        value === "bbbb222"
          ? { class: "newer", full: `bbbb222${"0".repeat(33)}`, line: "tracking" }
          : { class: "line", full: value, line: "local" },
    );

    const result = await sweepDrift({
      target: { cwd, wikiDir },
      selection: { kind: "citing", paths: ["src/b.ts"] },
      git: git(),
      placement,
    });

    const row = result.ok ? result.pages.find((page) => page.slug === "located") : undefined;
    expect(row?.refs.map((ref) => ref.ref.path)).toEqual(["src/b.ts"]);
    expect(row?.refs[0].ref.located_at).toBe("bbbb222");
    expect(row?.refs[0].notCompared).toEqual({
      cause: "checkout-behind",
      value: "location",
      commit: "bbbb222",
    });
    expect(row?.placement.newer).toEqual(["bbbb222"]);
  });

  it("describes the clone as it was at open, however the refs move mid-request", async () => {
    await writeFile(
      join(wikiDir, "ahead.mdx"),
      [
        "---",
        "id: AHEAD",
        "title: ahead",
        "type: flow",
        `generated_at_sha: ${c2}`,
        "references:",
        "  - kind: file",
        "    path: src/a.ts",
        `    body_hash: ${contentHash("export const a = 1;\n")}`,
        "---",
        "",
        "# ahead",
        "",
      ].join("\n"),
      "utf8",
    );
    const graph = clone();
    const { git } = counting(graph);
    const placement = await openEvidencePlacement({ cwd, wikiDir }, { git });
    const key = sweepCacheBasisKey(placement.facts);

    // A pull lands between the open and the sweep: HEAD catches up with the
    // anchor, and main moves on past it.
    graph.head = c2;
    graph.refs["refs/heads/main"] = c3;
    const result = await sweepDrift({
      target: { cwd, wikiDir },
      selection: { kind: "slugs", slugs: ["ahead"] },
      git,
      placement,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.placement.facts.basis?.tip).toBe(c2);
    expect(result.placement.facts.head).toBe(c1);
    expect(sweepCacheBasisKey(result.placement.facts)).toBe(key);
    expect(key).toContain(`head=${c1}`);
    expect(key).not.toContain(c3);
    // The rows read the same HEAD the key names: the anchor is still newer.
    expect(result.pages[0].refs[0].notCompared).toMatchObject({ value: "evidence", commit: c2 });

    // The next request reads the moved clone, and compares.
    const next = await sweepDrift({
      target: { cwd, wikiDir },
      selection: { kind: "slugs", slugs: ["ahead"] },
      git,
    });
    expect(next.ok && next.placement.facts.basis?.tip).toBe(c3);
    expect(next.ok && next.pages[0].refs[0]).toMatchObject({ status: "fresh" });
  });
});
