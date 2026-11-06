/**
 * The structural write boundary (COD-180).
 *
 * The interesting property is not what the commit tail writes — that is covered
 * by the ops that use it — but *when* the corpus it wrote from was read. These
 * tests pin the boundary: inside the lock, always, with no second entry point
 * that lets a caller opt out.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stampingGit } from "@/test/stamping-git";
import * as commit from "./commit";
import { withStructuralChange } from "./commit";
import { prepareStructural } from "./publication";
import { PageRevisionConflict } from "./publication-errors";
import { joinPage } from "@/lib/wiki/page/frontmatter";
import { _setAfterLockAcquireForTests, withWikiWrite } from "@/lib/wiki/store/write-lock";
import { readCommittedRoutingMap } from "@/test/routing-map-file";
import { readPage } from "@/lib/wiki/store/read";
import type { PageDoc } from "@/lib/wiki/store/wiki-pages";
import { scratchDir } from "@/test/scratch-dir";
import { holdWikiLock, pastPlainWriteWait } from "@/test/hold-wiki-lock";

const page = (id: string, title: string, body = "Body.") =>
  [
    "---",
    `id: ${id}`,
    `title: ${title}`,
    "type: module",
    "purpose: a thing",
    "generated_at_sha: abc1234",
    "references: []",
    "---",
    "",
    body,
    "",
  ].join("\n");

let root: string;
let wikiDir: string;

beforeEach(async () => {
  root = await scratchDir("structural-commit-");
  wikiDir = join(root, ".codewiki");
  await mkdir(wikiDir, { recursive: true });
  await writeFile(join(wikiDir, "alpha.mdx"), page("ID_A", "Alpha"), "utf8");
  await writeFile(join(wikiDir, "beta.mdx"), page("ID_B", "Beta"), "utf8");
});

afterEach(async () => {
  _setAfterLockAcquireForTests(null);
  await rm(root, { recursive: true, force: true });
});

/** Rewrite one loaded doc's body and prepare it as a structural write. */
async function rewrite(doc: PageDoc, body: string) {
  doc.body = body;
  const prepared = await prepareStructural(
    [
      {
        slug: doc.slug,
        source: joinPage(doc.data, doc.body),
        intent: { kind: "structural-move" },
        prior: doc.source,
      },
    ],
    { cwd: root, wikiDir, authority: "human" },
  );
  if (!prepared.ok) throw new Error(prepared.errors.join("; "));
  return prepared.pages;
}

describe("withStructuralChange", () => {
  it("hands the body a corpus read after the lock was taken", async () => {
    // Someone edits Alpha in the window between the call and the lock. A
    // pre-lock snapshot would carry the old body straight back over that edit.
    let intervened = false;
    _setAfterLockAcquireForTests(async (locked) => {
      if (intervened || locked !== wikiDir) return;
      intervened = true;
      await writeFile(join(wikiDir, "alpha.mdx"), page("ID_A", "Alpha", "Intervening edit."), "utf8");
    });

    const { result } = await withStructuralChange(wikiDir, async (docs) => ({
      change: {},
      result: docs.find((doc) => doc.slug === "alpha")!.body.trim(),
    }));

    expect(intervened).toBe(true);
    expect(result).toBe("Intervening edit.");
  });

  it("commits writes before deletes and republishes the map once", async () => {
    const { map } = await withStructuralChange(wikiDir, async (docs) => ({
      change: {
        write: await rewrite(docs.find((doc) => doc.slug === "alpha")!, "Rewritten."),
        delete: ["beta"],
      },
      result: null,
    }));

    expect(map?.pages.map((entry) => entry.slug)).toEqual(["alpha"]);
    expect(await readPage("beta", wikiDir)).toBeNull();
    expect((await readFile(join(wikiDir, "alpha.mdx"), "utf8")).trim()).toContain("Rewritten.");
    expect((await readCommittedRoutingMap(wikiDir))?.pages).toHaveLength(1);
    // A structural commit is a Publication write, so it keeps the git hygiene.
    expect(await readFile(join(wikiDir, ".gitignore"), "utf8")).toContain("/.cache/\n");
    expect(await readFile(join(wikiDir, ".gitattributes"), "utf8")).toContain("*.mdx text eol=lf\n");
  });

  it("publishes nothing when the body decides against every op", async () => {
    const { result, map } = await withStructuralChange(wikiDir, async () => ({
      change: {},
      result: "declined",
    }));

    expect(result).toBe("declined");
    expect(map).toBeNull();
    // No map was republished, so the derived cache stays absent rather than
    // being rewritten by an operation that changed nothing.
    expect(await readCommittedRoutingMap(wikiDir)).toBeNull();
  });

  it("leaves the corpus untouched when the body throws", async () => {
    await expect(
      withStructuralChange(wikiDir, async () => {
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");

    expect((await readFile(join(wikiDir, "alpha.mdx"), "utf8"))).toContain("Body.");
    expect(await readPage("beta", wikiDir)).not.toBeNull();
  });

  it("nests inside an outer wiki write without deadlocking", async () => {
    // Batching several structural ops under one caller-held lock has to stay
    // possible — that is what the unlocked twin used to be for.
    const slugs = await withWikiWrite(wikiDir, async () => {
      const first = await withStructuralChange(wikiDir, async (docs) => ({
        change: { write: await rewrite(docs.find((d) => d.slug === "alpha")!, "One.") },
        result: docs.length,
      }));
      const second = await withStructuralChange(wikiDir, async (docs) => ({
        change: { write: await rewrite(docs.find((d) => d.slug === "beta")!, "Two.") },
        result: docs.length,
      }));
      return [first.result, second.result];
    });

    expect(slugs).toEqual([2, 2]);
    expect(await readFile(join(wikiDir, "alpha.mdx"), "utf8")).toContain("One.");
    expect(await readFile(join(wikiDir, "beta.mdx"), "utf8")).toContain("Two.");
  });

  /**
   * A new Area at `slug` beside a rewrite of `doc`, judged as one change. The
   * clone declares no trunk, so a person's change carries the trunk it
   * detected to persist once its Pages land.
   */
  async function createBeside(doc: PageDoc, slug: string) {
    doc.body = "Rewritten.";
    const prepared = await prepareStructural(
      [
        {
          slug: doc.slug,
          source: joinPage(doc.data, doc.body),
          intent: { kind: "structural-move" },
          prior: doc.source,
        },
        {
          slug,
          source: joinPage({ title: "Gamma", type: "overview", references: [] }, "An Area.\n"),
          intent: {
            kind: "area-jurisdiction",
            identity: {
              id: "ID_G",
              provenance: "structural",
              parent: null,
              role: "area",
              purpose: "Owns gamma.",
              generatedBy: { agent_id: "codewiki", version: null },
            },
          },
          prior: null,
        },
      ],
      { cwd: root, wikiDir, authority: "human", git: stampingGit({ cwd: root }).git },
    );
    if (!prepared.ok) throw new Error(prepared.errors.join("; "));
    expect(prepared.pages[1].policyWrites).not.toEqual({});
    return prepared.pages;
  }

  it("writes nothing when a Page moved after the corpus was read", async () => {
    // What a degraded, unlocked section lets happen: another writer lands
    // Alpha between this change's read and its commit. The change was judged
    // against the Alpha it read (Monotone capture among the judgments), so
    // none of it may land, not even the create beside it.
    const moved = page("ID_A", "Alpha", "Another writer's edit.");
    await expect(
      withStructuralChange(wikiDir, async (docs) => {
        const write = await createBeside(docs.find((doc) => doc.slug === "alpha")!, "gamma");
        await writeFile(join(wikiDir, "alpha.mdx"), moved, "utf8");
        return { change: { write, delete: ["beta"] }, result: null };
      }),
    ).rejects.toThrow(PageRevisionConflict);

    expect(await readFile(join(wikiDir, "alpha.mdx"), "utf8")).toBe(moved);
    expect(await readPage("gamma", wikiDir)).toBeNull();
    expect(await readPage("beta", wikiDir)).not.toBeNull();
    await expect(access(join(wikiDir, "policy.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never lets a create replace a file standing at its slug", async () => {
    // A Page whose frontmatter fails the schema is no doc, so its slug can
    // look free; the create must refuse rather than overwrite a human's file.
    const malformed = [
      "---",
      "title: Gamma",
      "type: not-a-type",
      "generated_at_sha: 0123456789ab",
      "---",
      "",
      "Mine.",
      "",
    ].join("\n");
    await writeFile(join(wikiDir, "gamma.mdx"), malformed, "utf8");
    await expect(
      withStructuralChange(wikiDir, async (docs) => ({
        change: { write: await createBeside(docs.find((doc) => doc.slug === "alpha")!, "gamma") },
        result: null,
      })),
    ).rejects.toThrow(/A Page already stands at "gamma"/);

    expect(await readFile(join(wikiDir, "gamma.mdx"), "utf8")).toBe(malformed);
    expect(await readFile(join(wikiDir, "alpha.mdx"), "utf8")).toBe(page("ID_A", "Alpha"));
    await expect(access(join(wikiDir, "policy.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("waits out a writer holding the lock past a plain write's wait, never committing unlocked", async () => {
    // A structural change decides its writes from the corpus it read under
    // the lock. Degrading to unlocked after a plain write's short wait would
    // read a corpus another writer is still changing.
    const release = await holdWikiLock(wikiDir);
    let settled = false;
    const change = withStructuralChange(wikiDir, async (docs) => ({
      change: { write: await rewrite(docs.find((doc) => doc.slug === "alpha")!, "Rewritten.") },
      result: null,
    })).finally(() => {
      settled = true;
    });
    await pastPlainWriteWait();
    expect(settled).toBe(false);
    expect(await readFile(join(wikiDir, "alpha.mdx"), "utf8")).toBe(page("ID_A", "Alpha"));
    await release();
    await change;
    expect(await readFile(join(wikiDir, "alpha.mdx"), "utf8")).toContain("Rewritten.");
  });

  it("exposes no way to commit outside the lock", () => {
    // The unlocked primitive is private; `withStructuralChange` is the only
    // door, and it holds the lock across read, mutate, and commit.
    expect(Object.keys(commit)).toEqual(["withStructuralChange"]);
  });
});
