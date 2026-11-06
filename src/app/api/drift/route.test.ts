import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireProjectTarget: vi.fn(), sweepDrift: vi.fn() }));

vi.mock("@/app/api/preamble", () => ({ requireProjectTarget: mocks.requireProjectTarget }));
vi.mock("@/lib/wiki/freshness/sweep", () => ({ sweepDrift: mocks.sweepDrift }));

const { GET } = await import("./route");

const get = (query: string) => GET(new Request(`http://localhost/api/drift${query}`));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireProjectTarget.mockResolvedValue({ cwd: "/repo", wikiDir: "/repo/.codewiki" });
});

describe("GET /api/drift?all=1", () => {
  it("answers every Page's state, keyed by slug", async () => {
    mocks.sweepDrift.mockResolvedValue({
      ok: true,
      pages: [{ slug: "alpha", state: "stale", refs: [], generated_at_sha: "abc1234" }],
    });
    const res = await get("?all=1");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pages: [{ slug: "alpha", state: "stale" }] });
  });

  it("refuses with the sweep's reason when it could not run, not an empty rollup", async () => {
    mocks.sweepDrift.mockResolvedValue({ ok: false, code: "no-git", message: "Cannot determine dirty files." });
    const res = await get("?all=1");

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Cannot determine dirty files." });
  });

  it("serves only the rollup", async () => {
    const res = await get("?slug=alpha");

    expect(res.status).toBe(400);
    expect(mocks.sweepDrift).not.toHaveBeenCalled();
  });
});
