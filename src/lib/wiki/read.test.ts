import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isValidSlug, listPageFiles, listSlugs, readPage, RESERVED_SLUGS } from "./read";
import { STATIC_WIKI_ROUTE_SLUGS } from "./static-routes";

describe("isValidSlug", () => {
  // This is the containment guard between a wire-supplied slug and
  // `join(wikiDir, `${slug}.mdx`)` — every reader and writer calls it before
  // building a path. It had no test at all.
  it("rejects anything that could escape the wiki directory", () => {
    for (const slug of [
      "../evil",
      "../../etc/passwd",
      "a/b",
      "a\\b",
      "..",
      ".",
      "",
      ".hidden",
      "-leading-dash",
      "has space",
      "has.dot",
      "has_underscore",
      "trailing/",
      "/absolute",
      "C:\\windows",
      "page\u0000.mdx",
      "café",
    ]) {
      expect(isValidSlug(slug), `expected ${JSON.stringify(slug)} to be rejected`).toBe(false);
    }
  });

  it("rejects reserved slugs so a page cannot shadow a non-page route", () => {
    for (const slug of RESERVED_SLUGS) {
      expect(isValidSlug(slug)).toBe(false);
      // Case-insensitively — the filesystem is case-insensitive on Windows and
      // macOS, so `Plan.mdx` would resolve to the same file as `plan.mdx`.
      expect(isValidSlug(slug.toUpperCase())).toBe(false);
    }
  });

  it("keeps reserved slugs synchronized with first-level static wiki routes", async () => {
    const routeRoot = resolve(process.cwd(), "src/app/(app)/wiki");
    const staticRoutes = (await readdir(routeRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("["))
      .map((entry) => entry.name)
      .sort();

    expect([...STATIC_WIKI_ROUTE_SLUGS].sort()).toEqual(staticRoutes);
    expect([...RESERVED_SLUGS].sort()).toEqual(staticRoutes);
  });

  it("accepts the shapes slugify actually produces", () => {
    for (const slug of ["a", "login-flow", "adr-0013", "x1", "page", "9lives"]) {
      expect(isValidSlug(slug), `expected ${JSON.stringify(slug)} to be accepted`).toBe(true);
    }
  });
});

describe("listPageFiles", () => {
  let wikiDir: string;

  beforeEach(async () => {
    wikiDir = await mkdtemp(join(tmpdir(), "codewiki-read-"));
  });

  afterEach(async () => {
    await rm(wikiDir, { recursive: true, force: true });
  });

  const write = (name: string) => writeFile(join(wikiDir, name), "# page\n", "utf8");

  it("returns an empty result for a wiki directory that does not exist", async () => {
    await expect(listPageFiles(join(wikiDir, "nope"))).resolves.toEqual({
      slugs: [],
      skipped: [],
    });
  });

  it("lists readable slugs sorted, ignoring non-mdx and dotfiles", async () => {
    await write("beta.mdx");
    await write("alpha.mdx");
    await write("notes.txt");
    await write(".draft.mdx");
    await mkdir(join(wikiDir, ".locks"), { recursive: true });

    const { slugs, skipped } = await listPageFiles(wikiDir);
    expect(slugs).toEqual(["alpha", "beta"]);
    expect(skipped).toEqual([]);
  });

  it("reports an unreadable .mdx instead of dropping it silently", async () => {
    // The whole point of the skipped list: these files are committed, visible
    // in the directory, and invisible to every sweep — so something has to name
    // them. `graph` is a reserved route word; `auth_flow` has an underscore.
    await write("ok.mdx");
    await write("graph.mdx");
    await write("auth_flow.mdx");

    const { slugs, skipped } = await listPageFiles(wikiDir);
    expect(slugs).toEqual(["ok"]);
    expect(skipped).toEqual([
      { name: "auth_flow.mdx", reason: "invalid-characters" },
      { name: "graph.mdx", reason: "reserved-slug" },
    ]);
  });

  it("reports a mixed-case MDX extension instead of routing a noncanonical file", async () => {
    await write("Auth.MDX");
    const result = await listPageFiles(wikiDir);
    expect(result.slugs).toEqual([]);
    expect(result.skipped).toEqual([
      { name: "Auth.MDX", reason: "noncanonical-extension" },
    ]);
  });

  it("listSlugs returns only the readable half", async () => {
    await write("ok.mdx");
    await write("graph.mdx");
    expect(await listSlugs(wikiDir)).toEqual(["ok"]);
  });
});

describe("readPage", () => {
  let wikiDir: string;

  beforeEach(async () => {
    wikiDir = await mkdtemp(join(tmpdir(), "codewiki-read-"));
  });

  afterEach(async () => {
    await rm(wikiDir, { recursive: true, force: true });
  });

  it("refuses a traversal slug without touching the filesystem", async () => {
    // The file exists and is readable; only the guard stands between the
    // caller and it.
    const outside = join(wikiDir, "outside.mdx");
    await writeFile(outside, "secret", "utf8");
    const nested = join(wikiDir, "w");
    await mkdir(nested, { recursive: true });

    await expect(readPage("../outside", nested)).resolves.toBeNull();
  });

  it("returns null for a slug that is simply absent", async () => {
    await expect(readPage("missing", wikiDir)).resolves.toBeNull();
  });

  it("reads a page that exists", async () => {
    await writeFile(join(wikiDir, "alpha.mdx"), "# Alpha\n", "utf8");
    const page = await readPage("alpha", wikiDir);
    expect(page?.slug).toBe("alpha");
    expect(page?.source).toBe("# Alpha\n");
  });
});
