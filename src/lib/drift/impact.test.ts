import { describe, expect, it } from "vitest";
import {
  DEFAULT_IMPACT_POLICY,
  impactEvidenceId,
  impactPlanSummary,
  planImpact,
  resolveImpactPolicy,
  staleOnlyThroughNoise,
  type ChangedFile,
  type ImpactPage,
  type Importer,
} from "./impact";

const revision = { before: "aaaaaaa", after: "bbbbbbb" };

function change(path: string, symbols: ChangedFile["symbols"], extra: Partial<ChangedFile> = {}): ChangedFile {
  return { path, status: "modified", symbols, ...extra };
}

function page(slug: string, refs: ImpactPage["refs"], direct: ImpactPage["direct"], extra: Partial<ImpactPage> = {}): ImpactPage {
  return { slug, id: `id-${slug}`, refs, direct, ...extra };
}

const pool = change("src/pool.ts", { changed: ["acquire"], added: [], removed: [] });
const pages: ImpactPage[] = [
  page("pool", [{ path: "src/pool.ts", symbol: "acquire" }], "stale"),
  page("pool-types", [{ path: "src/pool.ts", symbol: "PoolOptions" }], "fresh"),
  page("resolver", [{ path: "src/resolve.ts", symbol: "bounded" }], null),
  page("resolver-file", [{ path: "src/resolve.ts" }], null),
  page("unrelated", [{ path: "src/mermaid.ts", symbol: "render" }], null),
];
const importers = new Map<string, Importer[]>([
  [
    "src/pool.ts",
    [{ path: "src/resolve.ts", mentions: ["acquire"], symbolMentions: { bounded: ["acquire"] } }],
  ],
]);

function plan(policy: Parameters<typeof planImpact>[0]["policy"], input: Partial<Parameters<typeof planImpact>[0]> = {}) {
  return planImpact({ revision, changes: [pool], pages, importers, policy, ...input });
}

const slugs = (list: { slug: string }[]) => list.map((p) => p.slug);

/** The expansion as the study first ran it: dependency Pages refreshed, names followed directly. */
const REFRESH_DEPENDENCIES = { dependencies: "refresh", propagation: "direct" } as const;

describe("planImpact: the three policies", () => {
  it("file selects every Page citing a changed file", () => {
    const result = plan({ mode: "file" });
    expect(slugs(result.selected)).toEqual(["pool", "pool-types"]);
    expect(result.selected.every((p) => p.reason === "direct-file")).toBe(true);
  });

  it("symbol keeps a changed definition and excludes a Page whose cited symbols did not change", () => {
    const result = plan({ mode: "symbol" });
    expect(result.selected).toEqual([
      expect.objectContaining({ slug: "pool", reason: "direct-stale", confidence: 1 }),
    ]);
    expect(result.excluded).toEqual([expect.objectContaining({ slug: "pool-types", reason: "direct-fresh" })]);
    expect(result.estimate).toMatchObject({ agentCalls: 1, agentCallsAvoided: 1 });
  });

  it("expanded adds a Page whose cited declaration uses a changed name, and explains the chain", () => {
    const result = plan({ mode: "expanded", ...REFRESH_DEPENDENCIES });
    const dependency = result.selected.find((p) => p.slug === "resolver");
    expect(dependency).toMatchObject({ reason: "dependency", confidence: 1 });
    expect(dependency?.evidence).toEqual([
      { changedPath: "src/pool.ts", symbols: ["acquire"], importer: "src/resolve.ts", depth: 1 },
    ]);
    // A whole-file Reference to the importer is less certain, but still over the bar.
    expect(result.selected.find((p) => p.slug === "resolver-file")).toMatchObject({ confidence: 0.75 });
    expect(slugs(result.selected)).not.toContain("unrelated");
  });

  it("excludes an importer that uses none of the changed names", () => {
    const quiet = new Map<string, Importer[]>([["src/pool.ts", [{ path: "src/resolve.ts", mentions: [] }]]]);
    const result = plan({ mode: "expanded" }, { importers: quiet });
    expect(result.excluded).toEqual(
      expect.arrayContaining([expect.objectContaining({ slug: "resolver", reason: "imports-only-unchanged", confidence: 0.1 })]),
    );
  });

  it("reaches a declaration through its file's call chain only under closure propagation", () => {
    const chained = new Map<string, Importer[]>([
      [
        "src/pool.ts",
        [
          {
            path: "src/resolve.ts",
            mentions: ["acquire"],
            symbolMentions: { bounded: [] },
            symbolReach: { bounded: ["acquire"] },
            affected: ["bounded", "inner"],
          },
        ],
      ],
      ["src/resolve.ts", [{ path: "src/app.ts", mentions: ["bounded"], symbolMentions: { main: ["bounded"] } }]],
    ]);
    const pagesWithApp = [...pages, page("app", [{ path: "src/app.ts", symbol: "main" }], null)];
    const direct = plan({ mode: "expanded", depth: 2, ...REFRESH_DEPENDENCIES }, { importers: chained, pages: pagesWithApp });
    expect(direct.excluded.find((p) => p.slug === "resolver")).toMatchObject({ confidence: 0.25 });
    // Direct propagation looks for `acquire` again at the second hop, which app.ts never names.
    expect(direct.excluded.find((p) => p.slug === "app")).toMatchObject({ reason: "imports-only-unchanged" });

    const closure = plan({ mode: "expanded", depth: 2, dependencies: "refresh", propagation: "closure" }, { importers: chained, pages: pagesWithApp });
    expect(closure.selected.find((p) => p.slug === "resolver")).toMatchObject({ reason: "dependency", confidence: 1 });
    expect(closure.selected.find((p) => p.slug === "app")).toMatchObject({ reason: "dependency", confidence: 0.5 });
  });

  it("lists dependency Pages for review instead of refreshing them, and costs no call for them", () => {
    const result = plan({ mode: "expanded", dependencies: "review" });
    expect(slugs(result.selected)).toEqual(["pool"]);
    expect(slugs(result.review)).toEqual(["resolver", "resolver-file"]);
    expect(result.review[0]).toMatchObject({ reason: "dependency", confidence: 1 });
    expect(result.estimate.agentCalls).toBe(1);
    expect(result.uncertainty.join(" ")).toContain("2 Page(s) use the change only through an import");
    expect(impactPlanSummary(result).review.map((p) => p.slug)).toEqual(["resolver", "resolver-file"]);
  });

  it("refreshes a noise-stale Page a dependency reaches even under review: it carries changed evidence", () => {
    const systemGit = change("src/git.ts", { changed: ["gitlinksAmong"], added: [], removed: [] });
    const noisy = page("headsha", [{ path: "src/git.ts", symbol: "systemGit" }, { path: "src/caller.ts", symbol: "run" }], "stale", {
      staleRefs: [{ path: "src/git.ts", symbol: "systemGit" }],
      mentions: [],
    });
    const result = planImpact({
      revision,
      changes: [systemGit],
      pages: [noisy],
      importers: new Map([["src/git.ts", [{ path: "src/caller.ts", mentions: ["gitlinksAmong"], symbolMentions: { run: ["gitlinksAmong"] } }]]]),
      policy: { mode: "expanded", revalidateNoise: true, dependencies: "review" },
    });
    expect(result.selected).toEqual([expect.objectContaining({ slug: "headsha", reason: "dependency" })]);
    expect(result.review).toEqual([]);
  });

  it("keeps every dependent listed for review past the expansion ceiling, and says so", () => {
    const result = plan({ mode: "expanded", dependencies: "review", maxExpandedPages: 1 });
    expect(result.fallback).toBeNull();
    expect(slugs(result.selected)).toEqual(["pool"]);
    expect(slugs(result.review)).toEqual(["resolver", "resolver-file"]);
    expect(result.uncertainty.join(" ")).toContain("2 dependent Pages exceed the 1-Page expansion ceiling");
  });

  it("falls back to broad past the ceiling only when dependents would be refreshed, and clears what it planned", () => {
    const result = plan({ mode: "expanded", dependencies: "refresh", maxExpandedPages: 1, revalidateNoise: true });
    expect(result.fallback).toBe("over-expansion-ceiling");
    expect(slugs(result.selected)).toEqual(["pool", "pool-types"]);
    expect(result.selected.every((p) => p.reason === "fallback-broad")).toBe(true);
    expect(result.review).toEqual([]);
    expect(result.revalidate).toEqual([]);
  });

  it("follows an importer that changed too, so a Page citing its unchanged declaration is reached", () => {
    const both = [pool, change("src/resolve.ts", { changed: ["unrelated"], added: [], removed: [] })];
    const resolver = page("resolver", [{ path: "src/resolve.ts", symbol: "bounded" }], "fresh");
    const result = plan(undefined, { changes: both, pages: [pages[0], resolver] });
    expect(slugs(result.review)).toEqual(["resolver"]);
    expect(result.excluded.find((p) => p.slug === "resolver")).toBeUndefined();
    // Comment-only: the importer's path changed and none of its symbols did.
    const quiet = [pool, change("src/resolve.ts", { changed: [], added: [], removed: [] })];
    expect(slugs(plan(undefined, { changes: quiet, pages: [pages[0], resolver] }).review)).toEqual(["resolver"]);
  });

  it("counts an Agent call only for a selected Page a Refresh would act on", () => {
    // `pool` has a stale citation; `pool-types` is drift-fresh, and the
    // resolver Pages are dependents whose own citations did not change.
    const known = pages.map((p) => ({ ...p, refreshable: p.slug === "pool" }));
    const file = plan({ mode: "file" }, { pages: known });
    expect(file.estimate).toEqual({ agentCalls: 1, inputTokens: 47_000, agentCallsAvoided: 0, inputTokensAvoided: 0, turnedAway: 1 });
    expect(file.uncertainty.join(" ")).toContain("1 selected Page(s) carry no stale citation");

    const expanded = plan({ mode: "expanded", ...REFRESH_DEPENDENCIES }, { pages: known });
    expect(slugs(expanded.selected)).toEqual(["pool", "resolver", "resolver-file"]);
    expect(expanded.estimate).toMatchObject({ agentCalls: 1, turnedAway: 2, agentCallsAvoided: 0 });

    // An Area Page rolls its stale citation up to fresh: `symbol` excludes
    // it, yet a Refresh would act on it, so leaving it out does save a call.
    const area = [known[0], { ...known[1], refreshable: true }];
    expect(plan({ mode: "file" }, { pages: area }).estimate).toMatchObject({ agentCalls: 2, turnedAway: 0 });
    expect(plan({ mode: "symbol" }, { pages: area }).estimate).toMatchObject({ agentCalls: 1, agentCallsAvoided: 1 });
  });

  it("follows no dependency when no edge kind is enabled, and refuses a kind it cannot follow", () => {
    const result = plan({ mode: "expanded", ...REFRESH_DEPENDENCIES, edgeKinds: [] });
    expect(slugs(result.selected)).toEqual(["pool"]);
    expect(result.review).toEqual([]);
    expect(result.fallback).toBeNull();
    expect(result.policy.edgeKinds).toEqual([]);
    expect(result.uncertainty.join(" ")).toContain("No dependency edge kind is enabled");
    // Nothing was to be followed, so a missing graph broadens nothing.
    expect(plan({ mode: "expanded", edgeKinds: [] }, { importers: null }).fallback).toBeNull();
    expect(() => resolveImpactPolicy({ edgeKinds: ["call" as never] })).toThrow("Unknown impact edge kind(s): call");
  });

  it("says when a changed file's dependents could not be searched, naming only files whose change reaches out", () => {
    const go = change("pkg/foo.go", { changed: ["Foo"], added: [], removed: [] });
    const addedOnly = change("pkg/bar.go", { changed: [], added: ["Bar"], removed: [] });
    const input = {
      revision,
      changes: [go, addedOnly],
      pages: [page("foo", [{ path: "pkg/foo.go", symbol: "Foo" }], "stale"), page("user", [{ path: "pkg/user.go" }], null)],
      importers: new Map<string, Importer[]>(),
      outsideGraph: ["pkg/bar.go", "pkg/foo.go"],
    };
    const result = planImpact(input);
    expect(slugs(result.selected)).toEqual(["foo"]);
    expect(result.review).toEqual([]);
    expect(result.fallback).toBeNull();
    expect(result.uncertainty).toEqual([
      expect.stringContaining("The import graph holds no edges into pkg/foo.go (a language whose imports it does not resolve"),
    ]);
    // `symbol` never searches dependents, so there is no gap to report.
    expect(planImpact({ ...input, policy: { mode: "symbol" } }).uncertainty).toEqual([]);
  });

  it("excludes a cited declaration that does not use the changed names as below confidence", () => {
    const untouched = new Map<string, Importer[]>([
      ["src/pool.ts", [{ path: "src/resolve.ts", mentions: ["acquire"], symbolMentions: { bounded: [] } }]],
    ]);
    const result = plan({ mode: "expanded" }, { importers: untouched });
    expect(result.excluded.find((p) => p.slug === "resolver")).toMatchObject({ reason: "below-confidence", confidence: 0.25 });
  });
});

describe("planImpact: change kinds", () => {
  it("treats a removed symbol as reaching its importers, and keeps a broken Page", () => {
    const removed = change("src/pool.ts", { changed: [], added: [], removed: ["acquire"] });
    const result = plan({ mode: "expanded", ...REFRESH_DEPENDENCIES }, {
      changes: [removed],
      pages: [page("pool", [{ path: "src/pool.ts", symbol: "acquire" }], "broken"), ...pages.slice(2)],
    });
    expect(result.selected.find((p) => p.slug === "pool")).toMatchObject({ reason: "direct-broken" });
    expect(slugs(result.selected)).toContain("resolver");
  });

  it("follows a renamed symbol's old name to its importers, and keeps the Page citing it", () => {
    const renamed = change("src/pool.ts", { changed: [], added: ["take"], removed: ["acquire"] });
    const result = plan({ mode: "expanded" }, {
      changes: [renamed],
      pages: [page("pool", [{ path: "src/pool.ts", symbol: "acquire" }], "broken"), ...pages.slice(1)],
    });
    expect(result.selected).toEqual([expect.objectContaining({ slug: "pool", reason: "direct-broken" })]);
    // An importer still naming `acquire` is reached; the new name reaches nothing yet.
    expect(result.review.find((p) => p.slug === "resolver")?.evidence).toEqual([
      { changedPath: "src/pool.ts", symbols: ["acquire"], importer: "src/resolve.ts", depth: 1 },
    ]);
  });

  it("matches a Page citing a renamed file by its old path", () => {
    const renamed = change("src/pool-v2.ts", { changed: ["acquire"], added: [], removed: [] }, { status: "renamed", oldPath: "src/pool.ts" });
    const result = plan({ mode: "file" }, { changes: [renamed] });
    expect(slugs(result.selected)).toEqual(["pool", "pool-types"]);
    expect(result.selected[0].evidence[0].changedPath).toBe("src/pool-v2.ts");
  });

  it("judges a renamed file by its old path per symbol, and follows its importers from the new one", () => {
    const renamed = change("src/pool-v2.ts", { changed: ["acquire"], added: [], removed: [] }, { status: "renamed", oldPath: "src/pool.ts" });
    // A container whose change belongs to a member it does not cite: noise, found through the old path.
    const container = page("pool-class", [{ path: "src/pool.ts", symbol: "Pool" }], "stale", {
      staleRefs: [{ path: "src/pool.ts", symbol: "Pool" }],
      mentions: [],
    });
    const moved = new Map([["src/pool-v2.ts", importers.get("src/pool.ts")!]]);
    for (const mode of ["symbol", "expanded"] as const) {
      const result = plan({ mode }, { changes: [renamed], pages: [...pages, container], importers: moved });
      expect(result.selected.find((p) => p.slug === "pool")).toMatchObject({
        reason: "direct-stale",
        evidence: [{ changedPath: "src/pool-v2.ts", symbols: ["acquire"], depth: 0 }],
      });
      expect(result.selected.find((p) => p.slug === "pool-class")).toMatchObject({ reason: "direct-stale", noise: true });
      expect(result.excluded.find((p) => p.slug === "pool-types")).toMatchObject({ reason: "direct-fresh" });
      expect(slugs(result.review)).toEqual(mode === "expanded" ? ["resolver", "resolver-file"] : []);
    }
  });

  it("selects nothing for a tests-only change no Page cites", () => {
    const tests = change("src/pool.test.ts", { changed: [], added: [], removed: [] });
    for (const mode of ["file", "symbol", "expanded"] as const) {
      expect(plan({ mode }, { changes: [tests] }).selected).toEqual([]);
    }
  });

  it("refreshes a Page citing a configuration file with no grammar, and says why", () => {
    const config = change("next.config.json", null);
    const result = plan({ mode: "expanded" }, {
      changes: [config],
      pages: [page("build", [{ path: "next.config.json" }], "fresh")],
    });
    expect(result.selected).toEqual([expect.objectContaining({ slug: "build", reason: "fallback-unsupported" })]);
    expect(result.changed.unsupported).toEqual(["next.config.json"]);
    expect(result.uncertainty.join(" ")).toContain("No grammar for next.config.json");
  });

  it("follows an import cycle's back edge within the depth cap, and stops at the cap", () => {
    // pool.ts and a.ts import each other. The second hop reads a.ts's
    // importers, so the change comes back to its own file: `PoolOptions`
    // did not change, but it uses `wrap`, which uses the changed `acquire`.
    const cycle = new Map<string, Importer[]>([
      [
        "src/pool.ts",
        [{ path: "src/a.ts", mentions: ["acquire"], symbolMentions: { wrap: ["acquire"] }, symbolReach: { wrap: ["acquire"] }, affected: ["wrap"] }],
      ],
      [
        "src/a.ts",
        [
          {
            path: "src/pool.ts",
            mentions: ["acquire", "wrap"],
            symbolMentions: { PoolOptions: ["wrap"] },
            symbolReach: { PoolOptions: ["wrap"] },
            affected: ["PoolOptions", "acquire"],
          },
        ],
      ],
    ]);
    const input = { importers: cycle, pages: [pages[0], pages[1], page("a", [{ path: "src/a.ts", symbol: "wrap" }], null)] };
    const result = plan({ mode: "expanded", depth: 2 }, input);
    expect(slugs(result.selected)).toEqual(["pool"]);
    expect(result.review).toEqual([
      expect.objectContaining({
        slug: "a",
        confidence: 1,
        evidence: [{ changedPath: "src/pool.ts", symbols: ["acquire"], importer: "src/a.ts", depth: 1 }],
      }),
      expect.objectContaining({
        slug: "pool-types",
        confidence: 0.5,
        evidence: [{ changedPath: "src/pool.ts", symbols: ["acquire", "wrap"], importer: "src/pool.ts", depth: 2 }],
      }),
    ]);
    expect(result.excluded).toEqual([]);

    // At one hop the back edge is past the cap: the Page stays direct-fresh.
    const oneHop = plan({ mode: "expanded", depth: 1 }, input);
    expect(slugs(oneHop.review)).toEqual(["a"]);
    expect(oneHop.excluded).toEqual([expect.objectContaining({ slug: "pool-types", reason: "direct-fresh" })]);
  });
});

describe("planImpact: conservative fallback", () => {
  // Stale only through noise, so `revalidateNoise` would revalidate it had the plan not broadened.
  const noisyPool = page("pool-class", [{ path: "src/pool.ts", symbol: "Pool" }], "stale", {
    staleRefs: [{ path: "src/pool.ts", symbol: "Pool" }],
    mentions: [],
  });

  it("falls back to file when the import graph is unavailable, and keeps nothing else it planned", () => {
    const result = plan({ mode: "expanded", revalidateNoise: true }, { importers: null, pages: [...pages, noisyPool] });
    expect(result.fallback).toBe("graph-unavailable");
    expect(slugs(result.selected)).toEqual(["pool", "pool-class", "pool-types"]);
    expect(result.selected.every((p) => p.reason === "fallback-broad")).toBe(true);
    expect(result.revalidate).toEqual([]);
    expect(result.review).toEqual([]);
    expect(result.excluded).toEqual([]);
  });

  it("falls back to file past the changed-file ceiling, judging no symbol whether or not they were read", () => {
    const other = change("src/other.ts", { changed: ["x"], added: [], removed: [] });
    const policy = { mode: "expanded", maxChangedFiles: 1, revalidateNoise: true } as const;
    const known = [...pages, noisyPool].map((p) => ({ ...p, refreshable: p.slug === "pool" }));
    const result = plan(policy, { changes: [pool, other], pages: known });
    expect(result.fallback).toBe("too-many-changes");
    expect(slugs(result.selected)).toEqual(["pool", "pool-class", "pool-types"]);
    expect(result.selected.every((p) => p.reason === "fallback-broad")).toBe(true);
    expect(result.revalidate).toEqual([]);
    expect(result.review).toEqual([]);
    expect(result.changed).toEqual({ files: 2, withSymbols: 0, unsupported: [] });
    expect(result.estimate).toMatchObject({ agentCalls: 3, turnedAway: 0 });
    // What `planBetween` hands it past the ceiling: no symbols, no verdicts, no graph.
    const unread = plan(policy, {
      changes: [pool, other].map((c) => ({ ...c, symbols: null })),
      pages: known.map((p) => ({ slug: p.slug, id: p.id, refs: p.refs, direct: null })),
      importers: null,
    });
    expect(unread.planId).toBe(result.planId);
  });

  it("falls back to file when the expansion exceeds its ceiling", () => {
    const result = plan({ mode: "expanded", ...REFRESH_DEPENDENCIES, maxExpandedPages: 1 });
    expect(result.fallback).toBe("over-expansion-ceiling");
    expect(result.uncertainty[0]).toContain("exceed the 1-Page expansion ceiling");
  });

  it("treats an unknown direct verdict as affected", () => {
    const result = plan({ mode: "symbol" }, { pages: [page("pool", [{ path: "src/pool.ts", symbol: "acquire" }], "unknown")] });
    expect(result.selected).toEqual([expect.objectContaining({ slug: "pool", reason: "direct-unknown" })]);
  });
});

describe("noise", () => {
  const systemGit = change("src/git.ts", { changed: ["gitlinksAmong"], added: [], removed: [] });
  const noisy = page("headsha", [{ path: "src/git.ts", symbol: "systemGit" }], "stale", {
    staleRefs: [{ path: "src/git.ts", symbol: "systemGit" }],
    mentions: [],
  });

  it("recognizes a Page stale only through a container whose change belongs to an uncited member", () => {
    expect(staleOnlyThroughNoise(noisy, [systemGit])).toBe(true);
    expect(staleOnlyThroughNoise({ ...noisy, mentions: ["gitlinksAmong"] }, [systemGit])).toBe(false);
    expect(staleOnlyThroughNoise({ ...noisy, staleRefs: [{ path: "src/git.ts" }] }, [systemGit])).toBe(false);
    expect(staleOnlyThroughNoise({ ...noisy, direct: "broken" }, [systemGit])).toBe(false);
    expect(staleOnlyThroughNoise({ ...noisy, staleRefs: [{ path: "src/git.ts", symbol: "systemGit.gitlinksAmong" }] }, [systemGit])).toBe(false);
  });

  it("refreshes noise by default and reports what revalidating would save", () => {
    const result = plan({ mode: "symbol" }, { changes: [systemGit], pages: [noisy] });
    expect(result.selected).toEqual([expect.objectContaining({ slug: "headsha", noise: true })]);
    expect(result.revalidate).toEqual([]);
    expect(result.uncertainty.join(" ")).toContain("revalidating them instead would avoid 1 Agent call");
  });

  it("revalidates noise under revalidateNoise, unless a dependency reaches the Page", () => {
    const quiet = planImpact({ revision, changes: [systemGit], pages: [noisy], importers: new Map(), policy: { revalidateNoise: true } });
    expect(quiet.selected).toEqual([]);
    expect(slugs(quiet.revalidate)).toEqual(["headsha"]);
    expect(quiet.estimate.agentCalls).toBe(0);

    const reached = planImpact({
      revision,
      changes: [systemGit],
      pages: [{ ...noisy, refs: [...noisy.refs, { path: "src/caller.ts", symbol: "run" }] }],
      importers: new Map([["src/git.ts", [{ path: "src/caller.ts", mentions: ["gitlinksAmong"], symbolMentions: { run: ["gitlinksAmong"] } }]]]),
      policy: { revalidateNoise: true },
    });
    expect(reached.revalidate).toEqual([]);
    expect(reached.selected).toEqual([expect.objectContaining({ slug: "headsha", reason: "dependency" })]);
  });
});

describe("identity and configuration", () => {
  it("is deterministic whatever the order of changes, Pages, importer lists and the names they mention", () => {
    const twoNames = change("src/pool.ts", { changed: ["acquire", "release"], added: [], removed: [] });
    const other = change("src/other.ts", { changed: ["helper"], added: [], removed: [] });
    const reach = new Map<string, Importer[]>([
      [
        "src/pool.ts",
        [
          { path: "src/resolve.ts", mentions: ["acquire"], symbolMentions: { bounded: ["acquire"] } },
          { path: "src/x.ts", mentions: ["acquire", "release"] },
        ],
      ],
      ["src/other.ts", [{ path: "src/x.ts", mentions: ["helper"] }]],
    ]);
    // Reached through three chains of equal confidence, so their order is the plan's to fix.
    const both = [...pages, page("both", [{ path: "src/resolve.ts" }, { path: "src/x.ts" }], null)];
    const policy = { mode: "expanded", ...REFRESH_DEPENDENCIES } as const;
    const one = planImpact({ revision, changes: [twoNames, other], pages: both, importers: reach, policy });
    const reversed = new Map(
      [...reach].reverse().map(([path, list]) => [
        path,
        [...list].reverse().map((importer) => ({ ...importer, mentions: [...importer.mentions].reverse() })),
      ]),
    );
    const two = planImpact({ revision, changes: [other, twoNames], pages: [...both].reverse(), importers: reversed, policy });
    expect(two.planId).toBe(one.planId);
    expect(JSON.stringify(two)).toBe(JSON.stringify(one));
    expect(one.selected.find((p) => p.slug === "both")?.evidence).toEqual([
      { changedPath: "src/other.ts", symbols: ["helper"], importer: "src/x.ts", depth: 1 },
      { changedPath: "src/pool.ts", symbols: ["acquire"], importer: "src/resolve.ts", depth: 1 },
      { changedPath: "src/pool.ts", symbols: ["acquire", "release"], importer: "src/x.ts", depth: 1 },
    ]);
  });

  it("records the policy, versioned, with bounded values", () => {
    expect(resolveImpactPolicy({ depth: 9, minConfidence: 3 })).toMatchObject({ depth: 2, minConfidence: 1 });
    expect(plan(undefined).policy).toEqual(DEFAULT_IMPACT_POLICY);
    // The replay study's choice (ADR-0068): closure at one hop, dependents to review.
    expect(DEFAULT_IMPACT_POLICY).toMatchObject({ mode: "expanded", depth: 1, propagation: "closure", dependencies: "review", revalidateNoise: false });
    expect(slugs(plan(undefined).review)).toEqual(["resolver", "resolver-file"]);
    expect(plan(undefined).version).toBe(1);
  });

  it("summarizes for a trace without evidence chains", () => {
    const full = plan({ mode: "expanded", ...REFRESH_DEPENDENCIES });
    const summary = impactPlanSummary(full);
    expect(summary.selected[0]).toEqual({
      slug: "pool",
      reason: "direct-stale",
      confidence: 1,
      evidenceId: impactEvidenceId(full.selected[0].evidence),
    });
    expect(summary.selected[0].evidenceId).toMatch(/^[0-9a-f]{16}$/);
    // Two Pages reached by different chains carry different identities.
    expect(new Set(summary.selected.map((p) => p.evidenceId)).size).toBeGreaterThan(1);
    expect(JSON.stringify(summary)).not.toContain("src/resolve.ts");
  });
});
