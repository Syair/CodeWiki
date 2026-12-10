/**
 * The structural write boundary (COD-180).
 *
 * The interesting property is not what the commit tail writes — that is covered
 * by the ops that use it — but *when* the corpus it wrote from was read. These
 * tests pin the boundary: inside the lock, always, with no second entry point
 * that lets a caller opt out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GitPort } from "@/lib/git";
import { stampingGit } from "@/test/stamping-git";
import * as commit from "./commit";
import { withStructuralChange, type StructuralPass } from "./commit";
import * as publication from "./publication";
import { PageRevisionConflict } from "./publication-errors";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { _setAfterLockAcquireForTests, withWikiWrite } from "@/lib/wiki/store/write-lock";
import { readCommittedRoutingMap } from "@/test/routing-map-file";
import { readPage } from "@/lib/wiki/store/read";
import { loadPageDocs, pageCorpusFingerprint, type PageDoc } from "@/lib/wiki/store/wiki-pages";
import { scratchDir } from "@/test/scratch-dir";
import { stateChartBody, withModel } from "@/test/state-chart-page";
import { testFeature, testMap } from "@/test/feature-map";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { newPageId } from "@/lib/wiki/page/id";
import { holdWikiLock, pastPlainWriteWait } from "@/test/hold-wiki-lock";

// Called through, so a test can see what the pass hands Publication.
vi.mock("./publication", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./publication")>();
  return { ...actual, prepareStructural: vi.fn(actual.prepareStructural) };
});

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

/** A person's structural change over this test's wiki dir. */
const target = (git?: GitPort) => ({ cwd: root, wikiDir, authority: "human" as const, git });

/** The doc at `slug` in the pass's corpus. */
function docAt(pass: StructuralPass, slug: string): PageDoc {
  const doc = pass.docs.find((candidate) => candidate.slug === slug);
  if (!doc) throw new Error(`fixture: no ${slug}`);
  return doc;
}

/** Rewrite one loaded doc's body as a structural write. */
function rewrite(pass: StructuralPass, slug: string, body: string): void {
  const doc = docAt(pass, slug);
  doc.body = body;
  pass.write(doc, { kind: "structural-move" });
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

    const { result } = await withStructuralChange(target(), async (pass) =>
      docAt(pass, "alpha").body.trim(),
    );

    expect(intervened).toBe(true);
    expect(result).toBe("Intervening edit.");
  });

  it("reuses a snapshot only while the corpus still has its fingerprint", async () => {
    const stale = { docs: await loadPageDocs(wikiDir), corpusFingerprint: await pageCorpusFingerprint(wikiDir) };
    const reused = await withStructuralChange({ ...target(), snapshot: stale }, async (pass) =>
      pass.docs.every((doc) => stale.docs.includes(doc)),
    );
    expect(reused.result).toBe(true);

    await writeFile(join(wikiDir, "alpha.mdx"), page("ID_A", "Alpha", "Edited since."), "utf8");
    const reread = await withStructuralChange({ ...target(), snapshot: stale }, async (pass) =>
      docAt(pass, "alpha").body.trim(),
    );
    expect(reread.result).toBe("Edited since.");
  });

  it("commits writes before deletes and republishes the map once", async () => {
    const { map } = await withStructuralChange(target(), async (pass) => {
      rewrite(pass, "alpha", "Rewritten.");
      pass.delete(docAt(pass, "beta"));
    });

    expect(map?.pages.map((entry) => entry.slug)).toEqual(["alpha"]);
    expect(await readPage("beta", wikiDir)).toBeNull();
    expect((await readFile(join(wikiDir, "alpha.mdx"), "utf8")).trim()).toContain("Rewritten.");
    expect((await readCommittedRoutingMap(wikiDir))?.pages).toHaveLength(1);
    // A structural commit is a Publication write, so it keeps the git hygiene.
    expect(await readFile(join(wikiDir, ".gitignore"), "utf8")).toContain("/.cache/\n");
    expect(await readFile(join(wikiDir, ".gitattributes"), "utf8")).toContain("*.mdx text eol=lf\n");
  });

  it("writes a Page touched twice once, under the stronger intent, and never one it deletes", async () => {
    const prepareStructural = vi.mocked(publication.prepareStructural);
    prepareStructural.mockClear();
    await withStructuralChange(target(), async (pass) => {
      const alpha = docAt(pass, "alpha");
      alpha.body = "Rebound.";
      pass.write(alpha, { kind: "link-rebind" });
      pass.write(alpha, { kind: "structural-move" });
      const beta = docAt(pass, "beta");
      pass.write(beta, { kind: "link-rebind" });
      pass.delete(beta);
      pass.write(beta, { kind: "structural-move" });
    });
    const drafts = prepareStructural.mock.calls.flatMap(([batch]) => batch);
    expect(drafts.map((draft) => [draft.slug, draft.intent.kind])).toEqual([["alpha", "link-rebind"]]);
  });

  it("dissolves a Page into its successor: links rebound, children re-parented, the Page gone", async () => {
    await writeFile(
      join(wikiDir, "gamma.mdx"),
      page("ID_G", "Gamma", 'See <CrossLink id="ID_B" page="Beta">Beta</CrossLink>.').replace(
        "type: module",
        "type: module\nparent: ID_B",
      ),
      "utf8",
    );
    const { result } = await withStructuralChange(target(), async (pass) =>
      pass.dissolve(docAt(pass, "beta"), "ID_A"),
    );

    expect(result).toEqual({ rebound: 1, reparented: 1 });
    expect(await readPage("beta", wikiDir)).toBeNull();
    const gamma = splitPage((await readPage("gamma", wikiDir))!.source)!;
    expect(gamma.frontmatter.parent).toBe("ID_A");
    expect(gamma.body).toContain('<CrossLink id="ID_A" page="Beta">');
  });

  it("publishes nothing when the body decides against every op", async () => {
    const { result, map } = await withStructuralChange(target(), async () => "declined");

    expect(result).toBe("declined");
    expect(map).toBeNull();
    // No map was republished, so the derived cache stays absent rather than
    // being rewritten by an operation that changed nothing.
    expect(await readCommittedRoutingMap(wikiDir)).toBeNull();
  });

  it("leaves the corpus untouched when the body throws", async () => {
    await expect(
      withStructuralChange(target(), async () => {
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");

    expect((await readFile(join(wikiDir, "alpha.mdx"), "utf8"))).toContain("Body.");
    expect(await readPage("beta", wikiDir)).not.toBeNull();
  });

  it("nests inside an outer wiki write without deadlocking", async () => {
    // Batching several structural ops under one caller-held lock has to stay
    // possible.
    const slugs = await withWikiWrite(wikiDir, async () => {
      const first = await withStructuralChange(target(), async (pass) => {
        rewrite(pass, "alpha", "One.");
        return pass.docs.length;
      });
      const second = await withStructuralChange(target(), async (pass) => {
        rewrite(pass, "beta", "Two.");
        return pass.docs.length;
      });
      return [first.result, second.result];
    });

    expect(slugs).toEqual([2, 2]);
    expect(await readFile(join(wikiDir, "alpha.mdx"), "utf8")).toContain("One.");
    expect(await readFile(join(wikiDir, "beta.mdx"), "utf8")).toContain("Two.");
  });

  /**
   * A new Area at `slug` beside a rewrite of Alpha, judged as one change. The
   * clone declares no trunk, so a person's change carries the trunk it
   * detected to persist once its Pages land. Built by hand rather than
   * through `create`, which would mint a slug clear of the file at `slug`.
   */
  function createBeside(pass: StructuralPass, slug: string): void {
    rewrite(pass, "alpha", "Rewritten.");
    pass.write(
      {
        id: "ID_G",
        slug,
        path: join(wikiDir, `${slug}.mdx`),
        data: { title: "Gamma", type: "overview", references: [] },
        body: "An Area.\n",
        source: null,
      },
      { kind: "area-jurisdiction", identity: { id: "ID_G", purpose: "Owns gamma." } },
    );
  }

  it("mints a create's slug clear of every Page file, parsed or not, with its structural identity", async () => {
    await writeFile(join(wikiDir, "gamma.mdx"), "---\ntitle: Gamma\ntype: not-a-type\n---\n\nMine.\n", "utf8");
    const { result } = await withStructuralChange(target(stampingGit({ cwd: root }).git), (pass) =>
      pass.create({ title: "Gamma", role: "area", purpose: "Owns gamma.", files: ["src/g.ts"] }),
    );

    expect(result.slug).toBe("gamma-2");
    const created = splitPage((await readPage("gamma-2", wikiDir))!.source)!.frontmatter;
    expect(created).toMatchObject({
      id: result.id,
      role: "area",
      provenance: "structural",
      generated_by: { agent_id: "codewiki", version: null },
    });
    expect(created.references).toEqual([{ kind: "file", path: "src/g.ts" }]);
  });

  it("writes nothing when a Page moved after the corpus was read", async () => {
    // What a degraded, unlocked section lets happen: another writer lands
    // Alpha between this change's read and its commit. The change was judged
    // against the Alpha it read (Monotone capture among the judgments), so
    // none of it may land, not even the create beside it.
    const moved = page("ID_A", "Alpha", "Another writer's edit.");
    await expect(
      withStructuralChange(target(stampingGit({ cwd: root }).git), async (pass) => {
        createBeside(pass, "gamma");
        pass.delete(docAt(pass, "beta"));
        await writeFile(join(wikiDir, "alpha.mdx"), moved, "utf8");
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
      withStructuralChange(target(stampingGit({ cwd: root }).git), async (pass) => {
        createBeside(pass, "gamma");
      }),
    ).rejects.toThrow(/A Page already stands at "gamma"/);

    expect(await readFile(join(wikiDir, "gamma.mdx"), "utf8")).toBe(malformed);
    expect(await readFile(join(wikiDir, "alpha.mdx"), "utf8")).toBe(page("ID_A", "Alpha"));
    await expect(access(join(wikiDir, "policy.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  // Deliberately holds the real write lock past the plain-write wait before publishing.
  it("waits out a writer holding the lock past a plain write's wait, never committing unlocked", async () => {
    // A structural change decides its writes from the corpus it read under
    // the lock. Degrading to unlocked after a plain write's short wait would
    // read a corpus another writer is still changing.
    const release = await holdWikiLock(wikiDir);
    let settled = false;
    const change = withStructuralChange(target(), async (pass) => {
      rewrite(pass, "alpha", "Rewritten.");
    }).finally(() => {
      settled = true;
    });
    await pastPlainWriteWait();
    expect(settled).toBe(false);
    expect(await readFile(join(wikiDir, "alpha.mdx"), "utf8")).toBe(page("ID_A", "Alpha"));
    await release();
    await change;
    expect(await readFile(join(wikiDir, "alpha.mdx"), "utf8")).toContain("Rewritten.");
  }, 15_000);

  it("exposes no way to commit outside the lock", () => {
    // The unlocked primitive is private; `withStructuralChange` is the only
    // door, and it holds the lock across read, mutate, and commit.
    expect(Object.keys(commit)).toEqual(["withStructuralChange"]);
  });
});

describe("a structural change and the State charts it would drop", () => {
  const CHARTED = newPageId();
  beforeEach(async () => {
    await writeFile(join(wikiDir, "gamma.mdx"), page(CHARTED, "Gamma", stateChartBody()), "utf8");
    const map = testMap([testFeature("Sign in", { charts: [{ ownerPageId: CHARTED, chartId: "sign-in" }] })]);
    await writeFile(featureMapPath(wikiDir), JSON.stringify(map, null, 2), "utf8");
  });

  it("refuses to dissolve a Page into one that does not hold its chart, naming the chart and its Feature", async () => {
    const before = await readFile(join(wikiDir, "gamma.mdx"), "utf8");
    const change = withStructuralChange(target(), async (pass) => pass.dissolve(docAt(pass, "gamma"), "ID_A"));

    await expect(change).rejects.toMatchObject({
      code: "invalid",
      refusal: { errors: [expect.stringMatching(/"Gamma" holds the State chart "sign-in" \(Sign in to the app\).*"Sign in" links it/)] },
    });
    expect(await readFile(join(wikiDir, "gamma.mdx"), "utf8")).toBe(before);
  });

  it("refuses to dissolve a chart's Page with no successor", async () => {
    const change = withStructuralChange(target(), async (pass) => pass.dissolve(docAt(pass, "gamma"), null));
    await expect(change).rejects.toMatchObject({ refusal: { errors: [expect.stringContaining("nothing takes its place")] } });
    expect(await readPage("gamma", wikiDir)).not.toBeNull();
  });

  // Validates the successor's State chart and republishes the Routing map under the write lock.
  it("dissolves it once the successor holds the chart", async () => {
    await withStructuralChange(target(), async (pass) => {
      rewrite(pass, "alpha", stateChartBody());
      pass.dissolve(docAt(pass, "gamma"), "ID_A");
    });
    expect(await readPage("gamma", wikiDir)).toBeNull();
  }, 15_000);

  it("lets the successor take only the chart as the dissolved Page held it", async () => {
    const change = withStructuralChange(target(), async (pass) => {
      rewrite(pass, "alpha", withModel('label: "The dashboard is shown"', 'label: "Another screen"'));
      pass.dissolve(docAt(pass, "gamma"), "ID_A");
    });
    await expect(change).rejects.toThrow(/may not add or change a State chart \("sign-in"\)/);
    expect(await readPage("gamma", wikiDir)).not.toBeNull();
  });
});
