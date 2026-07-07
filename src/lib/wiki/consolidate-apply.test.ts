import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMerge, applyReparent, applyConsolidation } from "./consolidate-apply";
import { readPage, WIKI_DIR } from "./read";
import { splitPage } from "@/lib/drift/frontmatter";
import { loadRoutingMap, referencePaths } from "./routing-map";

type Ref = ["file", string] | ["symbol", string, string];
function pageFile(o: {
  id: string;
  title: string;
  type: string;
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
  const dir = await mkdtemp(join(tmpdir(), "codewiki-apply-"));
  await mkdir(join(dir, ".codewiki"), { recursive: true });
  for (const [slug, contents] of Object.entries(files)) {
    await writeFile(join(dir, ".codewiki", `${slug}.mdx`), contents);
  }
  return dir;
}

describe("applyMerge", () => {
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
    const res = await applyMerge(join(dir, WIKI_DIR), { keep: "ID_K", dissolve: "ID_D" });
    expect(res).toMatchObject({
      keepSlug: "auth-flow",
      dissolvedSlug: "auth-details",
      inboundRewritten: 1,
      childrenReparented: 1,
    });

    // dissolved page is gone
    expect(await readPage("auth-details", join(dir, WIKI_DIR))).toBeNull();

    // inbound cross-link repointed ID_D -> ID_K
    const other = (await readPage("other-page", join(dir, WIKI_DIR)))!.source;
    expect(other).not.toContain('id="ID_D"');
    expect(other.match(/id="ID_K"/g)).toHaveLength(2);

    // child re-parented to the survivor
    const child = splitPage((await readPage("token-detail", join(dir, WIKI_DIR)))!.source)!;
    expect(child.frontmatter.parent).toBe("ID_K");

    // references unioned onto the survivor
    const keep = splitPage((await readPage("auth-flow", join(dir, WIKI_DIR)))!.source)!;
    expect(referencePaths(keep.frontmatter).sort()).toEqual([
      "src/auth/login.ts",
      "src/auth/session.ts",
    ]);

    // map rebuilt without the dissolved page
    const map = await loadRoutingMap(join(dir, WIKI_DIR));
    expect(map!.pages.map((p) => p.id).sort()).toEqual(["ID_C", "ID_K", "ID_O"]);
    expect(map!.byFile["src/auth/session.ts"]).toEqual(["ID_K"]);
  });

  it("refuses to merge a page into itself", async () => {
    await expect(applyMerge(join(dir, WIKI_DIR), { keep: "ID_K", dissolve: "ID_K" })).rejects.toThrow();
  });
});

describe("applyReparent", () => {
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
    await applyReparent(join(dir, WIKI_DIR), { page: "ID_R", newParent: "ID_P" });
    const r = splitPage((await readPage("r", join(dir, WIKI_DIR)))!.source)!;
    expect(r.frontmatter.parent).toBe("ID_P");
    const map = await loadRoutingMap(join(dir, WIKI_DIR));
    expect(map!.pages.find((p) => p.id === "ID_R")!.parent).toBe("ID_P");
  });

  it("rejects a cycle (parent under its own descendant) and self-parenting", async () => {
    await expect(applyReparent(join(dir, WIKI_DIR), { page: "ID_P", newParent: "ID_Q" })).rejects.toThrow(
      /cycle/i,
    );
    await expect(applyReparent(join(dir, WIKI_DIR), { page: "ID_P", newParent: "ID_P" })).rejects.toThrow();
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
    });
    expect(res.merged).toHaveLength(1);
    expect(res.reparented).toEqual([{ page: "ID_R", newParent: "ID_P" }]);
    expect(res.failed).toEqual([]);

    const map = await loadRoutingMap(join(dir, WIKI_DIR));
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
    });
    expect(res.merged).toHaveLength(1);
    expect(res.reparented).toEqual([]);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].op).toBe("reparent ID_R→ID_D");
  });

  it("collects a per-op failure without aborting the approved rest", async () => {
    const res = await applyConsolidation(join(dir, WIKI_DIR), {
      merges: [{ keep: "ID_K", dissolve: "ID_K" }], // self-merge → throws
      reparents: [{ page: "ID_R", newParent: "ID_P" }], // still applied
    });
    expect(res.merged).toEqual([]);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].op).toBe("merge ID_K→ID_K");
    expect(res.reparented).toEqual([{ page: "ID_R", newParent: "ID_P" }]);

    const map = await loadRoutingMap(join(dir, WIKI_DIR));
    expect(map!.pages.find((p) => p.id === "ID_R")!.parent).toBe("ID_P");
  });
});
