import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdir, writeFile, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { newPageId } from "@/lib/wiki/page/id";
import { isValidPageId } from "@/lib/wiki/page/id-format";
import { scratchDir } from "@/test/scratch-dir";

/**
 * Counts corpus scans and how many ran at once — the observable that says
 * whether two routing-map rebuilds overlapped.
 */
const scanTracker = vi.hoisted(() => {
  const state: {
    calls: number;
    active: number;
    maxConcurrent: number;
    afterLoad?: (wikiDir: string) => void | Promise<void>;
  } = { calls: 0, active: 0, maxConcurrent: 0 };
  return {
    get calls() {
      return state.calls;
    },
    get maxConcurrent() {
      return state.maxConcurrent;
    },
    reset() {
      state.calls = 0;
      state.active = 0;
      state.maxConcurrent = 0;
      state.afterLoad = undefined;
    },
    setAfterLoad(afterLoad: (wikiDir: string) => void | Promise<void>) {
      state.afterLoad = afterLoad;
    },
    async runAfterLoad(wikiDir: string) {
      await state.afterLoad?.(wikiDir);
    },
    enter() {
      state.calls++;
      state.active++;
      state.maxConcurrent = Math.max(state.maxConcurrent, state.active);
    },
    exit() {
      state.active--;
    },
  };
});

vi.mock("./wiki-pages", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./wiki-pages")>();
  return {
    ...actual,
    loadWikiPages: async (wikiDir: string) => {
      scanTracker.enter();
      try {
        const pages = await actual.loadWikiPages(wikiDir);
        await scanTracker.runAfterLoad(wikiDir);
        return pages;
      } finally {
        scanTracker.exit();
      }
    },
  };
});
import {
  _clearRoutingMapIndexStatsForTests,
  _clearRoutingMapReadOnlyMemo,
  _clearRoutingMapValidationCache,
  _routingMapIndexStatsForTests,
  _routingMapValidationStatsForTests,
  ROUTING_MAP_VALIDATION_CACHE_MAX,
  buildRoutingMap,
  citingPages,
  compareCodepoints,
  ensurePageIds,
  ensureRoles,
  forestNodes,
  writeRoutingMap,
  loadOrBuildRoutingMap,
  loadOrBuildRoutingMapReadOnly,
  reportRoutingMapRebuildFailure,
  referencePaths,
  routingMapPageById,
  routingMapPagePositions,
  serializeRoutingMap,
  slimRoutingMap,
  type PageInput,
} from "./routing-map";
import { readCommittedRoutingMap } from "@/test/routing-map-file";
import { routingMapKeyPath, wikiWriteLockDir } from "./layout";
import { acquireCrossProcessLock, releaseCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { _setAfterLockAcquireForTests } from "./write-lock";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { listPageFiles, listSlugs } from "./read";
import { WIKI_DIR } from "./layout";
import { pageCorpusFingerprint } from "./wiki-pages";

describe("page ids", () => {
  it("mints sortable, well-formed, unique ids", () => {
    const a = newPageId(1_700_000_000_000);
    const b = newPageId(1_700_000_000_001);
    expect(isValidPageId(a)).toBe(true);
    expect(a).toHaveLength(26);
    expect(a).not.toEqual(b);
    // earlier timestamp sorts first
    expect(a < b).toBe(true);
  });

  it("rejects malformed ids", () => {
    expect(isValidPageId("not-an-id")).toBe(false);
    expect(isValidPageId("")).toBe(false);
    expect(isValidPageId("01J8Z".repeat(2))).toBe(false); // wrong length
  });
});

describe("buildRoutingMap (pure)", () => {
  const inputs: PageInput[] = [
    {
      id: "ID_WIKI",
      slug: "wiki-layer",
      title: "Wiki Layer",
      type: "module",
      parent: null,
      provenance: "outline",
      referencePaths: ["src/lib/wiki/read.ts", "src/lib/wiki/read.ts"],
    },
    {
      id: "ID_DRIFT",
      slug: "drift-module",
      title: "The drift detection module",
      type: "module",
      parent: "ID_WIKI",
      provenance: "outline",
      referencePaths: ["src/lib/drift/check.ts", "src/lib/wiki/read.ts"],
    },
  ];

  it("emits pages in slug order with flat paths", () => {
    const map = buildRoutingMap(inputs);
    expect(map.pages.map((p) => p.slug)).toEqual(["drift-module", "wiki-layer"]);
    expect(map.pages.find((p) => p.slug === "wiki-layer")!.path).toBe("wiki-layer.mdx");
  });

  it("orders Pages and reverse-index keys by code point, independent of input order", () => {
    const page = (slug: string, referencePaths: string[]): PageInput => ({
      id: `ID_${slug}`,
      slug,
      title: slug,
      type: "module",
      parent: null,
      provenance: "outline",
      referencePaths,
    });
    const pages = [
      page("b", ["src/z.ts", "src/a.ts"]),
      page("B", ["src/Z.ts"]),
      page("ab", ["src/a.ts"]),
      page("a-b", ["src/m.ts"]),
      page("a", ["src/z.ts"]),
    ];
    const map = buildRoutingMap(pages);
    // localeCompare would interleave cases (a, a-b, ab, b, B); code point
    // order is the same on every machine and ICU build.
    expect(map.pages.map((p) => p.slug)).toEqual(["B", "a", "a-b", "ab", "b"]);
    expect(Object.keys(map.byFile)).toEqual(["src/Z.ts", "src/a.ts", "src/m.ts", "src/z.ts"]);
    expect(map.byFile["src/z.ts"]).toEqual(["ID_a", "ID_b"]);
    expect(map.byFile["src/a.ts"]).toEqual(["ID_ab", "ID_b"]);

    const reversed = serializeRoutingMap(buildRoutingMap([...pages].reverse()));
    expect(reversed).toBe(serializeRoutingMap(map));
  });

  it("compares by code point, not UTF-16 code unit", () => {
    // U+1F600 is a surrogate pair (0xD83D…) and sorts below U+FFFD by code unit.
    expect(compareCodepoints("\u{1F600}", "�")).toBe(1);
    expect(compareCodepoints("�", "\u{1F600}")).toBe(-1);
    expect(compareCodepoints("a", "ab")).toBe(-1);
    expect(compareCodepoints("same", "same")).toBe(0);
    expect(["b", "a-b", "B", "a"].sort(compareCodepoints)).toEqual(["B", "a", "a-b", "b"]);
  });

  it("preserves the forest parent pointer", () => {
    const map = buildRoutingMap(inputs);
    expect(map.pages.find((p) => p.slug === "drift-module")!.parent).toBe("ID_WIKI");
    expect(map.pages.find((p) => p.slug === "wiki-layer")!.parent).toBeNull();
  });

  it("de-duplicates a page's reference paths", () => {
    const map = buildRoutingMap(inputs);
    expect(map.pages.find((p) => p.slug === "wiki-layer")!.references).toEqual([
      "src/lib/wiki/read.ts",
    ]);
  });

  it("materializes the reverse index (file -> citing ids)", () => {
    const map = buildRoutingMap(inputs);
    expect(map.byFile["src/lib/wiki/read.ts"]).toEqual(["ID_DRIFT", "ID_WIKI"]);
    expect(map.byFile["src/lib/drift/check.ts"]).toEqual(["ID_DRIFT"]);
  });

  it("is version 5, carries purpose, and carries canonical reader URLs", () => {
    const map = buildRoutingMap(inputs);
    expect(map.version).toBe(5);
    expect(map.pages.find((p) => p.id === "ID_WIKI")?.purpose).toBe("Wiki Layer");
    expect(map.pages.find((p) => p.id === "ID_WIKI")?.url).toBe(
      "/wiki/wiki-layer--ID_WIKI",
    );
  });

  it("materializes the Capability layer (ADR-0025)", () => {
    const cap = {
      path: "src/lib/cart.ts",
      symbol: "computeCartValue",
      purpose: "sum the total price of all items in a shopping cart",
      status: "exported" as const,
    };
    const map = buildRoutingMap([
      { ...inputs[0], capabilities: [cap] },
      inputs[1], // no capabilities supplied — defaults to []
    ]);
    expect(map.pages.find((p) => p.slug === "wiki-layer")!.capabilities).toEqual([cap]);
    expect(map.pages.find((p) => p.slug === "drift-module")!.capabilities).toEqual([]);
  });

  it("records per-page citation units and the bySymbol reverse index (ADR-0019)", () => {
    const map = buildRoutingMap([
      {
        id: "A",
        slug: "a",
        title: "A",
        type: "module",
        parent: null,
        provenance: "outline",
        referencePaths: ["src/x.ts", "src/y.ts"],
        units: {
          symbols: ["src/x.ts#foo", "src/x.ts#foo"],
          files: ["src/y.ts"],
          lines: ["src/x.ts#L1-9"],
        },
      },
      {
        id: "B",
        slug: "b",
        title: "B",
        type: "flow",
        parent: null,
        provenance: "outline",
        referencePaths: ["src/x.ts"],
        units: { symbols: ["src/x.ts#foo"], files: [], lines: [] },
      },
    ]);

    const a = map.pages.find((p) => p.id === "A")!;
    expect(a.symbols).toEqual(["src/x.ts#foo"]);
    expect(a.files).toEqual(["src/y.ts"]);
    expect(a.lines).toEqual(["src/x.ts#L1-9"]);
    // Both pages cite the same symbol → bySymbol lists both, in slug order.
    expect(map.bySymbol["src/x.ts#foo"]).toEqual(["A", "B"]);
  });
});

describe("citingPages", () => {
  const map = buildRoutingMap([
    {
      id: "ID_WIKI",
      slug: "wiki-layer",
      title: "Wiki Layer",
      type: "module",
      parent: null,
      provenance: "outline",
      referencePaths: ["src/lib/wiki/read.ts"],
    },
    {
      id: "ID_DRIFT",
      slug: "drift-module",
      title: "The drift detection module",
      type: "module",
      parent: "ID_WIKI",
      provenance: "outline",
      referencePaths: ["src/lib/wiki/read.ts", "src/lib/drift/check.ts"],
    },
  ]);

  it("answers pages-that-cite-this-file from byFile, in map order", () => {
    expect(citingPages(map, "src/lib/wiki/read.ts")).toEqual([
      { id: "ID_DRIFT", slug: "drift-module", title: "The drift detection module" },
      { id: "ID_WIKI", slug: "wiki-layer", title: "Wiki Layer" },
    ]);
  });

  it("drops the excluded slug", () => {
    expect(citingPages(map, "src/lib/wiki/read.ts", "wiki-layer")).toEqual([
      { id: "ID_DRIFT", slug: "drift-module", title: "The drift detection module" },
    ]);
  });

  it("returns [] for an uncited file", () => {
    expect(citingPages(map, "src/nope.ts")).toEqual([]);
  });
});

describe("citationUnits", () => {
  it("splits references into symbol / file / line units, distinct + sorted", async () => {
    const { citationUnits } = await import("./routing-map");
    const units = citationUnits([
      { kind: "symbol", path: "src/a.ts", symbol: "foo" },
      { kind: "symbol", path: "src/a.ts", symbol: "foo" }, // dupe
      { kind: "file", path: "src/b.ts" },
      { kind: "lines", path: "src/c.ts", lines: [3, 12] },
    ]);
    expect(units.symbols).toEqual(["src/a.ts#foo"]);
    expect(units.files).toEqual(["src/b.ts"]);
    expect(units.lines).toEqual(["src/c.ts#L3-12"]);
  });
});

describe("referencePaths", () => {
  it("pulls distinct paths across symbol/lines/file references", () => {
    const split = splitPage(
      [
        "---",
        "title: X",
        "type: flow",
        "generated_at_sha: abc1234",
        "references:",
        "  - kind: file",
        "    path: src/a.ts",
        "  - kind: symbol",
        "    path: src/a.ts",
        "    symbol: foo",
        "  - kind: lines",
        "    path: src/b.ts",
        "    lines: [1, 9]",
        "---",
        "",
        "body",
      ].join("\n"),
    );
    expect(split).not.toBeNull();
    expect(referencePaths(split!.frontmatter)).toEqual(["src/a.ts", "src/b.ts"]);
  });
});

describe("ensurePageIds + writeRoutingMap (on disk)", () => {
  let dir: string;

  const page = (title: string, type: string, refs: string) =>
    `---\ntitle: ${title}\ntype: ${type}\ngenerated_at_sha: abc1234\n${refs}---\n\nbody\n`;

  beforeEach(async () => {
    dir = await scratchDir("codewiki-map-");
    await mkdir(join(dir, ".codewiki"), { recursive: true });
    await writeFile(
      join(dir, ".codewiki", "wiki-layer.mdx"),
      page("Wiki Layer", "module", "references:\n  - kind: file\n    path: src/lib/wiki/read.ts\n"),
    );
    await writeFile(
      join(dir, ".codewiki", "drift-module.mdx"),
      page(
        "Drift module",
        "module",
        "references:\n  - kind: symbol\n    path: src/lib/drift/check.ts\n    symbol: checkDrift\n",
      ),
    );
  });

  afterEach(async () => {
    scanTracker.reset();
    await rm(dir, { recursive: true, force: true });
  });

  it("stamps ids + default provenance, idempotently", async () => {
    const first = await ensurePageIds(join(dir, WIKI_DIR));
    expect(first).toHaveLength(2);

    const raw = await readFile(join(dir, ".codewiki", "wiki-layer.mdx"), "utf8");
    const split = splitPage(raw)!;
    expect(isValidPageId(split.frontmatter.id!)).toBe(true);
    expect(split.frontmatter.provenance).toBe("outline");

    // Running again stamps nothing — ids are immutable.
    expect(await ensurePageIds(join(dir, WIKI_DIR))).toHaveLength(0);
  });

  it("publishes an id migration inside one re-entrant write lock", async () => {
    let acquisitions = 0;
    _setAfterLockAcquireForTests(() => {
      acquisitions++;
    });
    try {
      const stamped = await ensurePageIds(join(dir, WIKI_DIR));
      expect(stamped).toHaveLength(2);
    } finally {
      _setAfterLockAcquireForTests(null);
    }

    // The nested writeRoutingMap call reused the outer lease rather than
    // acquiring a second lock, and its publication is immediately readable.
    expect(acquisitions).toBe(1);
    const map = await readCommittedRoutingMap(join(dir, WIKI_DIR));
    expect(map?.pages).toHaveLength(2);
    expect(map?.pages.every((entry) => entry.id)).toBe(true);
  });

  it("serializes concurrent id migrations and publishes one complete map", async () => {
    const [first, second] = await Promise.all([
      ensurePageIds(join(dir, WIKI_DIR)),
      ensurePageIds(join(dir, WIKI_DIR)),
    ]);
    expect(first.length + second.length).toBe(2);
    const map = await readCommittedRoutingMap(join(dir, WIKI_DIR));
    expect(map?.pages.map((entry) => entry.id)).toHaveLength(2);
    expect(new Set(map?.pages.map((entry) => entry.id)).size).toBe(2);
  });

  it("does not stamp ids while another writer still holds the lock past a plain write's wait", async () => {
    // A slow disk (CI's Windows runners) can keep one stamper inside the lock
    // past the short wait a plain write gets before degrading to unlocked. A
    // stamp decides its content from what it read, so degrading it lets two
    // stampers mint different immutable ids for the same Page.
    const wikiDir = join(dir, WIKI_DIR);
    const token = await acquireCrossProcessLock(wikiWriteLockDir(wikiDir));
    expect(token).not.toBeNull();
    const stamping = ensurePageIds(wikiDir);
    await new Promise((resolve) => setTimeout(resolve, 800));
    const whileHeld = splitPage(await readFile(join(wikiDir, "wiki-layer.mdx"), "utf8"))!;
    expect(whileHeld.data.id).toBeUndefined();
    await releaseCrossProcessLock(wikiWriteLockDir(wikiDir), token!);
    expect(await stamping).toHaveLength(2);
  });

  it("stamps role:area on overviews only, idempotently (ADR-0032)", async () => {
    await writeFile(
      join(dir, ".codewiki", "core-area.mdx"),
      page("Core", "overview", "references:\n  - kind: file\n    path: src/lib/wiki/read.ts\n"),
    );
    await ensurePageIds(join(dir, WIKI_DIR));
    const stamped = await ensureRoles(join(dir, WIKI_DIR));
    expect(stamped).toEqual([{ slug: "core-area", role: "area" }]);

    const overview = splitPage(await readFile(join(dir, ".codewiki", "core-area.mdx"), "utf8"))!;
    expect(overview.frontmatter.role).toBe("area");
    // A module page (content) is left implicit — `content` is the inferred default.
    const mod = splitPage(await readFile(join(dir, ".codewiki", "wiki-layer.mdx"), "utf8"))!;
    expect(mod.frontmatter.role).toBeUndefined();

    const map = await readCommittedRoutingMap(join(dir, WIKI_DIR));
    expect(map?.pages.find((entry) => entry.slug === "core-area")?.role).toBe("area");

    expect(await ensureRoles(join(dir, WIKI_DIR))).toHaveLength(0);
  });

  it("builds + loads a routing map keyed by the stamped ids", async () => {
    await ensurePageIds(join(dir, WIKI_DIR));
    const written = await writeRoutingMap(join(dir, WIKI_DIR));
    const loaded = await readCommittedRoutingMap(join(dir, WIKI_DIR));

    expect(loaded).toEqual(written);
    expect(loaded!.pages.map((p) => p.slug)).toEqual(["drift-module", "wiki-layer"]);

    const wikiId = loaded!.pages.find((p) => p.slug === "wiki-layer")!.id;
    expect(loaded!.byFile["src/lib/wiki/read.ts"]).toEqual([wikiId]);
  });

  it("commits no machine-local identity: the file is a pure function of the Pages", async () => {
    // ADR-0013 amendment: the old `corpusFingerprint` hashed the absolute wiki
    // path and per-Page stat times, so every clone and every PR rewrote it.
    await ensurePageIds(join(dir, WIKI_DIR));
    const written = await writeRoutingMap(join(dir, WIKI_DIR));
    const raw = await readFile(join(dir, WIKI_DIR, "index.json"), "utf8");

    expect(raw).toBe(serializeRoutingMap(written));
    expect(raw).not.toContain("corpusFingerprint");
    expect(raw).not.toContain("\r");
    expect(raw).not.toContain(JSON.stringify(dir).slice(1, -1));
    expect(Object.keys(JSON.parse(raw))).toEqual(["version", "pages", "byFile", "bySymbol"]);

    // What the file was verified against lives in the machine-local key.
    const key = JSON.parse(await readFile(routingMapKeyPath(join(dir, WIKI_DIR)), "utf8"));
    expect(key).toMatchObject({
      version: 1,
      metadataFingerprint: await pageCorpusFingerprint(join(dir, WIKI_DIR)),
    });
    expect(key.indexSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rebuilds when a page is added, modified, or deleted on disk", async () => {
    await ensurePageIds(join(dir, WIKI_DIR));
    await writeRoutingMap(join(dir, WIKI_DIR));

    await writeFile(
      join(dir, WIKI_DIR, "new-page.mdx"),
      page("New page", "module", "id: ID_NEW\nreferences: []\n"),
      "utf8",
    );
    const added = await loadOrBuildRoutingMap(join(dir, WIKI_DIR));
    expect(added.pages.map((entry) => entry.slug)).toContain("new-page");

    const existingPath = join(dir, WIKI_DIR, "wiki-layer.mdx");
    const existing = await readFile(existingPath, "utf8");
    await writeFile(existingPath, existing.replace("title: Wiki Layer", "title: Wiki Layer revised"), "utf8");
    const modified = await loadOrBuildRoutingMap(join(dir, WIKI_DIR));
    expect(modified.pages.find((entry) => entry.slug === "wiki-layer")?.title).toBe(
      "Wiki Layer revised",
    );

    await rm(join(dir, WIKI_DIR, "drift-module.mdx"));
    const deleted = await loadOrBuildRoutingMap(join(dir, WIKI_DIR));
    expect(deleted.pages.map((entry) => entry.slug)).toEqual(["new-page", "wiki-layer"]);
    expect(await readCommittedRoutingMap(join(dir, WIKI_DIR))).toEqual(deleted);
  });

  it("trusts the committed map only through the machine-local key", async () => {
    await ensurePageIds(join(dir, WIKI_DIR));
    const wikiDir = join(dir, WIKI_DIR);
    const current = await writeRoutingMap(wikiDir);
    scanTracker.reset();
    expect(await loadOrBuildRoutingMap(wikiDir)).toEqual(current);
    expect(scanTracker.calls).toBe(0);

    // A fresh clone has no key. The rebuild matches the committed bytes, so
    // the file is left alone — here a CRLF checkout of the same map, which a
    // rewrite would have turned into LF — and only the key is recorded.
    const mapPath = join(wikiDir, "index.json");
    const crlf = (await readFile(mapPath, "utf8")).replace(/\n/g, "\r\n");
    await writeFile(mapPath, crlf, "utf8");
    await rm(join(wikiDir, ".cache"), { recursive: true, force: true });
    expect(await loadOrBuildRoutingMap(wikiDir)).toEqual(current);
    expect(scanTracker.calls).toBe(1);
    expect(await readFile(mapPath, "utf8")).toBe(crlf);

    // The recorded key now vouches for those CRLF bytes, so no rebuild follows.
    expect(await loadOrBuildRoutingMap(wikiDir)).toEqual(current);
    expect(scanTracker.calls).toBe(1);

    // A key for other bytes vouches for nothing: an edited map is rebuilt and
    // rewritten even though no Page changed.
    const edited = JSON.parse(crlf);
    edited.pages[0].title = "hand edited";
    await writeFile(mapPath, JSON.stringify(edited, null, 2) + "\n", "utf8");
    expect(await loadOrBuildRoutingMap(wikiDir)).toEqual(current);
    expect(scanTracker.calls).toBe(2);
    expect(await readFile(mapPath, "utf8")).toBe(serializeRoutingMap(current));
  });

  it("still parses an old map that carries a corpusFingerprint, and drops it on rewrite", async () => {
    await ensurePageIds(join(dir, WIKI_DIR));
    const wikiDir = join(dir, WIKI_DIR);
    const current = await writeRoutingMap(wikiDir);
    // The pre-amendment writer spread the map and appended the fingerprint.
    const legacy = {
      ...current,
      corpusFingerprint: "284146f201017b97e26662cea9c9b7e676b65a33",
    };
    await writeFile(join(wikiDir, "index.json"), JSON.stringify(legacy, null, 2) + "\n", "utf8");

    const loaded = await readCommittedRoutingMap(wikiDir);
    expect(loaded).toEqual(current);
    expect(loaded && "corpusFingerprint" in loaded).toBe(false);

    expect(await loadOrBuildRoutingMap(wikiDir)).toEqual(current);
    expect(await readFile(join(wikiDir, "index.json"), "utf8")).toBe(
      serializeRoutingMap(current),
    );
  });

  it("heals an index.json left with merge-conflict markers from the Pages", async () => {
    // The conflict rule (CONTEXT.md, Routing map): never hand-merge the map.
    await ensurePageIds(join(dir, WIKI_DIR));
    const wikiDir = join(dir, WIKI_DIR);
    const current = await writeRoutingMap(wikiDir);
    const serialized = serializeRoutingMap(current);
    await writeFile(
      join(wikiDir, "index.json"),
      serialized.replace('"version": 5', '<<<<<<< ours\n  "version": 5,\n=======\n  "version": 5\n>>>>>>> theirs'),
      "utf8",
    );
    expect(await readCommittedRoutingMap(wikiDir)).toBeNull();
    expect(await loadOrBuildRoutingMap(wikiDir)).toEqual(current);
    expect(await readFile(join(wikiDir, "index.json"), "utf8")).toBe(serialized);
  });

  it("reads without persisting: writes nothing and parses an unchanged wiki once", async () => {
    await ensurePageIds(join(dir, WIKI_DIR));
    const wikiDir = join(dir, WIKI_DIR);
    const current = await writeRoutingMap(wikiDir);
    const before = await readFile(join(wikiDir, "index.json"), "utf8");
    // A fresh clone as the read-only Live endpoint sees it: no key.
    await rm(join(wikiDir, ".cache"), { recursive: true, force: true });
    _clearRoutingMapReadOnlyMemo();
    scanTracker.reset();

    const first = await loadOrBuildRoutingMapReadOnly(wikiDir);
    const second = await loadOrBuildRoutingMapReadOnly(wikiDir);
    expect(first).toEqual(current);
    expect(second).toEqual(current);
    expect(scanTracker.calls).toBe(1);
    // Each caller gets its own copy of the memoized build.
    first.pages[0]!.title = "poisoned";
    expect((await loadOrBuildRoutingMapReadOnly(wikiDir)).pages[0]!.title).not.toBe(
      "poisoned",
    );
    expect(routingMapPageById(second, current.pages[0]!.id)?.slug).toBe(current.pages[0]!.slug);

    // A changed corpus is a different fingerprint, so it is rebuilt once more.
    await writeFile(
      join(wikiDir, "new-page.mdx"),
      page("New page", "module", "id: ID_NEW\nreferences: []\n"),
      "utf8",
    );
    const grown = await loadOrBuildRoutingMapReadOnly(wikiDir);
    expect(grown.pages.map((entry) => entry.slug)).toContain("new-page");
    expect(scanTracker.calls).toBe(2);

    await expect(stat(join(wikiDir, ".cache"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(wikiDir, "index.json"), "utf8")).toBe(before);
  });

  it("lets a non-persisting reader trust a key a writer recorded", async () => {
    await ensurePageIds(join(dir, WIKI_DIR));
    const wikiDir = join(dir, WIKI_DIR);
    const current = await writeRoutingMap(wikiDir);
    _clearRoutingMapReadOnlyMemo();
    scanTracker.reset();
    expect(await loadOrBuildRoutingMapReadOnly(wikiDir)).toEqual(current);
    expect(scanTracker.calls).toBe(0);
  });

  it("memoizes exact map bytes while isolating cloned maps and id/citing indexes", async () => {
    await ensurePageIds(join(dir, WIKI_DIR));
    const mapPath = join(dir, WIKI_DIR, "index.json");
    _clearRoutingMapValidationCache();
    _clearRoutingMapIndexStatsForTests();

    const first = await readCommittedRoutingMap(join(dir, WIKI_DIR));
    expect(first).not.toBeNull();
    first!.pages[0]!.title = "poisoned clone";
    const afterFirst = _routingMapIndexStatsForTests();
    expect(afterFirst.pageVisits).toBe(first!.pages.length);

    const second = await readCommittedRoutingMap(join(dir, WIKI_DIR));
    expect(second?.pages[0]?.title).not.toBe("poisoned clone");
    expect(_routingMapValidationStatsForTests()).toMatchObject({ calls: 1, size: 1 });
    expect(_routingMapIndexStatsForTests()).toEqual(afterFirst);

    // Repeated id/citing lookups reuse the metadata registered on each clone;
    // no page array walk is paid after the first validation/index build.
    expect(routingMapPageById(first!, first!.pages[0]!.id)?.slug).toBe(
      first!.pages[0]!.slug,
    );
    expect(routingMapPageById(second!, second!.pages[0]!.id)?.slug).toBe(
      second!.pages[0]!.slug,
    );
    const positions = routingMapPagePositions(first!, first!.pages[0]!.id) as number[];
    positions.pop();
    expect(routingMapPagePositions(second!, second!.pages[0]!.id)).toHaveLength(1);
    expect(citingPages(first!, "src/lib/wiki/read.ts")).toHaveLength(1);
    expect(citingPages(second!, "src/lib/wiki/read.ts")).toHaveLength(1);
    expect(_routingMapIndexStatsForTests()).toEqual(afterFirst);

    // A changed source is a distinct cache key even when it parses to an
    // equivalent map; malformed bytes are cached as a negative result too.
    await writeFile(mapPath, "{not-json", "utf8");
    expect(await readCommittedRoutingMap(join(dir, WIKI_DIR))).toBeNull();
    expect(await readCommittedRoutingMap(join(dir, WIKI_DIR))).toBeNull();
    expect(_routingMapValidationStatsForTests().calls).toBe(2);
  });

  it("keeps the exact-source validation cache bounded by its LRU limit", async () => {
    await ensurePageIds(join(dir, WIKI_DIR));
    const mapPath = join(dir, WIKI_DIR, "index.json");
    const raw = await readFile(mapPath, "utf8");
    _clearRoutingMapValidationCache();
    for (let i = 0; i <= ROUTING_MAP_VALIDATION_CACHE_MAX; i++) {
      await writeFile(mapPath, `${raw}${" ".repeat(i)}`, "utf8");
      expect(await readCommittedRoutingMap(join(dir, WIKI_DIR))).not.toBeNull();
    }
    expect(_routingMapValidationStatsForTests().size).toBe(
      ROUTING_MAP_VALIDATION_CACHE_MAX,
    );
  });

  it("retries a persisted rebuild until page inputs and metadata agree", async () => {
    await ensurePageIds(join(dir, WIKI_DIR));
    let changed = false;
    scanTracker.setAfterLoad(async (wikiDir) => {
      if (changed) return;
      changed = true;
      const path = join(wikiDir, "wiki-layer.mdx");
      const source = await readFile(path, "utf8");
      await writeFile(path, source.replace("title: Wiki Layer", "title: Wiki Layer revised"), "utf8");
    });

    try {
      const rebuilt = await writeRoutingMap(join(dir, WIKI_DIR));
      expect(rebuilt.pages.find((page) => page.slug === "wiki-layer")?.title).toBe(
        "Wiki Layer revised",
      );
      // The key vouches for the snapshot that was actually read, not the one
      // the first attempt started from.
      const key = JSON.parse(
        await readFile(routingMapKeyPath(join(dir, WIKI_DIR)), "utf8"),
      );
      expect(key.metadataFingerprint).toBe(
        await pageCorpusFingerprint(join(dir, WIKI_DIR)),
      );
      expect(await readCommittedRoutingMap(join(dir, WIKI_DIR))).toEqual(rebuilt);
      expect(scanTracker.calls).toBeGreaterThan(1);
    } finally {
      scanTracker.reset();
    }
  });

  it("refuses a non-persisted rebuild when the page corpus never stabilizes", async () => {
    await ensurePageIds(join(dir, WIKI_DIR));
    // ensurePageIds publishes a coherent map now; remove that snapshot so this
    // test exercises the missing-map, non-persisted rebuild path explicitly.
    await rm(join(dir, WIKI_DIR, "index.json"));
    let edit = 0;
    scanTracker.setAfterLoad(async (wikiDir) => {
      edit++;
      const path = join(wikiDir, "wiki-layer.mdx");
      const source = await readFile(path, "utf8");
      await writeFile(
        path,
        // The corpus fingerprint is size + mtimeNs + ctimeNs, so the edit has
        // to change the file's *length*: `Wiki Layer 1` and `Wiki Layer 2` are
        // the same size, leaving only the timestamp to tell two attempts
        // apart, and a filesystem whose clock ticks coarsely (windows-latest,
        // ~15.6ms) can stamp both writes identically. The corpus would then
        // read as stable and the rebuild would succeed, which is the opposite
        // of what this case is about. A title that grows cannot collide.
        source.replace(/^title: .*$/m, `title: Wiki Layer ${"x".repeat(edit)}`),
        "utf8",
      );
    });

    try {
      await expect(
        loadOrBuildRoutingMapReadOnly(join(dir, WIKI_DIR)),
      ).rejects.toThrow(/page corpus changed during all .* snapshot attempts/);
      expect(await readCommittedRoutingMap(join(dir, WIKI_DIR))).toBeNull();
      expect(edit).toBe(3);
    } finally {
      scanTracker.reset();
    }
  });

  it("reads a v4 routing map and derives missing purposes", async () => {
    await ensurePageIds(join(dir, WIKI_DIR));
    const current = await writeRoutingMap(join(dir, WIKI_DIR));
    const legacy = {
      ...current,
      version: 4,
      pages: current.pages.map(({ purpose, ...entry }) => {
        void purpose;
        return entry;
      }),
    };
    await writeFile(
      join(dir, WIKI_DIR, "index.json"),
      JSON.stringify(legacy),
      "utf8",
    );
    const loaded = await readCommittedRoutingMap(join(dir, WIKI_DIR));
    expect(loaded?.version).toBe(5);
    expect(loaded?.pages.every((entry) => entry.purpose.length > 0)).toBe(true);
    const rebuilt = await loadOrBuildRoutingMap(join(dir, WIKI_DIR));
    expect(rebuilt).toEqual(current);
    expect(JSON.parse(await readFile(join(dir, WIKI_DIR, "index.json"), "utf8")).version).toBe(5);
  });

  it("treats malformed JSON as a cache miss and heals it on load-or-build", async () => {
    await ensurePageIds(join(dir, WIKI_DIR));
    await writeRoutingMap(join(dir, WIKI_DIR));
    await writeFile(join(dir, WIKI_DIR, "index.json"), "{not-json", "utf8");

    expect(await readCommittedRoutingMap(join(dir, WIKI_DIR))).toBeNull();
    const rebuilt = await loadOrBuildRoutingMap(join(dir, WIKI_DIR));
    expect(rebuilt.pages.map((page) => page.slug)).toEqual([
      "drift-module",
      "wiki-layer",
    ]);
    expect(await readCommittedRoutingMap(join(dir, WIKI_DIR))).toEqual(rebuilt);
  });

  it("rejects a current-version map whose reverse index no longer matches pages", async () => {
    await ensurePageIds(join(dir, WIKI_DIR));
    const current = await writeRoutingMap(join(dir, WIKI_DIR));
    await writeFile(
      join(dir, WIKI_DIR, "index.json"),
      JSON.stringify({
        ...current,
        byFile: { ...current.byFile, "src/ghost.ts": ["missing-page-id"] },
      }),
      "utf8",
    );

    expect(await readCommittedRoutingMap(join(dir, WIKI_DIR))).toBeNull();
    const rebuilt = await loadOrBuildRoutingMap(join(dir, WIKI_DIR));
    expect(rebuilt.byFile["src/ghost.ts"]).toBeUndefined();
    expect(rebuilt).toEqual(current);
  });

  it("returns null when no map has been written yet", async () => {
    expect(await readCommittedRoutingMap(join(dir, WIKI_DIR))).toBeNull();
  });

  it("reports best-effort rebuild failures through the shared observable seam", () => {
    const error = new Error("index lock");
    const onReport = vi.fn();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      reportRoutingMapRebuildFailure("routing-map test", error, onReport);
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining("routing-map test"),
        error,
      );
      expect(onReport).toHaveBeenCalledWith(expect.stringContaining("index lock"));
    } finally {
      log.mockRestore();
    }
  });

  it("serializes concurrent rebuilds of the same map", async () => {
    // A rebuild is read-every-page-then-replace, so two overlapping scans are a
    // lost update: the scan that started first can publish last and drop a page
    // written in between. Overlapping scans are the precondition, so the pin is
    // that two rebuilds never scan at the same time.
    await ensurePageIds(join(dir, WIKI_DIR));
    scanTracker.reset();
    const [a, b] = await Promise.all([
      writeRoutingMap(join(dir, WIKI_DIR)),
      writeRoutingMap(join(dir, WIKI_DIR)),
    ]);
    expect(scanTracker.calls).toBe(2);
    expect(scanTracker.maxConcurrent).toBe(1);
    expect(a).toEqual(b);
    expect(await readCommittedRoutingMap(join(dir, WIKI_DIR))).toEqual(b);
  });

  it("omits an unreadable .mdx from the sweep and reports it as skipped", async () => {
    // A file an external agent could write: an underscore fails the slug
    // charset, `graph` shadows a /wiki route. Both are unreadable — they used
    // to be listed and then dropped in silence.
    await writeFile(
      join(dir, ".codewiki", "auth_flow.mdx"),
      page("Auth flow", "flow", "references: []\n"),
    );
    await writeFile(
      join(dir, ".codewiki", "graph.mdx"),
      page("Graph", "module", "references: []\n"),
    );
    await ensurePageIds(join(dir, WIKI_DIR));

    const { slugs, skipped } = await listPageFiles(join(dir, WIKI_DIR));
    expect(slugs).toEqual(["drift-module", "wiki-layer"]);
    expect(skipped).toEqual([
      { name: "auth_flow.mdx", reason: "invalid-characters" },
      { name: "graph.mdx", reason: "reserved-slug" },
    ]);
    expect(await listSlugs(join(dir, WIKI_DIR))).toEqual(slugs);

    const map = await writeRoutingMap(join(dir, WIKI_DIR));
    expect(map.pages.map((p) => p.slug)).toEqual(["drift-module", "wiki-layer"]);
  });
});

describe("forestNodes", () => {
  it("projects the map onto the invariant checker's view, resolving roles", () => {
    const map = buildRoutingMap([
      {
        id: "ID_CAT",
        slug: "shelf",
        title: "Shelf",
        type: "overview",
        role: "category",
        parent: null,
        provenance: "structural",
        referencePaths: [],
      },
      {
        id: "ID_A",
        slug: "area",
        title: "Area",
        type: "overview", // no explicit role — `roleOf` infers `area`
        parent: "ID_CAT",
        provenance: "outline",
        referencePaths: ["src/a.ts", "src/b.ts"],
      },
    ]);
    expect(forestNodes(map)).toEqual([
      { id: "ID_A", label: "area", role: "area", parent: "ID_CAT", referenceCount: 2 },
      { id: "ID_CAT", label: "shelf", role: "category", parent: null, referenceCount: 0 },
    ]);
  });
});

describe("slimRoutingMap", () => {
  const full = buildRoutingMap([
    {
      id: "ID_A",
      slug: "cart-total",
      title: "Cart total",
      type: "module",
      parent: null,
      provenance: "outline",
      referencePaths: ["src/cart.ts"],
      units: {
        symbols: ["src/cart.ts#cartTotal"],
        files: [],
        lines: [],
      },
      capabilities: [
        {
          path: "src/cart.ts",
          symbol: "cartTotal",
          purpose: "sum the total price of items in a cart",
          status: "exported",
          body_hash: "deadbeefdeadbeef",
          signature_hash: "feedfacefeedface",
        },
      ],
    },
  ]);

  it("drops the reverse indexes and per-page citation units", () => {
    const slim = slimRoutingMap(full) as Record<string, unknown> & {
      pages: Record<string, unknown>[];
    };
    expect(slim.byFile).toBeUndefined();
    expect(slim.bySymbol).toBeUndefined();
    const entry = slim.pages[0];
    expect(entry.symbols).toBeUndefined();
    expect(entry.files).toBeUndefined();
    expect(entry.lines).toBeUndefined();
  });

  it("keeps identity, forest, references, and version", () => {
    const slim = slimRoutingMap(full);
    expect(slim.version).toBe(full.version);
    const entry = slim.pages[0];
    expect(entry.id).toBe("ID_A");
    expect(entry.slug).toBe("cart-total");
    expect(entry.title).toBe("Cart total");
    expect(entry.type).toBe("module");
    expect(entry.parent).toBeNull();
    expect(entry.references).toEqual(["src/cart.ts"]);
  });

  it("strips drift hashes from capabilities but keeps the intent surface", () => {
    const cap = slimRoutingMap(full).pages[0].capabilities[0];
    expect(cap).toEqual({
      path: "src/cart.ts",
      symbol: "cartTotal",
      purpose: "sum the total price of items in a cart",
      status: "exported",
    });
    expect("body_hash" in cap).toBe(false);
    expect("signature_hash" in cap).toBe(false);
  });
});
