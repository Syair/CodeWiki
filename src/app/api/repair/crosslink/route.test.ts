/**
 * The cross-link repair HTTP adapter.
 *
 * The operation itself moved to `@/lib/wiki/refresh/crosslink-repair` (COD-166), and is
 * tested there against a real wiki. What is left here is the adapter's whole
 * job: reject a request that never should reach the operation, and map each of
 * its outcomes onto the right status code.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { PageRevisionConflict } from "@/lib/wiki/publication/publication-errors";

const target = vi.hoisted(() => ({ requireProjectTarget: vi.fn() }));
const op = vi.hoisted(() => ({ repairCrossLink: vi.fn() }));

vi.mock("@/app/api/preamble", () => ({
  requireProjectTarget: target.requireProjectTarget,
}));
vi.mock("@/lib/wiki/refresh/crosslink-repair", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/refresh/crosslink-repair")>()),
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
  target.requireProjectTarget.mockResolvedValue({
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

  it("answers a Page that moved under the write with a 409 and its message, not a 500", async () => {
    // The same refusal the Live endpoint's repair_crosslink reports in these
    // words, since nothing was written and the message says why.
    const moved = new PageRevisionConflict("login-flow");
    op.repairCrossLink.mockRejectedValue(moved);

    const res = await POST(post(valid));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: moved.message });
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
