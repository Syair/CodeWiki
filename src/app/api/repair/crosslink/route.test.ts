/**
 * The cross-link repair HTTP adapter.
 *
 * The operation itself moved to `@/lib/wiki/crosslink-repair` (COD-166), and is
 * tested there against a real wiki. What is left here is the adapter's whole
 * job: reject a request that never should reach the operation, and map each of
 * its outcomes onto the right status code.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const target = vi.hoisted(() => ({ resolveAppWikiTarget: vi.fn() }));
const op = vi.hoisted(() => ({ repairCrossLink: vi.fn() }));

vi.mock("@/lib/wiki/runtime/target", () => ({
  resolveAppWikiTarget: target.resolveAppWikiTarget,
}));
vi.mock("@/lib/wiki/freshness/crosslink-repair", () => ({
  repairCrossLink: op.repairCrossLink,
}));

const { POST } = await import("./route");

function post(body: unknown): Request {
  return new Request("http://localhost/api/repair/crosslink", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

const valid = { slug: "login-flow", from: "Old Target", to: "New Target" };

beforeEach(() => {
  vi.clearAllMocks();
  target.resolveAppWikiTarget.mockResolvedValue({
    cwd: "/repo",
    wikiDir: "/repo/.codewiki",
  });
  op.repairCrossLink.mockResolvedValue({ status: "repaired", count: 1 });
});

describe("POST /api/repair/crosslink", () => {
  it("passes the request through and reports the repair", async () => {
    const res = await POST(post(valid));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, count: 1 });
    expect(op.repairCrossLink).toHaveBeenCalledWith(
      valid,
      { cwd: "/repo", wikiDir: "/repo/.codewiki" },
      // A person in the app, whose accepted write may persist detected policy.
      { authority: "human" },
    );
  });

  it.each([
    ["not-found", { status: "not-found", slug: "missing" }, 404],
    ["no-such-target", { status: "no-such-target", title: "Nowhere" }, 400],
    ["no-such-link", { status: "no-such-link", from: "Gone" }, 409],
    ["invalid", { status: "invalid", errors: ["nope"] }, 400],
  ])("maps a %s outcome to %i", async (_name, outcome, expected) => {
    op.repairCrossLink.mockResolvedValue(outcome);
    expect((await POST(post(valid))).status).toBe(expected);
  });

  it("400s a body that fails the schema rather than throwing", async () => {
    for (const body of [
      {},
      { slug: "login-flow" },
      { slug: "", from: "x", to: null },
      { slug: "a", from: "", to: null },
    ]) {
      expect((await POST(post(body))).status).toBe(400);
    }
    expect(op.repairCrossLink).not.toHaveBeenCalled();
  });

  it("400s malformed JSON rather than throwing a raw parse error", async () => {
    const res = await POST(
      new Request("http://localhost/api/repair/crosslink", {
        method: "POST",
        body: "{not json",
      }),
    );
    expect(res.status).toBe(400);
    expect(op.repairCrossLink).not.toHaveBeenCalled();
  });

  it("500s a failed write without leaking the host filesystem", async () => {
    op.repairCrossLink.mockRejectedValue(
      new Error("EACCES: open 'C:\\Users\\someone\\repo\\.codewiki\\login-flow.mdx'"),
    );

    const res = await POST(post(valid));

    expect(res.status).toBe(500);
    // A write failure here is a path, a permission, a device — none of which the
    // client needs, and all of which describe the host filesystem.
    const body = (await res.json()) as { error: string; ref: string };
    expect(body.error).toBe(`Internal server error (ref ${body.ref})`);
    expect(JSON.stringify(body)).not.toContain("Users");
    expect(body.ref).toMatch(/^[0-9a-f]{8}$/);
  });
});
