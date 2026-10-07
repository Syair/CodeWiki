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

  it("matches a Page citing a renamed file by its old path", () => {
    const renamed = change("src/pool-v2.ts", { changed: ["acquire"], added: [], removed: [] }, { status: "renamed", oldPath: "src/pool.ts" });
    const result = plan({ mode: "file" }, { changes: [renamed] });
    expect(slugs(result.selected)).toEqual(["pool", "pool-types"]);
    expect(result.selected[0].evidence[0].changedPath).toBe("src/pool-v2.ts");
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

  it("terminates on an import cycle and visits each file once", () => {
    const cycle = new Map<string, Importer[]>([
      ["src/pool.ts", [{ path: "src/a.ts", mentions: ["acquire"] }]],
      ["src/a.ts", [{ path: "src/b.ts", mentions: ["acquire"] }]],
      ["src/b.ts", [{ path: "src/a.ts", mentions: ["acquire"] }, { path: "src/pool.ts", mentions: ["acquire"] }]],
    ]);
    const result = plan({ mode: "expanded", depth: 2, ...REFRESH_DEPENDENCIES }, {
      importers: cycle,
      pages: [page("a", [{ path: "src/a.ts" }], null), page("b", [{ path: "src/b.ts" }], null)],
    });
    expect(result.selected.find((p) => p.slug === "a")).toMatchObject({ confidence: 0.75 });
    // Two hops away, the confidence halves: 0.375 is below the 0.5 bar.
    expect(result.excluded.find((p) => p.slug === "b")).toMatchObject({ reason: "below-confidence", confidence: 0.375 });
  });
});

describe("planImpact: conservative fallback", () => {
  it("falls back to file when the import graph is unavailable", () => {
    const result = plan({ mode: "expanded" }, { importers: null });
    expect(result.fallback).toBe("graph-unavailable");
    expect(slugs(result.selected)).toEqual(["pool", "pool-types"]);
    expect(result.selected.every((p) => p.reason === "fallback-broad")).toBe(true);
  });

  it("falls back to file past the changed-file ceiling", () => {
    const result = plan({ mode: "expanded", maxChangedFiles: 1 }, {
      changes: [pool, change("src/other.ts", { changed: ["x"], added: [], removed: [] })],
    });
    expect(result.fallback).toBe("too-many-changes");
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
  it("is deterministic whatever the input order", () => {
    const one = plan({ mode: "expanded" });
    const two = planImpact({ revision, changes: [pool], pages: [...pages].reverse(), importers, policy: { mode: "expanded" } });
    expect(two.planId).toBe(one.planId);
    expect(JSON.stringify(two)).toBe(JSON.stringify(one));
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
