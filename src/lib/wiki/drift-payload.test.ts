import { describe, expect, it } from "vitest";
import { driftDashboardPages } from "./drift-payload";
import type { PageDriftDetail } from "@/lib/drift";

const page = (refs: PageDriftDetail["refs"]): PageDriftDetail => ({
  id: "pg_1",
  slug: "auth",
  title: "Auth",
  type: "module",
  generated_at_sha: "abc",
  state: "stale",
  refs,
});

describe("driftDashboardPages", () => {
  it("drops fresh refs, which the dashboard filters out anyway", () => {
    const [projected] = driftDashboardPages([
      page([
        { ref: { kind: "file", path: "a.ts" }, status: "fresh", reason: "unchanged" },
        { ref: { kind: "file", path: "b.ts" }, status: "stale", reason: "changed" },
      ]),
    ]);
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
    ]);
    // Serialized form is what actually crosses the RSC boundary.
    expect(JSON.stringify(projected)).not.toMatch(/hash/);
  });

  it("keeps everything refLabel renders", () => {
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
    ]);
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
    const [projected] = driftDashboardPages([source]);
    expect(projected.state).toBe("stale");
    expect(projected.slug).toBe("auth");
    expect(projected.id).toBe("pg_1");
    // The shared sweep row must not be edited in place.
    expect(source.refs).toHaveLength(1);
  });
});
