import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RevalidatePageOptions } from "@/lib/wiki/refresh/page-refresh";

const mocks = vi.hoisted(() => ({
  requireProjectTarget: vi.fn(),
  revalidatePage: vi.fn(),
}));

// The real handle/parseJson, so a refused body reaches the client as the
// route's own status; only the project lookup is stubbed.
vi.mock("@/app/api/preamble", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/api/preamble")>()),
  requireProjectTarget: mocks.requireProjectTarget,
}));
vi.mock("@/lib/wiki/refresh/page-refresh", () => ({ revalidatePage: mocks.revalidatePage }));

const { POST } = await import("./route");

const SHA = "f00dfeed0000";

function post(body: unknown): Promise<Response> {
  return POST(
    new Request("http://localhost/api/revalidate/page", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireProjectTarget.mockResolvedValue({ cwd: "C:/repo", wikiDir: "C:/repo/.codewiki" });
  mocks.revalidatePage.mockResolvedValue({ status: "revalidated", slug: "login-flow" });
});

describe("POST /api/revalidate/page — Missing-evidence confirmation (ADR-0059)", () => {
  it("forwards none when the body carries none, under human authority", async () => {
    const res = await post({ slug: "login-flow" });

    expect(res.status).toBe(200);
    const opts = mocks.revalidatePage.mock.calls[0][0] as RevalidatePageOptions;
    expect(opts.authority).toBe("human");
    expect(opts).not.toHaveProperty("confirmation");
  });

  it("forwards a well-formed confirmation, normalised, under human authority", async () => {
    const res = await post({
      slug: "login-flow",
      confirmation: { shas: [` ${SHA.toUpperCase()} `, "abc1234"], readAt: 1_790_000_000_000 },
    });

    expect(res.status).toBe(200);
    expect(mocks.revalidatePage).toHaveBeenCalledTimes(1);
    expect(mocks.revalidatePage.mock.calls[0][0]).toMatchObject({
      slug: "login-flow",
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
    expect(mocks.revalidatePage).not.toHaveBeenCalled();
    expect(mocks.requireProjectTarget).not.toHaveBeenCalled();
  });
});
