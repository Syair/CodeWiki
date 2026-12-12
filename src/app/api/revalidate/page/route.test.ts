import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireProjectTarget: vi.fn(),
  revalidatePageOp: vi.fn(),
}));

// The real handle/parseBody, so a refused body reaches the client as the
// route's own status; only the project lookup is stubbed.
vi.mock("@/app/api/preamble", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/api/preamble")>()),
  requireProjectTarget: mocks.requireProjectTarget,
}));
vi.mock("@/lib/wiki/operations/operations", () => ({ revalidatePageOp: mocks.revalidatePageOp }));

const { POST } = await import("./route");

const SHA = "f00dfeed0000";

const review = { id: null, page: "a".repeat(64), source: "b".repeat(64) };
function post(body: object, pinned = true): Promise<Response> {
  return POST(
    new Request("http://localhost/api/revalidate/page", {
      method: "POST",
      headers: pinned ? { "x-codewiki-checkout": "c".repeat(64) } : {},
      body: JSON.stringify({ review, ...body }),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireProjectTarget.mockResolvedValue({ cwd: "C:/repo", wikiDir: "C:/repo/.codewiki" });
  mocks.revalidatePageOp.mockResolvedValue({
    status: "revalidated",
    slug: "login-flow",
    url: "/wiki/login-flow",
    verifiedAtSha: SHA,
    sourceClean: true,
  });
});

describe("POST /api/revalidate/page — Missing-evidence confirmation", () => {
  it("requires the original Page revision and the reader checkout", async () => {
    expect((await post({ slug: "login-flow", review: undefined })).status).toBe(409);
    expect((await post({ slug: "login-flow" }, false)).status).toBe(409);
    expect(mocks.revalidatePageOp).not.toHaveBeenCalled();
  });

  it("forwards none when the body carries none, under human authority", async () => {
    const res = await post({ slug: "login-flow" });

    expect(res.status).toBe(200);
    const opts = mocks.revalidatePageOp.mock.calls[0][2] as { authority: string };
    expect(opts.authority).toBe("human");
    expect(opts).toMatchObject({ review });
    expect(opts).not.toHaveProperty("confirmation");
  });

  it("forwards a well-formed confirmation, normalised, under human authority", async () => {
    const res = await post({
      slug: "login-flow",
      confirmation: { shas: [` ${SHA.toUpperCase()} `, "abc1234"], readAt: 1_790_000_000_000 },
    });

    expect(res.status).toBe(200);
    expect(mocks.revalidatePageOp).toHaveBeenCalledTimes(1);
    expect(mocks.revalidatePageOp.mock.calls[0][1]).toBe("login-flow");
    expect(mocks.revalidatePageOp.mock.calls[0][2]).toMatchObject({
      authority: "human",
      confirmation: { shas: [SHA, "abc1234"], readAt: 1_790_000_000_000 },
    });
  });

  it.each([
    ["not an object", "yes"],
    ["an array", [SHA]],
    ["no shas", { readAt: 0 }],
    ["empty shas", { shas: [], readAt: 0 }],
    ["over 64 shas", { shas: Array.from({ length: 65 }, (_, i) => i.toString(16).padStart(8, "0")), readAt: 0 }],
    ["a sha that is not hex", { shas: ["not-a-sha"], readAt: 0 }],
    ["a sha too short", { shas: ["abc"], readAt: 0 }],
    ["a sha that is not a string", { shas: [1234567], readAt: 0 }],
    ["a sha listed twice", { shas: [SHA, SHA.toUpperCase()], readAt: 0 }],
    ["no readAt", { shas: [SHA] }],
    ["a negative readAt", { shas: [SHA], readAt: -2_000 }],
    ["a fractional readAt", { shas: [SHA], readAt: 1.5 }],
    ["a readAt as a string", { shas: [SHA], readAt: "1790000000000" }],
    ["a non-finite readAt (null once serialised)", { shas: [SHA], readAt: Infinity }],
  ])("400s a confirmation with %s before any write", async (_, confirmation) => {
    const res = await post({ slug: "login-flow", confirmation });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/^Invalid Missing-evidence confirmation: /);
    expect(mocks.revalidatePageOp).not.toHaveBeenCalled();
    expect(mocks.requireProjectTarget).not.toHaveBeenCalled();
  });
});

describe("POST /api/revalidate/page — a refusal's status", () => {
  it.each([
    [{ status: "not-found", slug: "gone" }, 404],
    [{ status: "forbidden" }, 403],
    [{ status: "busy" }, 409],
    [{ status: "invalid", errors: ["src/gone.ts: file not found"] }, 409],
  ])("answers %j with its outcome class's status and the result beside error", async (result, status) => {
    mocks.revalidatePageOp.mockResolvedValue(result);
    const res = await post({ slug: "login-flow" });

    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body).toMatchObject(result);
    expect(typeof body.error).toBe("string");
  });
});
