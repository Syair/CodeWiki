import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { type GitPort } from "@/lib/git";
import { createFakeGit } from "@/test/fake-git";
import { mkdir, readFile, writeFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { contentHash } from "@/lib/code/hash";
import type { SymbolResolver } from "@/lib/code/symbol-index";
import { indexSymbols } from "@/lib/code/symbol-index";
import { createSweepResolver } from "@/lib/drift/check";
import type { FileCache } from "@/lib/drift/check";
import { createFileCache } from "@/lib/code/read-source";
import { CapabilitySchema, FrontmatterSchema, type Capability } from "@/lib/wiki/page/schema";
import { buildRoutingMap, loadOrBuildRoutingMap, type PageInput } from "@/lib/wiki/store/routing-map";
import { capabilitySearchHits, capabilityTokens, searchCapabilities } from "./capability-search";
import { fixedPlacement, type EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import type { Placement } from "@/lib/wiki/placement/placement-summary";
import { readPage } from "@/lib/wiki/store/read";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";

// A pass-through spy, so a test can count the Page reads one search makes.
vi.mock("@/lib/wiki/store/read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki/store/read")>();
  return { ...actual, readPage: vi.fn(actual.readPage) };
});

function cap(over: Partial<Capability> = {}): Capability {
  return {
    path: "src/cart.ts",
    symbol: "computeCartValue",
    purpose: "sum the total price of all items in a shopping cart",
    status: "exported",
    ...over,
  };
}

function input(over: Partial<PageInput> = {}): PageInput {
  return {
    id: "CART",
    slug: "cart-module",
    title: "Cart module",
    type: "module",
    parent: null,
    provenance: "outline",
    referencePaths: [],
    ...over,
  };
}

describe("Capability schema (ADR-0025)", () => {
  it("accepts a well-formed capability and defaults the frontmatter list", () => {
    expect(CapabilitySchema.safeParse(cap()).success).toBe(true);
    const fm = FrontmatterSchema.parse({
      title: "T",
      type: "module",
      generated_at_sha: "abc1234",
    });
    expect(fm.capabilities).toEqual([]); // pre-Capability pages validate
  });

  it("rejects a bad status and a missing purpose", () => {
    expect(
      CapabilitySchema.safeParse({ ...cap(), status: "public" }).success,
    ).toBe(false);
    const noPurpose: Record<string, unknown> = { ...cap() };
    delete noPurpose.purpose;
    expect(CapabilitySchema.safeParse(noPurpose).success).toBe(false);
  });
});

describe("searchCapabilities (pure)", () => {
  const map = buildRoutingMap([
    input({ capabilities: [cap()] }),
    input({
      id: "AUTH",
      slug: "auth-module",
      title: "Auth module",
      capabilities: [
        cap({
          path: "src/auth.ts",
          symbol: "hashPassword",
          purpose: "hash a password with a per-user salt",
          status: "internal",
        }),
      ],
    }),
  ]);

  it("matches intent words the symbol name doesn't contain (failure mode #2)", () => {
    const hits = searchCapabilities(map, "sum total prices of a cart");
    expect(hits.map((h) => h.capability.symbol)).toEqual(["computeCartValue"]);
    expect(hits[0].score).toBeGreaterThanOrEqual(0.2);
  });

  it("also matches the camel-split symbol name", () => {
    expect([...capabilityTokens(cap())]).toContain("compute");
    const hits = searchCapabilities(map, "compute cart value");
    expect(hits[0]?.capability.symbol).toBe("computeCartValue");
  });

  it("returns nothing for an unrelated query", () => {
    expect(searchCapabilities(map, "render mermaid diagrams")).toEqual([]);
  });

  it("carries the reuse status through", () => {
    const hits = searchCapabilities(map, "hash a password salt");
    expect(hits[0].capability.status).toBe("internal");
  });
});

describe("searchCapabilities dedup by path#symbol (ADR-0026)", () => {
  it("returns one hit per path#symbol, keeping the higher-scoring page", () => {
    // The same reusable function documented by two non-Module pages: a flow
    // with vague wording (low score) and an overview in searcher's terms (high).
    const map = buildRoutingMap([
      input({
        id: "FLOW",
        slug: "checkout-flow",
        title: "Checkout flow",
        type: "flow",
        capabilities: [cap({ purpose: "cart handling helper used at checkout" })],
      }),
      input({
        id: "OVERVIEW",
        slug: "cart-overview",
        title: "Cart overview",
        type: "overview",
        capabilities: [
          cap({ purpose: "sum the total price of all items in a shopping cart" }),
        ],
      }),
    ]);
    const hits = searchCapabilities(map, "sum total price of items in cart");
    expect(hits).toHaveLength(1);
    expect(hits[0].capability.symbol).toBe("computeCartValue");
    expect(hits[0].entry.slug).toBe("cart-overview"); // higher score wins
  });

  it("breaks a score tie by owning page slug", () => {
    const shared = cap(); // identical purpose → identical score on both pages
    const map = buildRoutingMap([
      input({ id: "B", slug: "b-page", type: "flow", capabilities: [shared] }),
      input({ id: "A", slug: "a-page", type: "overview", capabilities: [shared] }),
    ]);
    const hits = searchCapabilities(map, "sum total prices of a cart");
    expect(hits).toHaveLength(1);
    expect(hits[0].entry.slug).toBe("a-page"); // slug tie-break, not page order
  });
});

describe("capabilitySearchHits (drift-governed, ADR-0025)", () => {
  let cwd: string;
  const FRESH_BODY = "function computeCartValue() { /* fresh */ }";
  const SIG = "function computeCartValue()";

  // One page, three capabilities against the same real file; the fake resolver
  // decides each symbol's fate: resolved-matching (fresh), resolved-changed
  // (stale), gone (broken → suppressed).
  const resolver: SymbolResolver = async (_source, _lang, symbol) => {
    if (symbol === "computeCartValue")
      return { startLine: 1, endLine: 1, text: FRESH_BODY, signature: SIG };
    if (symbol === "formatCartLabel")
      return { startLine: 2, endLine: 2, text: "CHANGED BODY", signature: "sig2" };
    if (symbol === "unknownCart")
      return { startLine: 3, endLine: 3, text: "UNVERIFIED BODY", signature: "sig3" };
    return null; // emptyCart: renamed away
  };

  beforeEach(async () => {
    cwd = await scratchDir("capsearch-");
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "cart.ts"), "// contents probed via fake resolver\n", "utf8");
    const page = [
      "---",
      "id: CART",
      "title: Cart module",
      "type: module",
      "generated_at_sha: abc1234",
      "capabilities:",
      "  - path: src/cart.ts",
      "    symbol: computeCartValue",
      "    purpose: sum the total price of all items in a shopping cart",
      "    status: exported",
      `    body_hash: "${contentHash(FRESH_BODY)}"`,
      `    signature_hash: "${contentHash(SIG)}"`,
      "  - path: src/cart.ts",
      "    symbol: formatCartLabel",
      "    purpose: format a cart summary label for display",
      "    status: exported",
      `    body_hash: "${contentHash("ORIGINAL BODY")}"`,
      `    signature_hash: "${contentHash("sig2")}"`,
      "  - path: src/cart.ts",
      "    symbol: unknownCart",
      "    purpose: inspect a cart without captured evidence",
      "    status: internal",
      "  - path: src/cart.ts",
      "    symbol: emptyCart",
      "    purpose: remove every item from the cart",
      "    status: internal",
      `    body_hash: "${contentHash("whatever")}"`,
      "---",
      "",
      "# Cart module",
      "",
    ].join("\n");
    await writeFile(join(cwd, WIKI_DIR, "cart-module.mdx"), page, "utf8");
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("suppresses Broken, flags Stale, returns Fresh clean", async () => {
    const hits = await capabilitySearchHits(cwd, join(cwd, WIKI_DIR), "cart", {
      resolver,
    });
    const bySymbol = Object.fromEntries(hits.map((h) => [h.symbol, h]));

    // Broken (symbol gone) never appears — a dangling pointer is worse than nothing.
    expect(bySymbol.emptyCart).toBeUndefined();
    // Stale (body changed since described) is returned, flagged.
    expect(bySymbol.formatCartLabel).toMatchObject({
      stale: true,
      driftState: "stale",
      verifiable: true,
    });
    // Fresh (hash matches) is returned clean.
    expect(bySymbol.computeCartValue).toMatchObject({
      stale: false,
      driftState: "fresh",
      verifiable: true,
    });
    // Hashless but resolvable evidence is explicitly Unknown, not current.
    expect(bySymbol.unknownCart).toMatchObject({
      stale: false,
      driftState: "unknown",
      verifiable: false,
    });
    expect(hits).toHaveLength(3);
  });

  it("suppresses every capability whose file is gone", async () => {
    await rm(join(cwd, "src", "cart.ts"));
    const hits = await capabilitySearchHits(cwd, join(cwd, WIKI_DIR), "cart", {
      resolver,
    });
    expect(hits).toEqual([]);
  });

  it("checks references concurrently with a bounded shared file/resolver cache", async () => {
    let active = 0;
    let maxActive = 0;
    let entered = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const parallelResolver: SymbolResolver = async (_source, _lang, symbol) => {
      active++;
      entered++;
      maxActive = Math.max(maxActive, active);
      await gate;
      active--;
      if (symbol === "emptyCart") return null;
      return { startLine: 1, endLine: 1, text: FRESH_BODY, signature: SIG };
    };
    const pending = capabilitySearchHits(cwd, join(cwd, WIKI_DIR), "cart", {
      resolver: parallelResolver,
      limit: 4,
    });
    for (let attempt = 0; attempt < 100 && entered < 2; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(maxActive).toBeGreaterThan(1);
    release();
    const hits = await pending;
    expect(hits.map((hit) => hit.symbol)).toEqual([
      "computeCartValue",
      "formatCartLabel",
      "unknownCart",
    ]);
  });

  it("caps returned candidates and treats resolver failures as deterministic Unknown", async () => {
    const failing: SymbolResolver = async (_source, _lang, symbol) => {
      if (symbol === "computeCartValue") throw new Error("transient parser failure");
      return { startLine: 1, endLine: 1, text: FRESH_BODY, signature: SIG };
    };
    const hits = await capabilitySearchHits(cwd, join(cwd, WIKI_DIR), "cart", {
      resolver: failing,
      limit: 1,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0].driftState).toBe("unknown");
    await expect(stat(join(cwd, WIKI_DIR, "index.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("shares one source-file promise across every capability in a request", async () => {
    const files: FileCache = createFileCache();
    await capabilitySearchHits(cwd, join(cwd, WIKI_DIR), "cart", {
      resolver,
      files,
      limit: 4,
    });
    expect([...files.keys()]).toEqual(["src/cart.ts"]);
  });

  it("uses one production tree-sitter index for every capability in a file", async () => {
    await writeFile(
      join(cwd, "src", "cart.ts"),
      [
        "export function computeCartValue() {}",
        "export function formatCartLabel() {}",
        "export function unknownCart() {}",
        "export function emptyCart() {}",
        "",
      ].join("\n"),
      "utf8",
    );
    let indexCalls = 0;
    const hits = await capabilitySearchHits(cwd, join(cwd, WIKI_DIR), "cart", {
      limit: 4,
      resolverFactory: () =>
        createSweepResolver((source, lang) => {
          indexCalls += 1;
          return indexSymbols(source, lang);
        }),
    });
    expect(indexCalls).toBe(1);
    expect(hits.map((hit) => hit.symbol)).toEqual([
      "computeCartValue",
      "emptyCart",
      "formatCartLabel",
      "unknownCart",
    ]);
  });

  describe("Evidence placement (ADR-0059)", () => {
    const newer = (value: string): Placement => ({
      class: "newer",
      full: value.padEnd(40, "0"),
      line: "tracking",
    });
    const onLine = (value: string): Placement => ({ class: "line", full: value, line: "local" });

    /** Records every `place` call, so a test sees what one request placed. */
    function recording(classify: (value: string) => Placement) {
      const inner = fixedPlacement(classify);
      const asked: string[][] = [];
      const placement: EvidencePlacement = {
        facts: inner.facts,
        get cost() {
          return inner.cost;
        },
        place(values, opts) {
          asked.push([...values]);
          return inner.place(values, opts);
        },
        membership: (full) => inner.membership(full),
        basisPositions: (fulls) => inner.basisPositions(fulls),
      };
      return { placement, asked };
    }

    it("returns every hit of a Checkout-behind Page flagged, the gone one included", async () => {
      const { placement } = recording((value) => (value === "abc1234" ? newer(value) : onLine(value)));
      const hits = await capabilitySearchHits(cwd, join(cwd, WIKI_DIR), "cart", {
        resolver,
        placement,
        limit: 4,
      });

      // Compared, emptyCart would be Broken and suppressed. Behind, nothing
      // was compared: none is proof the code is gone, and none is verifiable.
      expect(hits.map((hit) => hit.symbol).sort()).toEqual([
        "computeCartValue",
        "emptyCart",
        "formatCartLabel",
        "unknownCart",
      ]);
      for (const hit of hits) {
        expect(hit).toMatchObject({
          checkoutBehind: true,
          driftState: "unknown",
          verifiable: false,
          stale: false,
        });
      }
    });

    it("holds back only the hit whose own citation was located at a newer commit", async () => {
      await writeFile(
        join(cwd, WIKI_DIR, "cart-module.mdx"),
        (await readFile(join(cwd, WIKI_DIR, "cart-module.mdx"), "utf8")).replace(
          "capabilities:",
          [
            "references:",
            "  - kind: symbol",
            "    path: src/cart.ts",
            "    symbol: formatCartLabel",
            "    located_at: bbbb222",
            "capabilities:",
          ].join("\n"),
        ),
        "utf8",
      );
      const { placement } = recording((value) => (value === "bbbb222" ? newer(value) : onLine(value)));
      const hits = await capabilitySearchHits(cwd, join(cwd, WIKI_DIR), "cart", {
        resolver,
        placement,
        limit: 4,
      });
      const bySymbol = Object.fromEntries(hits.map((hit) => [hit.symbol, hit]));

      expect(bySymbol.formatCartLabel).toMatchObject({ checkoutBehind: true, driftState: "unknown" });
      expect(bySymbol.computeCartValue).toMatchObject({ checkoutBehind: false, driftState: "fresh" });
      // The compared Broken hit is still suppressed.
      expect(bySymbol.emptyCart).toBeUndefined();
    });

    it("reads each owning Page once, however many of its capabilities match", async () => {
      // Persist the Routing map first, so the search's own map read reads no Page.
      await loadOrBuildRoutingMap(join(cwd, WIKI_DIR));
      vi.mocked(readPage).mockClear();

      const hits = await capabilitySearchHits(cwd, join(cwd, WIKI_DIR), "cart", {
        resolver,
        placement: fixedPlacement(),
        limit: 4,
      });

      expect(hits).toHaveLength(3);
      expect(vi.mocked(readPage).mock.calls.map(([slug]) => slug)).toEqual(["cart-module"]);
    });

    it("places every owning Page's evidence in one call, each value once", async () => {
      await writeFile(
        join(cwd, WIKI_DIR, "cart-labels.mdx"),
        [
          "---",
          "id: CARTLABELS",
          "title: Cart labels",
          "type: flow",
          "generated_at_sha: abc1234",
          "verified_at_sha: cccc333",
          "capabilities:",
          "  - path: src/cart.ts",
          "    symbol: cartLabelWidth",
          "    purpose: measure a cart label before display",
          "    status: exported",
          "---",
          "",
          "# Cart labels",
          "",
        ].join("\n"),
        "utf8",
      );
      const { placement, asked } = recording(onLine);
      const hits = await capabilitySearchHits(cwd, join(cwd, WIKI_DIR), "cart", {
        // Every symbol resolves, so no hit is suppressed and both Pages show.
        resolver: async () => ({ startLine: 1, endLine: 1, text: "body", signature: "sig" }),
        placement,
        limit: 8,
      });

      expect(hits.map((hit) => hit.page.slug)).toContain("cart-labels");
      expect(asked).toHaveLength(1);
      expect([...asked[0]].sort()).toEqual(["abc1234", "cccc333"]);
    });

    it("opens no placement when nothing matched", async () => {
      let opens = 0;
      const fake = createFakeGit({});
      const git: GitPort = {
        ...fake,
        async repoFacts(dir) {
          opens += 1;
          return fake.repoFacts(dir);
        },
      };
      const hits = await capabilitySearchHits(cwd, join(cwd, WIKI_DIR), "quantum teleport", {
        resolver,
        git,
      });

      expect(hits).toEqual([]);
      expect(opens).toBe(0);
    });
  });
});
