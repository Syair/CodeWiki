import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findRelatedHits } from "./find-related";
import { WIKI_DIR } from "./read";

describe("findRelatedHits", () => {
  let cwd: string;
  let wikiDir: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "find-related-"));
    wikiDir = join(cwd, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
    const map = {
      version: 2,
      pages: [
        { id: "ID1", slug: "retry-logic", title: "Retry logic", type: "module", parent: null },
        { id: "ID2", slug: "drift-detection", title: "Drift detection", type: "module", parent: null },
      ],
      byFile: {},
      bySymbol: {},
    };
    await writeFile(join(wikiDir, "index.json"), JSON.stringify(map));
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("returns ranked hits as page refs for a matching query", async () => {
    const hits = await findRelatedHits(wikiDir, "retry");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]).toMatchObject({
      id: "ID1",
      slug: "retry-logic",
      title: "Retry logic",
      url: "/wiki/retry-logic",
    });
  });

  it("returns an empty list when nothing matches", async () => {
    const hits = await findRelatedHits(wikiDir, "completely unrelated zzz");
    expect(hits).toEqual([]);
  });
});
