/**
 * The Refresh Areas apply route as a thin adapter (COD-173).
 *
 * Sequencing, the live-source recheck and the Coverage it produces belong to
 * `commitAreaRefresh` and are covered at that level. What is left here is the
 * adapter's whole job: parse the body, invoke the operation once, map each
 * refusal onto a status code, and advance the consolidation marker.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const root = "/tmp/consolidate-refresh-apply";
const registry = vi.hoisted(() => ({
  getCurrentProject: vi.fn(),
  markConsolidated: vi.fn(),
}));
const op = vi.hoisted(() => ({ commitAreaRefresh: vi.fn() }));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  getCurrentProject: registry.getCurrentProject,
}));
vi.mock("@/lib/wiki/consolidation/consolidation-marker", () => ({
  readConsolidationMarker: vi.fn(),
  markConsolidated: registry.markConsolidated,
}));
vi.mock("@/lib/wiki/consolidation/refresh-areas-apply", () => ({
  commitAreaRefresh: op.commitAreaRefresh,
}));

const { POST } = await import("./route");

const body = {
  op: "refresh-areas-apply",
  strategy: "assign",
  token: "proposal-token",
  names: [{ key: "auth", title: "Auth", purpose: "Authentication", files: ["src/a.ts"] }],
};

const post = (payload: unknown = body) =>
  POST(
    new Request("http://localhost/api/consolidate", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  );

describe("POST /api/consolidate {op:refresh-areas-apply}", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const project = {
      path: root,
      name: "Refresh test",
      addedAt: "2026-01-01T00:00:00.000Z",
    };
    registry.getCurrentProject.mockResolvedValue(project);
    registry.markConsolidated.mockResolvedValue({
      pageCount: 4,
      at: "2026-01-01T00:00:00.000Z",
    });
    op.commitAreaRefresh.mockResolvedValue({
      ok: true,
      applied: { assigned: 1, created: [], refreshed: ["AREA"], dissolved: [] },
      pageCount: 4,
      beforeUnmapped: 1,
      afterUnmapped: 0,
      coverage: { files: 1, documented: 0, mapped: 1, unmapped: 0 },
      areas: [{ id: "AREA", title: "Auth", documented: 0, mapped: 1, total: 1 }],
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it("invokes the operation once and serializes what it returned", async () => {
    const response = await post();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      result: { assigned: 1, beforeUnmapped: 1, afterUnmapped: 0, coverage: { mapped: 1 } },
      baseline: 4,
    });
    expect(op.commitAreaRefresh).toHaveBeenCalledTimes(1);
    expect(op.commitAreaRefresh).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: root, strategy: "assign", token: "proposal-token" }),
    );
    // The marker advances to the count the operation observed, not a re-read.
    expect(registry.markConsolidated).toHaveBeenCalledWith(root, 4);
  });

  it("does not leak the post-write Routing map to the browser", async () => {
    const payload = (await (await post()).json()) as { result: Record<string, unknown> };

    expect(payload.result).not.toHaveProperty("map");
    expect(payload.result).not.toHaveProperty("ok");
  });

  it("maps a rejected title to 400 and never advances the marker", async () => {
    op.commitAreaRefresh.mockResolvedValue({
      ok: false,
      reason: "invalid-names",
      issues: ['Area 0 title "How auth works": drop it'],
    });

    const response = await post();

    expect(response.status).toBe(400);
    expect(registry.markConsolidated).not.toHaveBeenCalled();
  });

  it("maps a proposal the repository moved past to 409", async () => {
    op.commitAreaRefresh.mockResolvedValue({
      ok: false,
      reason: "stale-proposal",
      message: "The source or wiki changed after this proposal was built.",
    });

    const response = await post();

    expect(response.status).toBe(409);
    expect(registry.markConsolidated).not.toHaveBeenCalled();
  });

  it("maps a Page Publication refused to 409 with its remedy, and never advances the marker", async () => {
    // A Checkout refusal of one Area (ADR-0059) wrote nothing of the pass;
    // its message is what the reviewer acts on, not an internal error.
    const message =
      "keep: This Page holds evidence newer than this checkout. Pull, then apply again.";
    op.commitAreaRefresh.mockResolvedValue({ ok: false, reason: "refused", message });

    const response = await post();

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: message });
    expect(registry.markConsolidated).not.toHaveBeenCalled();
  });

  it("rejects a malformed body before reaching the operation", async () => {
    const response = await post({ ...body, strategy: "sideways" });

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(op.commitAreaRefresh).not.toHaveBeenCalled();
  });
});
