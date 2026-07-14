import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  listPagesWithFrontmatter,
  loadPageDocs,
  loadWikiPages,
  setIdentity,
  setParent,
  unionReferences,
} from "./wiki-pages";
import { joinPage } from "@/lib/drift/frontmatter";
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

describe("loadPageDocs + doc helpers", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "codewiki-pagedocs-"));
    await mkdir(join(dir, WIKI_DIR), { recursive: true });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("returns mutable docs for parseable pages only, with on-disk paths", async () => {
    await writeFile(join(dir, WIKI_DIR, "login.mdx"), GOOD, "utf8");
    await writeFile(join(dir, WIKI_DIR, "bad.mdx"), "not frontmatter", "utf8");

    const docs = await loadPageDocs(join(dir, WIKI_DIR));
    expect(docs.map((d) => d.slug)).toEqual(["login"]); // bad.mdx has no doc form
    expect(docs[0].id).toBe("P1");
    expect(docs[0].path.endsWith("login.mdx")).toBe(true);
    expect(docs[0].data.title).toBe("Login");
  });

  it("setParent sets and clears the forest parent; extra keys survive a round-trip", async () => {
    await writeFile(
      join(dir, WIKI_DIR, "login.mdx"),
      GOOD.replace("---\n\nBody.", "custom_key: kept\n---\n\nBody."),
      "utf8",
    );
    const [doc] = await loadPageDocs(join(dir, WIKI_DIR));

    setParent(doc, "P9");
    expect(doc.data.parent).toBe("P9");
    setParent(doc, null);
    expect("parent" in doc.data).toBe(false);

    // The doc's data is the raw YAML object: unknown keys survive joinPage.
    await writeFile(doc.path, joinPage(doc.data, doc.body), "utf8");
    expect(await readFile(doc.path, "utf8")).toContain("custom_key: kept");
  });

  it("setIdentity stamps id + provenance and updates the doc's own id", async () => {
    await writeFile(
      join(dir, WIKI_DIR, "unstamped.mdx"),
      GOOD.replace("id: P1\n", ""),
      "utf8",
    );
    const [doc] = await loadPageDocs(join(dir, WIKI_DIR));
    expect(doc.id).toBeNull();

    setIdentity(doc, { id: "NEW1", provenance: "outline" });
    expect(doc.id).toBe("NEW1");
    expect(doc.data.id).toBe("NEW1");
    expect(doc.data.provenance).toBe("outline");
  });

  it("unionReferences folds dissolve's refs into keep, structurally deduped", async () => {
    await writeFile(join(dir, WIKI_DIR, "keep.mdx"), GOOD, "utf8");
    await writeFile(
      join(dir, WIKI_DIR, "dissolve.mdx"),
      GOOD.replace("id: P1", "id: P2")
        .replace("title: Login", "title: Other")
        .replace("path: src/auth.ts", "path: src/other.ts"),
      "utf8",
    );
    const docs = await loadPageDocs(join(dir, WIKI_DIR));
    const keep = docs.find((d) => d.id === "P1")!;
    const dissolve = docs.find((d) => d.id === "P2")!;

    unionReferences(keep, dissolve);
    unionReferences(keep, dissolve); // idempotent — duplicates don't accumulate
    expect(
      (keep.data.references as { path: string }[]).map((r) => r.path).sort(),
    ).toEqual(["src/auth.ts", "src/other.ts"]);
  });
});

describe("listPagesWithFrontmatter", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "codewiki-listpages-"));
    await mkdir(join(dir, WIKI_DIR), { recursive: true });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("lists sidebar scalars, skipping pages without a valid title/type", async () => {
    await writeFile(join(dir, WIKI_DIR, "login.mdx"), GOOD, "utf8");
    await writeFile(join(dir, WIKI_DIR, "bad.mdx"), "not frontmatter", "utf8");

    const pages = await listPagesWithFrontmatter(join(dir, WIKI_DIR));
    expect(pages).toEqual([
      {
        slug: "login",
        title: "Login",
        type: "flow",
        role: null,
        generatedAt: null,
        id: "P1",
        parent: null,
      },
    ]);
  });

  it("stays lenient: valid scalars list the page even when deeper frontmatter is malformed", async () => {
    await writeFile(
      join(dir, WIKI_DIR, "half.mdx"),
      "---\ntitle: Half\ntype: flow\nreferences: [not, valid, refs\n---\n\nBody.",
      "utf8",
    );
    const pages = await listPagesWithFrontmatter(join(dir, WIKI_DIR));
    expect(pages.map((p) => p.slug)).toEqual(["half"]);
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
