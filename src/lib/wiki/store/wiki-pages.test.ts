import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "@/test/scratch-dir";

/**
 * Counts how many page reads are in flight at once — the observable that says
 * whether the corpus sweep overlaps its IO or serializes it.
 */
const readTracker = vi.hoisted(() => {
  const state = { active: 0, maxConcurrent: 0 };
  return {
    get maxConcurrent() {
      return state.maxConcurrent;
    },
    reset() {
      state.active = 0;
      state.maxConcurrent = 0;
    },
    enter() {
      state.active++;
      state.maxConcurrent = Math.max(state.maxConcurrent, state.active);
    },
    exit() {
      state.active--;
    },
  };
});

vi.mock("./read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./read")>();
  return {
    ...actual,
    readPage: async (slug: string, wikiDir: string) => {
      readTracker.enter();
      try {
        return await actual.readPage(slug, wikiDir);
      } finally {
        readTracker.exit();
      }
    },
  };
});

import {
  _clearPageParseCache,
  createCorpusCache,
  listPagesWithFrontmatter,
  loadPageDocs,
  loadWikiPage,
  loadWikiPages,
  pageCorpusFingerprint,
  readStableSnapshot,
  setIdentity,
  setParent,
  unionReferences,
  type PageDoc,
} from "./wiki-pages";
import { joinPage } from "@/lib/wiki/page/frontmatter";
import { loadOrBuildRoutingMap } from "./routing-map";
import { readCommittedRoutingMap } from "@/test/routing-map-file";
import { WIKI_DIR } from "./layout";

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
    _clearPageParseCache();
    readTracker.reset();
    dir = await scratchDir("codewiki-wikipages-");
    await mkdir(join(dir, WIKI_DIR), { recursive: true });
  });
  afterEach(async () => {
    _clearPageParseCache();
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

  it("overlaps its reads instead of walking the corpus one file at a time", async () => {
    for (let i = 0; i < 8; i++) {
      await writeFile(
        join(dir, WIKI_DIR, `p${i}.mdx`),
        GOOD.replace("id: P1", `id: P${i}`),
        "utf8",
      );
    }
    readTracker.reset();
    const pages = await loadWikiPages(join(dir, WIKI_DIR));

    // Order still follows listSlugs, but the reads were in flight together.
    expect(pages.map((p) => p.slug)).toEqual(["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7"]);
    expect(readTracker.maxConcurrent).toBeGreaterThan(1);
  });

  it("parses byte-identical pages once — the frontmatter is the same object", async () => {
    await writeFile(join(dir, WIKI_DIR, "one.mdx"), GOOD, "utf8");
    await writeFile(join(dir, WIKI_DIR, "two.mdx"), GOOD, "utf8");

    const pages = await loadWikiPages(join(dir, WIKI_DIR));
    expect(pages).toHaveLength(2);
    expect(pages[0].frontmatter).toBe(pages[1].frontmatter);
  });

  it("shares pure parses across production route bundles but rereads edits and isolates development reloads", async () => {
    const wikiDir = join(dir, WIKI_DIR);
    const file = join(wikiDir, "login.mdx");
    await writeFile(file, GOOD, "utf8");
    const readBundle = async () => {
      vi.resetModules();
      return import("./wiki-pages");
    };
    try {
      vi.stubEnv("NODE_ENV", "production");
      const reader = await readBundle();
      const api = await readBundle();
      const first = await reader.loadWikiPage("login", wikiDir);
      expect(first?.frontmatter?.title).toBe("Login");
      expect((await api.loadWikiPage("login", wikiDir))?.frontmatter).toBe(first?.frontmatter);
      await writeFile(file, GOOD.replace("Login", "Other"), "utf8");
      expect((await api.loadWikiPage("login", wikiDir))?.frontmatter?.title).toBe("Other");
      reader._clearPageParseCache();
      vi.stubEnv("NODE_ENV", "development");
      const previous = await (await readBundle()).loadWikiPage("login", wikiDir);
      const current = await (await readBundle()).loadWikiPage("login", wikiDir);
      expect(current?.frontmatter).toEqual(previous?.frontmatter);
      expect(current?.frontmatter).not.toBe(previous?.frontmatter);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("loads one Page in the same read view, or null when it is not on disk", async () => {
    await writeFile(join(dir, WIKI_DIR, "login.mdx"), GOOD, "utf8");
    await writeFile(join(dir, WIKI_DIR, "bad.mdx"), "not frontmatter", "utf8");
    const [login] = await loadWikiPages(join(dir, WIKI_DIR)).then((pages) =>
      pages.filter((page) => page.slug === "login"),
    );
    expect(await loadWikiPage("login", join(dir, WIKI_DIR))).toEqual(login);
    expect(await loadWikiPage("bad", join(dir, WIKI_DIR))).toMatchObject({ frontmatter: null });
    expect(await loadWikiPage("missing", join(dir, WIKI_DIR))).toBeNull();
  });

  it("re-parses the instant a page's bytes change", async () => {
    const path = join(dir, WIKI_DIR, "login.mdx");
    await writeFile(path, GOOD, "utf8");
    const before = await loadWikiPages(join(dir, WIKI_DIR));
    expect(before[0].frontmatter?.title).toBe("Login");

    // Same path, same slug — only the content moved. A page an agent just
    // rewrote must never come back from the memo.
    await writeFile(path, GOOD.replace("title: Login", "title: Renamed"), "utf8");
    const after = await loadWikiPages(join(dir, WIKI_DIR));
    expect(after[0].frontmatter?.title).toBe("Renamed");
    expect(after[0].source).toContain("title: Renamed");
  });
});

describe("corpus identity", () => {
  let wikiDir: string;
  beforeEach(async () => {
    wikiDir = join(await scratchDir("codewiki-corpus-"), WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(wikiDir, "login.mdx"), GOOD, "utf8");
  });
  afterEach(async () => {
    await rm(join(wikiDir, ".."), { recursive: true, force: true });
  });

  it("vouches for a snapshot only when the corpus held still across the read", async () => {
    const still = await readStableSnapshot(wikiDir, async () => "read");
    expect(still).toEqual({ value: "read", fingerprint: await pageCorpusFingerprint(wikiDir) });

    const moved = await readStableSnapshot(wikiDir, async () => {
      await writeFile(join(wikiDir, "new.mdx"), GOOD.replace("id: P1", "id: P2"), "utf8");
      return "read";
    });
    expect(moved).toEqual({ value: "read", fingerprint: null });
  });

  it("caches a derived value per corpus and rebuilds when a Page moves", async () => {
    const cache = createCorpusCache<number>(4);
    let builds = 0;
    const build = async () => ++builds;
    expect(await cache.load(wikiDir, build)).toBe(1);
    expect(await cache.load(wikiDir, build)).toBe(1);
    await writeFile(join(wikiDir, "new.mdx"), GOOD.replace("id: P1", "id: P2"), "utf8");
    expect(await cache.load(wikiDir, build)).toBe(2);
    expect(await cache.load(wikiDir, build, { version: "caller-held" })).toBe(3);
  });
});

describe("loadPageDocs + doc helpers", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await scratchDir("codewiki-pagedocs-");
    await mkdir(join(dir, WIKI_DIR), { recursive: true });
    _clearPageParseCache();
    readTracker.reset();
  });
  afterEach(async () => {
    _clearPageParseCache();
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

  it("bounds concurrent page-doc reads and keeps slug order", async () => {
    for (let i = 0; i < 8; i++) {
      await writeFile(
        join(dir, WIKI_DIR, `p${i}.mdx`),
        GOOD.replace("id: P1", `id: P${i}`),
        "utf8",
      );
    }
    const docs = await loadPageDocs(join(dir, WIKI_DIR));
    expect(docs.map((doc) => doc.slug)).toEqual([
      "p0",
      "p1",
      "p2",
      "p3",
      "p4",
      "p5",
      "p6",
      "p7",
    ]);
    expect(readTracker.maxConcurrent).toBeGreaterThan(1);
  });

  it("clones raw YAML for every writable load, so one doc's edits never reach the next", async () => {
    const source = GOOD.replace(
      "references:",
      "custom:\n  nested:\n    value: original\nreferences:",
    );
    await writeFile(join(dir, WIKI_DIR, "login.mdx"), source, "utf8");

    const first = await loadPageDocs(join(dir, WIKI_DIR));
    const refs = first[0].data.references as unknown[];
    refs.push({ kind: "file", path: "src/extra.ts" });
    (first[0].data.custom as { nested: { value: string } }).nested.value = "changed";

    const second = await loadPageDocs(join(dir, WIKI_DIR));
    expect(second[0].data.references).toHaveLength(1);
    expect((second[0].data.custom as { nested: { value: string } }).nested.value).toBe(
      "original",
    );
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

  /** A doc shaped like `loadPageDocs` returns, without the disk round-trip. */
  const refDoc = (id: string, references: unknown[]) =>
    ({ id, slug: id, path: `${id}.mdx`, data: { id, references }, body: "", source: null }) as PageDoc;

  it("dedupes by citation unit, not by the drift evidence attached to it", () => {
    // The normal case for a merge: both Pages cite the same symbol, captured at
    // different `generated_at_sha`. Structural equality kept both, and the stale
    // twin then reported Drift forever on a symbol that was current.
    const keep = refDoc("K", [
      { kind: "symbol", path: "src/a.ts", symbol: "foo", body_hash: "KEEP" },
    ]);
    const dissolve = refDoc("D", [
      { kind: "symbol", path: "src/a.ts", symbol: "foo", body_hash: "DISSOLVE" },
      { kind: "symbol", path: "src/b.ts", symbol: "bar", body_hash: "NEW" },
    ]);

    unionReferences(keep, dissolve);

    const refs = keep.data.references as { symbol: string; body_hash: string }[];
    expect(refs).toHaveLength(2);
    // The survivor keeps its *own* evidence: those hashes were captured against
    // the sha its frontmatter claims, so they are the ones Drift can answer for.
    expect(refs[0]).toMatchObject({ symbol: "foo", body_hash: "KEEP" });
    expect(refs[1]).toMatchObject({ symbol: "bar", body_hash: "NEW" });
  });

  it("treats the same citation as one however its YAML keys were ordered", () => {
    const keep = refDoc("K", [{ kind: "file", path: "src/a.ts" }]);
    const dissolve = refDoc("D", [{ path: "src/a.ts", kind: "file" }]);

    unionReferences(keep, dissolve);

    expect(keep.data.references).toHaveLength(1);
  });

  it("distinguishes the citation units of one file", () => {
    // A whole-file citation and a symbol citation of that file are different
    // units, and two line ranges in one file are different units too.
    const keep = refDoc("K", [{ kind: "file", path: "src/a.ts" }]);
    const dissolve = refDoc("D", [
      { kind: "symbol", path: "src/a.ts", symbol: "foo" },
      { kind: "lines", path: "src/a.ts", lines: [1, 10] },
      { kind: "lines", path: "src/a.ts", lines: [20, 30] },
    ]);

    unionReferences(keep, dissolve);

    expect(keep.data.references).toHaveLength(4);
  });

  it("repairs a survivor already carrying duplicates from an earlier merge", () => {
    const keep = refDoc("K", [
      { kind: "file", path: "src/a.ts", body_hash: "ONE" },
      { kind: "file", path: "src/a.ts", body_hash: "TWO" },
    ]);
    const dissolve = refDoc("D", []);

    unionReferences(keep, dissolve);

    const refs = keep.data.references as { body_hash: string }[];
    expect(refs).toHaveLength(1);
    expect(refs[0].body_hash).toBe("ONE");
  });

  it("falls back to structural equality for a shape that is not a Reference", () => {
    // Nothing can be said about identity here, so the old behaviour stands
    // rather than collapsing two unreadable entries into one.
    const keep = refDoc("K", [{ note: "hand-written" }]);
    const dissolve = refDoc("D", [{ note: "hand-written" }, { note: "other" }]);

    unionReferences(keep, dissolve);

    expect(keep.data.references).toHaveLength(2);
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
    dir = await scratchDir("codewiki-listpages-");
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
    dir = await scratchDir("codewiki-loadorbuild-");
    await mkdir(join(dir, WIKI_DIR), { recursive: true });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("builds and persists the map when it is missing", async () => {
    await writeFile(join(dir, WIKI_DIR, "login.mdx"), GOOD, "utf8");
    expect(await readCommittedRoutingMap(join(dir, WIKI_DIR))).toBeNull();

    const map = await loadOrBuildRoutingMap(join(dir, WIKI_DIR));
    expect(map.pages.map((p) => p.id)).toEqual(["P1"]);
    // Persisted — a subsequent plain load finds it.
    expect(await readCommittedRoutingMap(join(dir, WIKI_DIR))).not.toBeNull();
  });

  it("rebuilds a present map when the page corpus changes", async () => {
    await writeFile(join(dir, WIKI_DIR, "login.mdx"), GOOD, "utf8");
    await loadOrBuildRoutingMap(join(dir, WIKI_DIR)); // build once

    // A page added after the map was built changes the corpus fingerprint, so
    // the next reader heals the derived cache before returning it.
    await writeFile(
      join(dir, WIKI_DIR, "extra.mdx"),
      GOOD.replace("id: P1", "id: P2").replace("title: Login", "title: Extra"),
      "utf8",
    );
    const map = await loadOrBuildRoutingMap(join(dir, WIKI_DIR));
    expect(map.pages.map((p) => p.id)).toEqual(["P2", "P1"]);
  });
});
