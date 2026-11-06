import { describe, expect, it } from "vitest";
import { driftDashboardPages } from "./drift-payload";
import { DEFAULT_FRESHNESS_THRESHOLDS } from "@/lib/wiki/placement/policy";
import type { PageLag } from "./lag";
import type { PageDriftDetail } from "@/lib/drift/check";
import { UNPLACED } from "@/lib/wiki/placement/placement-summary";

const lag: PageLag = { kind: "known", commits: 3, spanMs: 86_400_000, anchoredAt: 1 };
const freshness = {
  lag: new Map([["auth", lag]]),
  thresholds: DEFAULT_FRESHNESS_THRESHOLDS,
};

const page = (refs: PageDriftDetail["refs"]): PageDriftDetail => ({
  id: "pg_1",
  slug: "auth",
  title: "Auth",
  type: "module",
  role: "content",
  generated_at_sha: "abc",
  verified_at_sha: null,
  state: "stale",
  refs,
  placement: { trunk: "main", newer: [], shallow: [], missing: [], incomplete: false, codeRootUnverifiable: false, wrongRepository: false },
});

describe("driftDashboardPages", () => {
  it("drops fresh refs, which the dashboard filters out anyway", () => {
    const [projected] = driftDashboardPages([
      page([
        { ref: { kind: "file", path: "a.ts" }, status: "fresh", reason: "unchanged" },
        { ref: { kind: "file", path: "b.ts" }, status: "stale", reason: "changed" },
      ]),
    ], freshness);
    expect(projected.refs).toHaveLength(1);
    expect(projected.refs[0].ref.path).toBe("b.ts");
  });

  it("strips captured hashes from every reference kind", () => {
    const [projected] = driftDashboardPages([
      page([
        {
          ref: {
            kind: "symbol",
            path: "a.ts",
            symbol: "login",
            body_hash: "b".repeat(64),
            signature_hash: "s".repeat(64),
          },
          status: "stale",
          reason: "body changed",
        },
        {
          ref: { kind: "lines", path: "b.ts", lines: [1, 3], body_hash: "c".repeat(64) },
          status: "broken",
          reason: "gone",
        },
        {
          ref: { kind: "file", path: "c.ts", body_hash: "d".repeat(64) },
          status: "stale",
          reason: "changed",
        },
      ]),
    ], freshness);
    // Serialized form is what actually crosses the RSC boundary.
    expect(JSON.stringify(projected)).not.toMatch(/hash/);
  });

  it("keeps everything referenceDisplayLabel renders", () => {
    const [projected] = driftDashboardPages([
      page([
        {
          ref: { kind: "symbol", path: "a.ts", symbol: "login", body_hash: "x" },
          status: "stale",
          reason: "body changed",
        },
        {
          ref: { kind: "lines", path: "b.ts", lines: [4, 9] },
          status: "stale",
          reason: "shifted",
        },
      ]),
    ], freshness);
    expect(projected.refs[0].ref).toEqual({
      kind: "symbol",
      path: "a.ts",
      symbol: "login",
    });
    expect(projected.refs[1].ref).toEqual({
      kind: "lines",
      path: "b.ts",
      lines: [4, 9],
    });
    expect(projected.refs.map((r) => r.reason)).toEqual([
      "body changed",
      "shifted",
    ]);
  });

  it("leaves the page roll-up and identity untouched", () => {
    const source = page([
      { ref: { kind: "file", path: "a.ts" }, status: "fresh", reason: "unchanged" },
    ]);
    const [projected] = driftDashboardPages([source], freshness);
    expect(projected.state).toBe("stale");
    expect(projected.slug).toBe("auth");
    expect(projected.id).toBe("pg_1");
    // The shared sweep row must not be edited in place.
    expect(source.refs).toHaveLength(1);
  });
});

describe("the freshness verdict each row carries", () => {
  it("computes the stale ratio over every Reference, before the fresh ones are dropped", () => {
    const [projected] = driftDashboardPages(
      [
        page([
          { ref: { kind: "file", path: "a.ts" }, status: "fresh", reason: "unchanged" },
          { ref: { kind: "file", path: "b.ts" }, status: "fresh", reason: "unchanged" },
          { ref: { kind: "file", path: "c.ts" }, status: "fresh", reason: "unchanged" },
          { ref: { kind: "file", path: "d.ts" }, status: "stale", reason: "changed" },
        ]),
      ],
      freshness,
    );

    // A row that narrowed first could only ever report 100%.
    expect(projected.verdict.staleRatio).toBeCloseTo(0.25);
    expect(projected.refs).toHaveLength(1);
    expect(projected.verdict.recommended).toBe("refresh");
  });

  it("keeps the whole citation count, so a fully-fresh Page never reads as citing nothing", () => {
    const [fullyFresh, citesNothing] = driftDashboardPages(
      [
        page([
          { ref: { kind: "file", path: "a.ts" }, status: "fresh", reason: "unchanged" },
          { ref: { kind: "file", path: "b.ts" }, status: "fresh", reason: "unchanged" },
        ]),
        { ...page([]), slug: "category" },
      ],
      freshness,
    );

    expect(fullyFresh.refs).toHaveLength(0);
    expect(fullyFresh.citations).toBe(2);
    expect(citesNothing.citations).toBe(0);
  });

  it("reports an unknown citation count, not 0, for a Page the sweep could not read", () => {
    // The shape check.ts degrades a malformed or throwing Page to: no refs,
    // no stamps, Unknown. Its empty refs are missing evidence, not a Page
    // that cites nothing.
    const [unreadable] = driftDashboardPages(
      [
        {
          id: null,
          slug: "malformed",
          title: "malformed",
          type: null,
          role: null,
          generated_at_sha: null,
          verified_at_sha: null,
          state: "unknown",
          refs: [],
          placement: UNPLACED,
          unreadable: true,
        },
      ],
      freshness,
    );

    expect(unreadable.citations).toBeNull();
    expect(unreadable.verdict.drift).toBe("unknown");
    expect(unreadable.verdict.lag.kind).toBe("unknown");
  });

  it("reads each row's own placement, so a Checkout remedy reaches the dashboard", () => {
    const notCompared = { cause: "checkout-behind" as const, value: "evidence" as const, commit: "abc" };
    const [projected] = driftDashboardPages(
      [
        {
          ...page([
            { ref: { kind: "file", path: "a.ts" }, status: "unknown", reason: "Not compared.", notCompared },
            { ref: { kind: "file", path: "b.ts" }, status: "stale", reason: "changed" },
          ]),
          placement: { trunk: "main", newer: ["abc"], shallow: [], missing: [], incomplete: false, codeRootUnverifiable: false, wrongRepository: false },
        },
      ],
      freshness,
    );

    expect(projected.verdict).toMatchObject({
      remedy: "pull",
      recommended: null,
      alternates: [],
      headline: "Newer than this checkout",
    });
    expect(projected.verdict.reason).toContain("Pull main in the code repository");
    // Narrowed for display, the held-back Reference still says why.
    expect(projected.refs.map((ref) => [ref.ref.path, ref.notCompared])).toEqual([
      ["a.ts", notCompared],
      ["b.ts", undefined],
    ]);
    expect(projected.refs[1]).not.toHaveProperty("notCompared");
  });

  it("reads a row with no placement as unplaced: today's verdict, no remedy", () => {
    const refs: PageDriftDetail["refs"] = [
      { ref: { kind: "file", path: "a.ts" }, status: "fresh", reason: "unchanged" },
      { ref: { kind: "file", path: "b.ts" }, status: "fresh", reason: "unchanged" },
      { ref: { kind: "file", path: "c.ts" }, status: "fresh", reason: "unchanged" },
      { ref: { kind: "file", path: "d.ts" }, status: "stale", reason: "changed" },
    ];
    // A row from before placement existed, as a stale cache entry could hand over.
    const legacy: Partial<PageDriftDetail> = page(refs);
    delete legacy.placement;
    const [unplaced] = driftDashboardPages([legacy as PageDriftDetail], freshness);
    const [explicit] = driftDashboardPages([{ ...page(refs), placement: UNPLACED }], freshness);

    expect(unplaced.verdict.remedy).toBeNull();
    expect(unplaced.verdict).toEqual(explicit.verdict);
    expect(unplaced.verdict.recommended).toBe("refresh");
  });

  it("reports Unknown Lag rather than zero for a Page the projection missed", () => {
    const [projected] = driftDashboardPages(
      [{ ...page([]), slug: "not-projected" }],
      freshness,
    );

    expect(projected.verdict.lag.kind).toBe("unknown");
  });
});
