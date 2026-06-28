import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadWikiPages } from "./wiki-pages";
import { loadOrBuildRoutingMap, loadRoutingMap } from "./routing-map";
import { WIKI_DIR } from "./read";

/** The shared page-read + load-or-build idiom behind the wiki index (COD-47). */

const GOOD = [
  "---",
  "id: P1",
  "title: Login",
  "type: flow",
  "generated_at_sha: abc1234",
  "references:",
  "  - kind: file",
  "    path: src/auth.ts",
  "---",
  "",
  "Body.",
  "",
].join("\n");

describe("loadWikiPages", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "codewiki-wikipages-"));
    await mkdir(join(dir, WIKI_DIR), { recursive: true });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("parses readable pages and keeps unparseable ones with null frontmatter", async () => {
    await writeFile(join(dir, WIKI_DIR, "login.mdx"), GOOD, "utf8");
    await writeFile(join(dir, WIKI_DIR, "bad.mdx"), "not frontmatter", "utf8");

    const pages = await loadWikiPages(join(dir, WIKI_DIR));
    const bySlug = new Map(pages.map((p) => [p.slug, p]));

    const good = bySlug.get("login")!;
    expect(good.frontmatter?.title).toBe("Login");
    expect(good.id).toBe("P1");
    expect(good.body).toContain("Body.");

    // Unparseable page is kept (source present) so the lenient sidebar still
    // sees it, while strict consumers skip it on the null frontmatter.
    const bad = bySlug.get("bad")!;
    expect(bad.frontmatter).toBeNull();
    expect(bad.body).toBeNull();
    expect(bad.id).toBeNull();
    expect(bad.source).toBe("not frontmatter");
  });

  it("returns an empty list for an empty wiki", async () => {
    expect(await loadWikiPages(join(dir, WIKI_DIR))).toEqual([]);
  });
});

describe("loadOrBuildRoutingMap", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "codewiki-loadorbuild-"));
    await mkdir(join(dir, WIKI_DIR), { recursive: true });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("builds and persists the map when it is missing", async () => {
    await writeFile(join(dir, WIKI_DIR, "login.mdx"), GOOD, "utf8");
    expect(await loadRoutingMap(join(dir, WIKI_DIR))).toBeNull();

    const map = await loadOrBuildRoutingMap(join(dir, WIKI_DIR));
    expect(map.pages.map((p) => p.id)).toEqual(["P1"]);
    // Persisted — a subsequent plain load finds it.
    expect(await loadRoutingMap(join(dir, WIKI_DIR))).not.toBeNull();
  });

  it("trusts a present, current-version map without rebuilding", async () => {
    await writeFile(join(dir, WIKI_DIR, "login.mdx"), GOOD, "utf8");
    await loadOrBuildRoutingMap(join(dir, WIKI_DIR)); // build once

    // A page added AFTER the map was built must NOT appear: the map is a cache
    // trusted until a writer rebuilds it (ADR-0013 freshness contract).
    await writeFile(
      join(dir, WIKI_DIR, "extra.mdx"),
      GOOD.replace("id: P1", "id: P2").replace("title: Login", "title: Extra"),
      "utf8",
    );
    const map = await loadOrBuildRoutingMap(join(dir, WIKI_DIR));
    expect(map.pages.map((p) => p.id)).toEqual(["P1"]); // stale-by-design
  });
});
