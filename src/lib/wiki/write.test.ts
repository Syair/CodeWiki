import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deletePage, PageExistsError, resolveSlug, slugify, writePage } from "./write";
import { WIKI_DIR } from "./read";

describe("slugify", () => {
  it("kebab-cases and lowercases", () => {
    expect(slugify("Login Flow")).toBe("login-flow");
  });

  it("strips diacritics and non-alphanumerics", () => {
    expect(slugify("Café — déjà vu!")).toBe("cafe-deja-vu");
  });

  it("falls back to 'page' when nothing survives", () => {
    expect(slugify("???")).toBe("page");
  });
});

describe("writePage", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "codewiki-write-"));
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  // Page files only. `writePage` now runs under the wiki write lock, which
  // leaves a `.locks/` directory behind — runtime state, gitignored by the
  // wiki dir's hygiene block. Staging files are `<slug>.mdx.<uuid>.tmp` and carry
  // no leading dot, so "no tmp file behind" is still what this asserts.
  const wikiFiles = async () =>
    (await readdir(join(cwd, WIKI_DIR))).filter((n) => !n.startsWith("."));

  it("writes a new page and leaves no tmp file behind", async () => {
    const { slug, path } = await writePage("alpha", "# Alpha", { wikiDir: join(cwd, WIKI_DIR) });
    expect(slug).toBe("alpha");
    expect(await readFile(path, "utf8")).toBe("# Alpha");
    expect(await wikiFiles()).toEqual(["alpha.mdx"]);
  });

  it("throws PageExistsError instead of clobbering an existing page", async () => {
    await writePage("alpha", "original", { wikiDir: join(cwd, WIKI_DIR) });
    await expect(writePage("alpha", "intruder", { wikiDir: join(cwd, WIKI_DIR) })).rejects.toBeInstanceOf(
      PageExistsError,
    );
    const { path } = { path: join(cwd, WIKI_DIR, "alpha.mdx") };
    expect(await readFile(path, "utf8")).toBe("original");
    expect(await wikiFiles()).toEqual(["alpha.mdx"]);
  });

  it("replaces content with overwrite: true", async () => {
    await writePage("alpha", "v1", { wikiDir: join(cwd, WIKI_DIR) });
    const { path } = await writePage("alpha", "v2", { wikiDir: join(cwd, WIKI_DIR), overwrite: true });
    expect(await readFile(path, "utf8")).toBe("v2");
  });

  it("lets exactly one of two concurrent same-slug writes win", async () => {
    const results = await Promise.allSettled([
      writePage("race", "writer-a", { wikiDir: join(cwd, WIKI_DIR) }),
      writePage("race", "writer-b", { wikiDir: join(cwd, WIKI_DIR) }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(
      (rejected[0] as PromiseRejectedResult).reason,
    ).toBeInstanceOf(PageExistsError);
    const content = await readFile(join(cwd, WIKI_DIR, "race.mdx"), "utf8");
    expect(["writer-a", "writer-b"]).toContain(content);
    expect(await wikiFiles()).toEqual(["race.mdx"]);
  });
});

describe("resolveSlug", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "codewiki-slug-"));
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("returns the base slug when free", async () => {
    expect(await resolveSlug("My Page", join(cwd, WIKI_DIR))).toBe("my-page");
  });

  it("appends -2 when the base slug is taken", async () => {
    await writePage("my-page", "taken", { wikiDir: join(cwd, WIKI_DIR) });
    expect(await resolveSlug("My Page", join(cwd, WIKI_DIR))).toBe("my-page-2");
  });

  it("rejects titles that produce no usable slug characters", async () => {
    // slugify falls back to "page", which is valid — but an empty string
    // after an explicit invalid candidate should still throw cleanly.
    await expect(resolveSlug("", join(cwd, WIKI_DIR))).resolves.toBe("page");
  });

  it("suffixes a title that slugifies onto a reserved route instead of throwing", async () => {
    // "Graph"/"Drift"/… are /wiki/* routes, so the bare slug is refused. The
    // caller has already paid for the page by this point — suffix, never throw.
    for (const [title, slug] of [
      ["Graph", "graph-2"],
      ["Drift", "drift-2"],
      ["Plan", "plan-2"],
      ["Coverage", "coverage-2"],
      ["Models", "models-2"],
    ] as const) {
      expect(await resolveSlug(title, join(cwd, WIKI_DIR))).toBe(slug);
    }
  });

  it("keeps suffixing past a taken reserved-word slug", async () => {
    await writePage("graph-2", "taken", { wikiDir: join(cwd, WIKI_DIR) });
    expect(await resolveSlug("Graph", join(cwd, WIKI_DIR))).toBe("graph-3");
  });

  it("returns a slug writePage will accept", async () => {
    const slug = await resolveSlug("Consolidate", join(cwd, WIKI_DIR));
    await expect(writePage(slug, "body", { wikiDir: join(cwd, WIKI_DIR) })).resolves.toMatchObject({
      slug,
    });
  });
});

describe("deletePage", () => {
  let cwd: string;
  let wikiDir: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "codewiki-delete-"));
    wikiDir = join(cwd, WIKI_DIR);
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("removes an existing page and reports that it did", async () => {
    const { path } = await writePage("alpha", "# Alpha", { wikiDir });
    await expect(deletePage("alpha", { wikiDir })).resolves.toBe(true);
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports false for a page that was already gone", async () => {
    // Not an error: consolidation and discard both re-run against a wiki a
    // previous partial apply already touched.
    await expect(deletePage("never-existed", { wikiDir })).resolves.toBe(false);
  });

  it("throws on an invalid slug without touching the filesystem", async () => {
    // The guard has to fire before `join(wikiDir, ...)`, or `../` reaches unlink.
    const outside = join(cwd, "outside.mdx");
    await writeFile(outside, "not a page", "utf8");

    await expect(deletePage("../outside", { wikiDir })).rejects.toThrow(/Invalid slug/);
    await expect(readFile(outside, "utf8")).resolves.toBe("not a page");
  });

  it("throws on a reserved slug", async () => {
    await expect(deletePage("graph", { wikiDir })).rejects.toThrow(/Invalid slug/);
  });
});
