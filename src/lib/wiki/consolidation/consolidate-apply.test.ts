import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyConsolidation } from "./consolidate-apply";
import * as publication from "@/lib/wiki/publication/publication";
import { readPage } from "@/lib/wiki/store/read";
import { featureMapPath, pageSuccessorsPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { readPageSuccessors } from "@/lib/wiki/store/page-successors";
import { newPageId } from "@/lib/wiki/page/id";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { forestNodes, referencePaths } from "@/lib/wiki/store/routing-map";
import { readCommittedRoutingMap } from "@/test/routing-map-file";
import { validateForest } from "@/lib/wiki/page/navigation-forest";
import { _setAfterLockAcquireForTests } from "@/lib/wiki/store/write-lock";
import { scratchDir } from "@/test/scratch-dir";
import { stateChartBody, VALID_MODEL } from "@/test/state-chart-page";
import { readPageStateCharts } from "@/lib/wiki/page/compile-core";

/** The web app applies ops a person chose. */
const ATTENDED = { authority: "human" } as const;

type ApplyOptions = Parameters<typeof applyConsolidation>[2];
type MergeOp = Parameters<typeof applyConsolidation>[1]["merges"][number];
type ReparentOp = Parameters<typeof applyConsolidation>[1]["reparents"][number];

/** One merge through the consolidate entry point, throwing the failure it records. */
async function mergeOne(wikiDir: string, op: MergeOp, opts: ApplyOptions) {
  const { merged, failed } = await applyConsolidation(wikiDir, { merges: [op], reparents: [] }, opts);
  if (failed.length > 0) throw new Error(failed[0].error);
  return merged[0];
}

/** One re-parent through the consolidate entry point, throwing the failure it records. */
async function reparentOne(wikiDir: string, op: ReparentOp, opts: ApplyOptions): Promise<void> {
  const { failed } = await applyConsolidation(wikiDir, { merges: [], reparents: [op] }, opts);
  if (failed.length > 0) throw new Error(failed[0].error);
}

// Called through. Consolidation only carries evidence, so nothing is judged
// against a draft's prior: only the prior it hands Publication shows that
// each write names the Page it read.
vi.mock("@/lib/wiki/publication/publication", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki/publication/publication")>();
  return { ...actual, prepareStructural: vi.fn(actual.prepareStructural) };
});

type Ref = ["file", string] | ["symbol", string, string];
function pageFile(o: {
  id: string;
  title: string;
  type: string;
  role?: string;
  parent?: string;
  refs?: Ref[];
  body?: string;
}): string {
  const lines = [
    "---",
    `id: ${o.id}`,
    `title: ${o.title}`,
    `type: ${o.type}`,
    "generated_at_sha: abc1234",
  ];
  if (o.role) lines.push(`role: ${o.role}`);
  if (o.parent) lines.push(`parent: ${o.parent}`);
  if (o.refs && o.refs.length) {
    lines.push("references:");
    for (const r of o.refs) {
      if (r[0] === "file") lines.push(`  - kind: file`, `    path: ${r[1]}`);
      else lines.push(`  - kind: symbol`, `    path: ${r[1]}`, `    symbol: ${r[2]}`);
    }
  } else {
    lines.push("references: []");
  }
  lines.push("---", "", o.body ?? "Body.", "");
  return lines.join("\n");
}

async function seed(files: Record<string, string>): Promise<string> {
  const dir = await scratchDir("codewiki-apply-");
  await mkdir(join(dir, ".codewiki"), { recursive: true });
  for (const [slug, contents] of Object.entries(files)) {
    await writeFile(join(dir, ".codewiki", `${slug}.mdx`), contents);
  }
  return dir;
}

describe("merge", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await seed({
      "auth-flow": pageFile({
        id: "ID_K",
        title: "Auth flow",
        type: "flow",
        refs: [["symbol", "src/auth/login.ts", "login"]],
      }),
      "auth-details": pageFile({
        id: "ID_D",
        title: "Auth details",
        type: "flow",
        refs: [["file", "src/auth/session.ts"]],
      }),
      "other-page": pageFile({
        id: "ID_O",
        title: "Other",
        type: "flow",
        body: 'See <CrossLink id="ID_D" page="Auth details" /> and <CrossLink id="ID_K" page="Auth flow" />.',
      }),
      "token-detail": pageFile({
        id: "ID_C",
        title: "Token detail",
        type: "flow",
        parent: "ID_D",
      }),
    });
  });
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  it("repoints inbound links, re-parents children, unions refs, deletes the page", async () => {
    const res = await mergeOne(join(dir, WIKI_DIR), { keep: "ID_K", dissolve: "ID_D" }, ATTENDED);
    expect(res).toMatchObject({
      keepSlug: "auth-flow",
      dissolvedSlug: "auth-details",
      inboundRewritten: 1,
      childrenReparented: 1,
    });

    expect(await readPage("auth-details", join(dir, WIKI_DIR))).toBeNull();

    const other = (await readPage("other-page", join(dir, WIKI_DIR)))!.source;
    expect(other).not.toContain('id="ID_D"');
    expect(other.match(/id="ID_K"/g)).toHaveLength(2);

    const child = splitPage((await readPage("token-detail", join(dir, WIKI_DIR)))!.source)!;
    expect(child.frontmatter.parent).toBe("ID_K");

    const keep = splitPage((await readPage("auth-flow", join(dir, WIKI_DIR)))!.source)!;
    expect(referencePaths(keep.frontmatter).sort()).toEqual([
      "src/auth/login.ts",
      "src/auth/session.ts",
    ]);

    const map = await readCommittedRoutingMap(join(dir, WIKI_DIR));
    expect(map!.pages.map((p) => p.id).sort()).toEqual(["ID_C", "ID_K", "ID_O"]);
    expect(map!.byFile["src/auth/session.ts"]).toEqual(["ID_K"]);
  });

  it("refuses to merge a page into itself", async () => {
    await expect(mergeOne(join(dir, WIKI_DIR), { keep: "ID_K", dissolve: "ID_K" }, ATTENDED)).rejects.toThrow();
  });

  it("prepares every write against the Page as it stands on disk", async () => {
    const wikiDir = join(dir, WIKI_DIR);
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
    try {
      await mergeOne(wikiDir, { keep: "ID_K", dissolve: "ID_D" }, ATTENDED);
    } finally {
      prepareStructural.mockImplementation(original);
    }

    // The survivor, the page linking to the dissolved one, and its child.
    expect(seen.map(({ slug }) => slug).sort()).toEqual(["auth-flow", "other-page", "token-detail"]);
    for (const { slug, prior, onDisk } of seen) {
      expect(onDisk, slug).not.toBeNull();
      expect(prior, slug).toBe(onDisk);
    }
  });

  it("takes every write through Publication under its caller's authority", async () => {
    const prepareStructural = vi.mocked(publication.prepareStructural);
    prepareStructural.mockClear();
    await mergeOne(join(dir, WIKI_DIR), { keep: "ID_K", dissolve: "ID_D" }, { authority: "unattended" });
    expect(prepareStructural).toHaveBeenCalled();
    for (const [, target] of prepareStructural.mock.calls) {
      expect(target.authority).toBe("unattended");
    }
  });
});

describe("merge — dissolving the survivor's own ancestor", () => {
  let dir: string;
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  it("gives the survivor its dissolved parent's parent, never itself", async () => {
    // Grandparent G → parent P → survivor C → child D. The detector picks the
    // page with more references as `keep`, with no forest awareness, so
    // dissolving a page into its own child is a routine proposal.
    dir = await seed({
      grandparent: pageFile({ id: "ID_G", title: "G", type: "module" }),
      parent: pageFile({ id: "ID_P", title: "P", type: "module", parent: "ID_G" }),
      child: pageFile({ id: "ID_C", title: "C", type: "flow", parent: "ID_P" }),
      grandchild: pageFile({ id: "ID_D", title: "D", type: "flow", parent: "ID_C" }),
    });
    const res = await mergeOne(join(dir, WIKI_DIR), { keep: "ID_C", dissolve: "ID_P" }, ATTENDED);
    // The survivor's own re-parent is not a child move.
    expect(res.childrenReparented).toBe(0);

    const child = splitPage((await readPage("child", join(dir, WIKI_DIR)))!.source)!;
    expect(child.frontmatter.parent).not.toBe("ID_C");
    expect(child.frontmatter.parent).toBe("ID_G");

    // The forest still has a root, and the survivor's subtree is reachable.
    const map = await readCommittedRoutingMap(join(dir, WIKI_DIR));
    expect(map!.pages.filter((p) => p.parent === null).map((p) => p.id)).toEqual(["ID_G"]);
    expect(validateForest(forestNodes(map!))).toEqual([]);
  });

  it("makes the survivor a root when the dissolved parent was one", async () => {
    dir = await seed({
      parent: pageFile({ id: "ID_P", title: "P", type: "module" }),
      child: pageFile({ id: "ID_C", title: "C", type: "flow", parent: "ID_P" }),
    });
    await mergeOne(join(dir, WIKI_DIR), { keep: "ID_C", dissolve: "ID_P" }, ATTENDED);
    const child = splitPage((await readPage("child", join(dir, WIKI_DIR)))!.source)!;
    expect(child.frontmatter.parent).toBeUndefined();
  });

  it("refuses to dissolve an Area — Refresh Areas owns Area lifecycle", async () => {
    // An Area's `references:` are the partition record. Dissolving one here
    // would destroy Area identity on reference-overlap evidence, when the call
    // belongs to Refresh Areas' live Louvain partition.
    dir = await seed({
      hub: pageFile({
        id: "ID_AREA",
        title: "Auth",
        type: "overview",
        role: "area",
        refs: [["file", "src/auth/session.ts"]],
      }),
      detail: pageFile({
        id: "ID_C",
        title: "Sessions",
        type: "flow",
        refs: [["file", "src/auth/session.ts"]],
      }),
    });
    await expect(
      mergeOne(join(dir, WIKI_DIR), { keep: "ID_C", dissolve: "ID_AREA" }, ATTENDED),
    ).rejects.toThrow(/Cannot dissolve "hub".*Area/);
    expect(await readPage("hub", join(dir, WIKI_DIR))).not.toBeNull();
  });

  it("refuses to fold a Page into an Area — that silently re-draws jurisdiction", async () => {
    dir = await seed({
      hub: pageFile({
        id: "ID_AREA",
        title: "Auth",
        type: "overview",
        role: "area",
        refs: [["file", "src/auth/session.ts"]],
      }),
      detail: pageFile({
        id: "ID_C",
        title: "Sessions",
        type: "flow",
        refs: [["file", "src/auth/tokens.ts"]],
      }),
    });
    await expect(
      mergeOne(join(dir, WIKI_DIR), { keep: "ID_AREA", dissolve: "ID_C" }, ATTENDED),
    ).rejects.toThrow(/Cannot merge into "hub".*Area/);
    // The Area's claimed files are untouched — no file was added by stealth.
    const hub = splitPage((await readPage("hub", join(dir, WIKI_DIR)))!.source)!;
    expect(hub.frontmatter.references).toHaveLength(1);
  });

  it("refuses to merge a Category — the shelf tier belongs to the Category pass", async () => {
    dir = await seed({
      shelf: pageFile({ id: "ID_CAT", title: "Auth", type: "overview", role: "category" }),
      detail: pageFile({
        id: "ID_C",
        title: "Sessions",
        type: "flow",
        refs: [["file", "src/auth/session.ts"]],
      }),
    });
    await expect(
      mergeOne(join(dir, WIKI_DIR), { keep: "ID_C", dissolve: "ID_CAT" }, ATTENDED),
    ).rejects.toThrow(/Category/);
    expect(await readPage("shelf", join(dir, WIKI_DIR))).not.toBeNull();
  });

  it("still merges two content Pages parented by an Area", async () => {
    // The rule is about the Pages being merged, not about where they live.
    dir = await seed({
      hub: pageFile({
        id: "ID_AREA",
        title: "Auth",
        type: "overview",
        role: "area",
        refs: [["file", "src/auth/session.ts"]],
      }),
      keep: pageFile({
        id: "ID_K",
        title: "Sessions",
        type: "flow",
        parent: "ID_AREA",
        refs: [["file", "src/auth/session.ts"]],
      }),
      gone: pageFile({
        id: "ID_D",
        title: "Session notes",
        type: "flow",
        parent: "ID_AREA",
        refs: [["file", "src/auth/tokens.ts"]],
      }),
    });

    const result = await mergeOne(join(dir, WIKI_DIR), { keep: "ID_K", dissolve: "ID_D" }, ATTENDED);

    expect(result.dissolvedSlug).toBe("gone");
    expect(await readPage("gone", join(dir, WIKI_DIR))).toBeNull();
  });

  it("refuses a merge that would close a cycle (a deeper ancestor)", async () => {
    // Dissolving G into C would re-parent P (G's child) onto C, while C still
    // sits under P — a two-node loop no inheritance can repair.
    dir = await seed({
      grandparent: pageFile({ id: "ID_G", title: "G", type: "module" }),
      parent: pageFile({ id: "ID_P", title: "P", type: "module", parent: "ID_G" }),
      child: pageFile({ id: "ID_C", title: "C", type: "flow", parent: "ID_P" }),
    });
    await expect(
      mergeOne(join(dir, WIKI_DIR), { keep: "ID_C", dissolve: "ID_G" }, ATTENDED),
    ).rejects.toThrow(/cycle/i);
    // Nothing was written: the dissolved page is still there.
    expect(await readPage("grandparent", join(dir, WIKI_DIR))).not.toBeNull();
  });
});

describe("commitStructuralChange forest reporting", () => {
  let dir: string;
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  it("warns about an invariant the structural write left behind", async () => {
    // Re-parenting the only member out of a Category empties the shelf — a
    // pre-existing-style violation the commit tail must surface, not throw on.
    dir = await seed({
      shelf: pageFile({ id: "ID_CAT", title: "Shelf", type: "overview", role: "category" }),
      other: pageFile({ id: "ID_CAT2", title: "Other", type: "overview", role: "category" }),
      filed: pageFile({ id: "ID_A", title: "A", type: "flow", parent: "ID_CAT" }),
      filed2: pageFile({ id: "ID_B", title: "B", type: "flow", parent: "ID_CAT2" }),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await reparentOne(join(dir, WIKI_DIR), { page: "ID_A", newParent: "ID_CAT2" }, ATTENDED);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain("category-empty");
    } finally {
      warn.mockRestore();
    }
  });

  it("stays quiet on a well-formed forest", async () => {
    dir = await seed({
      p: pageFile({ id: "ID_P", title: "P", type: "module" }),
      q: pageFile({ id: "ID_Q", title: "Q", type: "flow" }),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await reparentOne(join(dir, WIKI_DIR), { page: "ID_Q", newParent: "ID_P" }, ATTENDED);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("re-parent", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await seed({
      p: pageFile({ id: "ID_P", title: "P", type: "module" }),
      q: pageFile({ id: "ID_Q", title: "Q", type: "flow", parent: "ID_P" }),
      r: pageFile({ id: "ID_R", title: "R", type: "flow" }),
    });
  });
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  it("sets the parent and rebuilds the map", async () => {
    await reparentOne(join(dir, WIKI_DIR), { page: "ID_R", newParent: "ID_P" }, ATTENDED);
    const r = splitPage((await readPage("r", join(dir, WIKI_DIR)))!.source)!;
    expect(r.frontmatter.parent).toBe("ID_P");
    const map = await readCommittedRoutingMap(join(dir, WIKI_DIR));
    expect(map!.pages.find((p) => p.id === "ID_R")!.parent).toBe("ID_P");
  });

  it("moves a page that already has a parent", async () => {
    await reparentOne(join(dir, WIKI_DIR), { page: "ID_Q", newParent: "ID_R" }, ATTENDED);
    const q = splitPage((await readPage("q", join(dir, WIKI_DIR)))!.source)!;
    expect(q.frontmatter.parent).toBe("ID_R");
    const map = await readCommittedRoutingMap(join(dir, WIKI_DIR));
    expect(map!.pages.find((p) => p.id === "ID_Q")!.parent).toBe("ID_R");
  });

  it("rejects a cycle (parent under its own descendant) and self-parenting", async () => {
    await expect(reparentOne(join(dir, WIKI_DIR), { page: "ID_P", newParent: "ID_Q" }, ATTENDED)).rejects.toThrow(
      /cycle/i,
    );
    await expect(reparentOne(join(dir, WIKI_DIR), { page: "ID_P", newParent: "ID_P" }, ATTENDED)).rejects.toThrow();
  });

  it("loads the target under the write lock, preserving an intervening edit", async () => {
    let intervened = false;
    _setAfterLockAcquireForTests(async (lockedDir) => {
      if (intervened || lockedDir !== join(dir, WIKI_DIR)) return;
      intervened = true;
      const path = join(lockedDir, "r.mdx");
      const source = await readFile(path, "utf8");
      await writeFile(path, source.replace("Body.", "Intervening target edit."), "utf8");
    });
    try {
      await reparentOne(join(dir, WIKI_DIR), { page: "ID_R", newParent: "ID_P" }, ATTENDED);
    } finally {
      _setAfterLockAcquireForTests(null);
    }

    const target = splitPage((await readPage("r", join(dir, WIKI_DIR)))!.source)!;
    expect(target.frontmatter.parent).toBe("ID_P");
    expect(target.body).toContain("Intervening target edit.");
  });
});

describe("applyConsolidation", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await seed({
      keep: pageFile({ id: "ID_K", title: "Keep", type: "flow" }),
      dissolve: pageFile({ id: "ID_D", title: "Dissolve", type: "flow" }),
      root: pageFile({ id: "ID_P", title: "Root", type: "module" }),
      loose: pageFile({ id: "ID_R", title: "Loose", type: "flow" }),
    });
  });
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  it("applies a merge and a re-parent, reporting both with no failures", async () => {
    const res = await applyConsolidation(join(dir, WIKI_DIR), {
      merges: [{ keep: "ID_K", dissolve: "ID_D" }],
      reparents: [{ page: "ID_R", newParent: "ID_P" }],
    }, ATTENDED);
    expect(res.merged).toHaveLength(1);
    expect(res.reparented).toEqual([{ page: "ID_R", newParent: "ID_P" }]);
    expect(res.failed).toEqual([]);

    const map = await readCommittedRoutingMap(join(dir, WIKI_DIR));
    expect(map!.pages.map((p) => p.id).sort()).toEqual(["ID_K", "ID_P", "ID_R"]);
    expect(map!.pages.find((p) => p.id === "ID_R")!.parent).toBe("ID_P");
  });

  it("runs merges before re-parents — a re-parent onto a dissolved page fails cleanly", async () => {
    // Merge dissolves ID_D. Because merges run first, the re-parent that targets
    // ID_D as its new parent sees it already gone and is recorded as failed
    // rather than leaving a page parented to a deleted node.
    const res = await applyConsolidation(join(dir, WIKI_DIR), {
      merges: [{ keep: "ID_K", dissolve: "ID_D" }],
      reparents: [{ page: "ID_R", newParent: "ID_D" }],
    }, ATTENDED);
    expect(res.merged).toHaveLength(1);
    expect(res.reparented).toEqual([]);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].op).toBe("reparent ID_R→ID_D");
  });

  it("collects a per-op failure without aborting the approved rest", async () => {
    const res = await applyConsolidation(join(dir, WIKI_DIR), {
      merges: [{ keep: "ID_K", dissolve: "ID_K" }], // self-merge → throws
      reparents: [{ page: "ID_R", newParent: "ID_P" }], // still applied
    }, ATTENDED);
    expect(res.merged).toEqual([]);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].op).toBe("merge ID_K→ID_K");
    expect(res.reparented).toEqual([{ page: "ID_R", newParent: "ID_P" }]);

    const map = await readCommittedRoutingMap(join(dir, WIKI_DIR));
    expect(map!.pages.find((p) => p.id === "ID_R")!.parent).toBe("ID_P");
  });

  it("reports a refused Area merge as a failed op, not a thrown request", async () => {
    // The manual organize modal lets a user name any target by hand, so this
    // refusal is reachable from the UI and has to read as a per-op failure.
    dir = await seed({
      hub: pageFile({
        id: "ID_AREA",
        title: "Auth",
        type: "overview",
        role: "area",
        refs: [["file", "src/auth/session.ts"]],
      }),
      keep: pageFile({
        id: "ID_K",
        title: "Sessions",
        type: "flow",
        refs: [["file", "src/auth/session.ts"]],
      }),
      stray: pageFile({ id: "ID_R", title: "Stray", type: "flow" }),
    });

    const res = await applyConsolidation(join(dir, WIKI_DIR), {
      merges: [{ keep: "ID_K", dissolve: "ID_AREA" }],
      reparents: [{ page: "ID_R", newParent: "ID_K" }],
    }, ATTENDED);

    expect(res.merged).toEqual([]);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].op).toBe("merge ID_AREA→ID_K");
    expect(res.failed[0].error).toMatch(/Refresh Areas/);
    // The approved rest still lands.
    expect(res.reparented).toEqual([{ page: "ID_R", newParent: "ID_K" }]);
    expect(await readPage("hub", join(dir, WIKI_DIR))).not.toBeNull();
  });
});

describe("what a merge leaves for the Feature map", () => {
  const [KEEP, GONE, OTHER] = [newPageId(), newPageId(), newPageId()];
  const MAP = '{ "a Feature map": "never written by a structural change" }\n';
  let dir: string;
  let wikiDir: string;
  beforeEach(async () => {
    dir = await seed({
      keep: pageFile({ id: KEEP, title: "Keep", type: "flow" }),
      gone: pageFile({ id: GONE, title: "Gone", type: "flow" }),
      other: pageFile({ id: OTHER, title: "Other", type: "flow" }),
    });
    wikiDir = join(dir, WIKI_DIR);
    await writeFile(featureMapPath(wikiDir), MAP, "utf8");
  });
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  it("records the dissolved Page's successor, and leaves feature-map.json as it was", async () => {
    await mergeOne(wikiDir, { keep: KEEP, dissolve: GONE }, ATTENDED);

    const record = await readPageSuccessors(wikiDir);
    expect(record.get(GONE.toUpperCase())).toMatchObject({ pageId: GONE, title: "Gone", successor: KEEP });
    expect(await readFile(featureMapPath(wikiDir), "utf8")).toBe(MAP);
  });

  it("records nothing for a move, and leaves feature-map.json as it was", async () => {
    await reparentOne(wikiDir, { page: OTHER, newParent: KEEP }, ATTENDED);

    expect((await readPageSuccessors(wikiDir)).size).toBe(0);
    expect(existsSync(pageSuccessorsPath(wikiDir))).toBe(false);
    expect(await readFile(featureMapPath(wikiDir), "utf8")).toBe(MAP);
  });
});

describe("a merge and the State charts of the Page it dissolves", () => {
  const [KEEP, GONE] = [newPageId(), newPageId()];
  const AUTH: Ref[] = [
    ["symbol", "src/auth.ts", "login"],
    ["symbol", "src/auth.ts", "logout"],
  ];
  let dir: string;
  let wikiDir: string;
  const source = async (slug: string) => readFile(join(wikiDir, `${slug}.mdx`), "utf8");
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  async function seedWith(keepBody: string) {
    dir = await seed({
      keep: pageFile({ id: KEEP, title: "Keep", type: "flow", body: keepBody }),
      gone: pageFile({ id: GONE, title: "Gone", type: "flow", refs: AUTH, body: stateChartBody() }),
    });
    wikiDir = join(dir, WIKI_DIR);
  }

  it("carries the chart into the kept Page as it was written, with the Citations its evidence needs", async () => {
    await seedWith("Keep body.");
    const res = await mergeOne(wikiDir, { keep: KEEP, dissolve: GONE }, ATTENDED);

    expect(res.chartsCarried).toEqual(["sign-in"]);
    expect(await readPage("gone", wikiDir)).toBeNull();
    const kept = await source("keep");
    expect(kept).toContain("## Sign in to the app");
    expect(kept).toContain(`model={${VALID_MODEL}}`);
    expect(kept).toContain('<Citation path="src/auth.ts" symbol="login" />');
    expect(kept).toContain('<Citation path="src/auth.ts" symbol="logout" />');
    const charts = await readPageStateCharts(kept);
    expect(charts.ok && charts.charts.map((chart) => chart.id)).toEqual(["sign-in"]);
  });

  it("refuses the merge, writing nothing, when the kept Page already holds a chart of the same id", async () => {
    await seedWith(stateChartBody());
    const before = [await source("keep"), await source("gone")];

    const { merged, failed } = await applyConsolidation(
      wikiDir,
      { merges: [{ keep: KEEP, dissolve: GONE }], reparents: [] },
      ATTENDED,
    );

    expect(merged).toEqual([]);
    expect(failed[0]?.error).toMatch(/both hold a State chart "sign-in"/);
    expect([await source("keep"), await source("gone")]).toEqual(before);
  });

  it("reports no chart for a merge whose dissolved Page holds none", async () => {
    await seedWith("Keep body.");
    await writeFile(
      join(wikiDir, "gone.mdx"),
      pageFile({ id: GONE, title: "Gone", type: "flow", body: "No chart here." }),
    );
    const res = await mergeOne(wikiDir, { keep: KEEP, dissolve: GONE }, ATTENDED);
    expect(res.chartsCarried).toEqual([]);
  });
});
