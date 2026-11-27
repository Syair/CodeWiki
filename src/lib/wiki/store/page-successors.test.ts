import { readFile, rm, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newPageId } from "@/lib/wiki/page/id";
import type { PageId } from "@/lib/wiki/page/id-format";
import { scratchDir } from "@/test/scratch-dir";
import { pageSuccessorsPath } from "./layout";
import { liveSuccessor, readPageSuccessors, recordDissolvedPages } from "./page-successors";

const NOW = new Date("2026-11-26T10:00:00.000Z");

let wikiDir: string;
beforeEach(async () => {
  wikiDir = await scratchDir("codewiki-page-successors-");
});
afterEach(async () => {
  await rm(wikiDir, { recursive: true, force: true });
});

describe("the record of dissolved Pages", () => {
  it("reads as empty when the wiki has none", async () => {
    expect((await readPageSuccessors(wikiDir)).size).toBe(0);
  });

  it("keeps each dissolved Page by its id, and only its latest dissolve", async () => {
    const [a, b, c] = [newPageId(), newPageId(), newPageId()];
    await recordDissolvedPages(wikiDir, [{ pageId: a, title: "A", successor: b }], NOW);
    await recordDissolvedPages(
      wikiDir,
      [
        { pageId: c, title: "C", successor: null },
        { pageId: a, title: "A again", successor: c },
      ],
      new Date("2026-11-27T10:00:00.000Z"),
    );

    const record = await readPageSuccessors(wikiDir);
    expect(record.get(a.toUpperCase())).toEqual({
      pageId: a,
      title: "A again",
      successor: c,
      dissolvedAt: "2026-11-27T10:00:00.000Z",
    });
    expect(record.get(c.toUpperCase())?.successor).toBeNull();
    // Sorted by id, so the same merges write the same bytes in every checkout.
    const onDisk = JSON.parse(await readFile(pageSuccessorsPath(wikiDir), "utf8"));
    expect(onDisk.dissolved.map((entry: { pageId: string }) => entry.pageId)).toEqual([a, c].sort());
  });

  it("leaves a record it cannot read as it is, and reads it as empty", async () => {
    await writeFile(pageSuccessorsPath(wikiDir), "{ hand-edited", "utf8");
    expect(await recordDissolvedPages(wikiDir, [{ pageId: newPageId(), title: "A", successor: null }], NOW)).toBe(false);
    expect(await readFile(pageSuccessorsPath(wikiDir), "utf8")).toBe("{ hand-edited");
    expect((await readPageSuccessors(wikiDir)).size).toBe(0);
  });
});

describe("liveSuccessor", () => {
  const [a, b, c] = [newPageId(), newPageId(), newPageId()];
  const record = (entries: [PageId, PageId | null][]) =>
    new Map(entries.map(([pageId, successor]) => [pageId.toUpperCase(), { pageId, title: "", successor, dissolvedAt: "" }]));
  const onDisk = (...ids: PageId[]) => (id: PageId) => ids.includes(id);

  it("follows each later dissolve to the Page on disk", () => {
    expect(liveSuccessor(record([[a, b], [b, c]]), a, onDisk(c))).toBe(c);
    expect(liveSuccessor(record([[a, b], [b, c]]), a, onDisk(b, c))).toBe(b);
  });

  it("is null for a Page deleted with no successor, an id it never recorded, or a chain that leads nowhere", () => {
    expect(liveSuccessor(record([[a, null]]), a, onDisk(b))).toBeNull();
    expect(liveSuccessor(record([]), a, onDisk(b))).toBeNull();
    expect(liveSuccessor(record([[a, b]]), a, onDisk(c))).toBeNull();
    expect(liveSuccessor(record([[a, b], [b, a]]), a, onDisk(c))).toBeNull();
  });
});
