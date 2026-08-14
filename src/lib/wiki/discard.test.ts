import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectDiscard, applyDiscard, discardPage } from "./discard";
import * as wikiPages from "./wiki-pages";
import { readPage, WIKI_DIR } from "./read";
import { splitPage } from "@/lib/drift/frontmatter";
import { _setAfterLockAcquireForTests } from "./expand-lock";

function pageFile(o: {
  id: string;
  title: string;
  parent?: string;
  body?: string;
}): string {
  const lines = [
    "---",
    `id: ${o.id}`,
    `title: ${o.title}`,
    "type: flow",
    "generated_at_sha: abc1234",
  ];
  if (o.parent) lines.push(`parent: ${o.parent}`);
  lines.push("references: []", "---", "", o.body ?? "Body.", "");
  return lines.join("\n");
}

async function seed(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codewiki-discard-"));
  await mkdir(join(dir, ".codewiki"), { recursive: true });
  for (const [slug, contents] of Object.entries(files)) {
    await writeFile(join(dir, ".codewiki", `${slug}.mdx`), contents);
  }
  return dir;
}

describe("discard", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await seed({
      parent: pageFile({ id: "ID_P", title: "Parent" }),
      target: pageFile({ id: "ID_T", title: "Target", parent: "ID_P" }),
      child: pageFile({ id: "ID_C", title: "Child", parent: "ID_T" }),
      linker: pageFile({
        id: "ID_L",
        title: "Linker",
        body: 'See <CrossLink id="ID_T" page="Target" />.',
      }),
    });
  });
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  it("reports inbound links and child count without mutating", async () => {
    const i = await inspectDiscard(join(dir, WIKI_DIR), "ID_T");
    expect(i.found).toBe(true);
    expect(i.slug).toBe("target");
    expect(i.inboundTitles).toEqual(["Linker"]);
    expect(i.childCount).toBe(1);
    // nothing deleted by inspect
    expect(await readPage("target", join(dir, WIKI_DIR))).not.toBeNull();
  });

  it("returns found:false for an unknown id", async () => {
    expect((await inspectDiscard(join(dir, WIKI_DIR), "NOPE")).found).toBe(false);
  });

  it("deletes the page and promotes its children up one level", async () => {
    const res = await applyDiscard(join(dir, WIKI_DIR), "ID_T");
    expect(res.childrenReparented).toBe(1);
    expect(res.inboundDangling).toBe(1);
    expect(await readPage("target", join(dir, WIKI_DIR))).toBeNull();

    // child re-parented from ID_T (gone) to ID_T's parent ID_P
    const child = splitPage((await readPage("child", join(dir, WIKI_DIR)))!.source);
    expect(child?.frontmatter.parent).toBe("ID_P");
  });

  it("promotes a discarded root's children to roots (no parent)", async () => {
    // ID_P is a root; discarding it should make ID_T a root.
    await applyDiscard(join(dir, WIKI_DIR), "ID_P");
    const t = splitPage((await readPage("target", join(dir, WIKI_DIR)))!.source);
    expect(t?.frontmatter.parent).toBeUndefined();
  });

  it("throws when discarding an unknown id", async () => {
    await expect(applyDiscard(join(dir, WIKI_DIR), "NOPE")).rejects.toThrow();
  });

  it("loads children under the write lock, preserving an intervening edit", async () => {
    let intervened = false;
    _setAfterLockAcquireForTests(async (lockedDir) => {
      if (intervened || lockedDir !== join(dir, WIKI_DIR)) return;
      intervened = true;
      const path = join(lockedDir, "child.mdx");
      const source = await readFile(path, "utf8");
      await writeFile(path, source.replace("Body.", "Intervening child edit."), "utf8");
    });
    try {
      const result = await applyDiscard(join(dir, WIKI_DIR), "ID_T");
      expect(result.childrenReparented).toBe(1);
    } finally {
      _setAfterLockAcquireForTests(null);
    }

    const child = splitPage((await readPage("child", join(dir, WIKI_DIR)))!.source)!;
    expect(child.frontmatter.parent).toBe("ID_P");
    expect(child.body).toContain("Intervening child edit.");
  });

  it("inspects and force-applies in one corpus load", async () => {
    const load = vi.spyOn(wikiPages, "loadPageDocs");
    try {
      const outcome = await discardPage(join(dir, WIKI_DIR), "ID_T", true);
      expect(outcome.status).toBe("applied");
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      load.mockRestore();
    }
  });
});
