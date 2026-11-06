/**
 * The cross-link repair operation.
 *
 * It rewrites a committed Page in place from a caller-supplied slug and link
 * title, so what stands between a wire request and an overwrite of the user's
 * prose is this module's validation — and, since COD-166, the same acceptance
 * gate every other Page write passes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeGit } from "@/test/fake-git";
import { withWikiWrite } from "@/lib/wiki/store/write-lock";
import * as publication from "@/lib/wiki/publication/publication";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { writeRoutingMap } from "@/lib/wiki/store/routing-map";
import { repairCrossLink } from "./crosslink-repair";
import { scratchDir } from "@/test/scratch-dir";
import { holdWikiLock, pastPlainWriteWait } from "@/test/hold-wiki-lock";

// Called through. A link rebind judges nothing against its prior, so only the
// prior the repair hands Publication shows that it names the Page it read
// (ADR-0059), and only a write held back until the repair lands shows that
// the read and the write are one critical section.
vi.mock("@/lib/wiki/publication/publication", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki/publication/publication")>();
  return { ...actual, prepare: vi.fn(actual.prepare) };
});

const git = createFakeGit({ headSha: "abc1234" });

const page = (input: { id: string; title: string; body: string }) =>
  [
    "---",
    `id: ${input.id}`,
    `title: ${input.title}`,
    "type: flow",
    "generated_at_sha: abc1234",
    "references: []",
    "---",
    "",
    input.body,
    "",
  ].join("\n");

describe("repairCrossLink", () => {
  let cwd: string;
  let wikiDir: string;

  beforeEach(async () => {
    cwd = await scratchDir("codewiki-crosslink-");
    wikiDir = join(cwd, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
    await writeFile(
      join(wikiDir, "login-flow.mdx"),
      page({
        id: "P1",
        title: "Login flow",
        body: [
          "# Login flow",
          "",
          'See <CrossLink page="Old Target" /> for details.',
        ].join("\n"),
      }),
    );
    await writeFile(
      join(wikiDir, "new-target.mdx"),
      page({ id: "P2", title: "New Target", body: "# New Target\n\nProse." }),
    );
    await writeRoutingMap(wikiDir);
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  const repair = (input: { from: string; to: string | null; slug?: string }) =>
    repairCrossLink(
      { slug: input.slug ?? "login-flow", from: input.from, to: input.to },
      { cwd, wikiDir, git },
      { authority: "human" },
    );

  const stored = () => readFile(join(wikiDir, "login-flow.mdx"), "utf8");

  it("re-points a link at an existing Page and binds it to that Page's id", async () => {
    const result = await repair({ from: "Old Target", to: "New Target" });

    expect(result).toEqual({ status: "repaired", count: 1 });
    const source = await stored();
    expect(source).toContain('page="New Target"');
    // Bound to the id so the fix survives a later rename (ADR-0013).
    expect(source).toContain('id="P2"');
  });

  it("unwraps the link to plain text when there is no target", async () => {
    const result = await repair({ from: "Old Target", to: null });

    expect(result).toEqual({ status: "repaired", count: 1 });
    expect(await stored()).not.toContain("CrossLink");
  });

  it("rebuilds the routing map so the resolved link is reflected", async () => {
    await repair({ from: "Old Target", to: "New Target" });

    const map = JSON.parse(await readFile(join(wikiDir, "index.json"), "utf8"));
    expect(map.pages).toHaveLength(2);
  });

  it("waits out a writer holding the lock past a plain write's wait, never repairing unlocked", async () => {
    // The repair decides its rewrite from the Page it read under the lock, so
    // it must not read and write while another writer still holds it.
    const before = await stored();
    const release = await holdWikiLock(wikiDir);
    let settled = false;
    const repairing = repair({ from: "Old Target", to: null }).finally(() => {
      settled = true;
    });
    await pastPlainWriteWait();
    expect(settled).toBe(false);
    expect(await stored()).toBe(before);
    await release();
    expect(await repairing).toEqual({ status: "repaired", count: 1 });
  });

  it("refuses a repair whose result would not render, writing nothing", async () => {
    // The gate this operation never used to run. A Page whose components are
    // invalid must not be published just because its link was repaired.
    await writeFile(
      join(wikiDir, "login-flow.mdx"),
      page({
        id: "P1",
        title: "Login flow",
        body: [
          "# Login flow",
          "",
          'See <CrossLink page="Old Target" /> for details.',
          "",
          "<Citation />",
        ].join("\n"),
      }),
    );
    const before = await stored();

    const result = await repair({ from: "Old Target", to: "New Target" });

    expect(result.status).toBe("invalid");
    expect(await stored()).toBe(before);
  });

  it("refuses a slug that could escape the wiki directory", async () => {
    for (const slug of ["../evil", "a/b", ".hidden", "graph"]) {
      const result = await repair({ from: "Old Target", to: null, slug });
      expect(result.status, `expected ${JSON.stringify(slug)} to be refused`).toBe(
        "invalid",
      );
    }
  });

  it("reports a page that does not exist", async () => {
    const result = await repair({ from: "Old Target", to: null, slug: "missing" });
    expect(result).toEqual({ status: "not-found", slug: "missing" });
  });

  it("refuses to re-point at a title no Page has", async () => {
    // Re-pointing to a missing page would move the dangling link, not fix it.
    const result = await repair({ from: "Old Target", to: "Nowhere" });

    expect(result).toEqual({ status: "no-such-target", title: "Nowhere" });
    expect(await stored()).toContain('page="Old Target"');
  });

  it("reports a link that is already gone, and writes nothing", async () => {
    // The page changed under the caller — a stale repair panel must not
    // silently rewrite it.
    const before = await stored();
    const result = await repair({ from: "Not Present", to: "New Target" });

    expect(result).toEqual({ status: "no-such-link", from: "Not Present" });
    expect(await stored()).toBe(before);
  });

  describe("against the Page on disk (ADR-0059)", () => {
    const prepare = vi.mocked(publication.prepare);
    let original: NonNullable<ReturnType<typeof prepare.getMockImplementation>>;
    beforeEach(() => {
      original = prepare.getMockImplementation()!;
    });
    afterEach(() => {
      prepare.mockImplementation(original);
    });

    it("hands Publication the bytes it read as the prior", async () => {
      const before = await stored();
      const seen: Array<{ prior: string | null; onDisk: string }> = [];
      prepare.mockImplementation(async (input) => {
        seen.push({
          prior: input.prior,
          onDisk: readFileSync(join(wikiDir, `${input.slug}.mdx`), "utf8"),
        });
        return original(input);
      });

      expect(await repair({ from: "Old Target", to: "New Target" })).toEqual({
        status: "repaired",
        count: 1,
      });
      expect(seen).toEqual([{ prior: before, onDisk: before }]);
    });

    it("keeps a concurrent write out from between its read and its publish", async () => {
      // A write that landed between the two would either be overwritten by a
      // rewrite of the bytes before it or, caught by publish(), fail the
      // repair. Holding the lock from the read, the repair makes it wait.
      let entered!: () => void;
      const inPrepare = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      prepare.mockImplementation(async (input) => {
        entered();
        await released;
        return original(input);
      });
      const before = await stored();
      const edit = page({
        id: "P1",
        title: "Login flow",
        body: ["# Login flow", "", "A concurrent edit."].join("\n"),
      });

      const repaired = repair({ from: "Old Target", to: "New Target" });
      await inPrepare;
      // From this test's own call chain, not the repair's: it contends for the
      // wiki lock instead of re-entering it, and waits rather than giving up.
      const concurrent = withWikiWrite(
        wikiDir,
        () => writeFile(join(wikiDir, "login-flow.mdx"), edit),
        { waitMs: 30_000 },
      );
      // Long enough for an unguarded write to land: the lock polls every 100 ms.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await stored()).toBe(before);

      release();
      expect(await repaired).toEqual({ status: "repaired", count: 1 });
      await concurrent;
      // The concurrent write landed after the repair, over its result.
      expect(await stored()).toBe(edit);
    });
  });
});
