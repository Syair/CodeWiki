import { beforeEach, describe, expect, it, vi } from "vitest";

const target = vi.hoisted(() => ({ requireProjectTarget: vi.fn() }));
const repair = vi.hoisted(() => ({ applyRepair: vi.fn() }));

vi.mock("@/app/api/preamble", () => ({
  requireProjectTarget: target.requireProjectTarget,
}));
vi.mock("@/lib/wiki/refresh/repair-apply", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/refresh/repair-apply")>()),
  applyRepair: repair.applyRepair,
}));

const { POST } = await import("./route");

function post(extra: Record<string, unknown> = {}): Request {
  return new Request("http://localhost/api/repair/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      slug: "testpage",
      refIndex: 0,
      original: { kind: "file", path: "login.ts" },
      replacement: { kind: "file", path: "auth.ts" },
      ...extra,
    }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  target.requireProjectTarget.mockResolvedValue({
    cwd: "/repo",
    wikiDir: "/repo/.codewiki",
  });
});

describe("POST /api/repair/apply", () => {
  it("returns 409 when the page changed after the repair was proposed", async () => {
    repair.applyRepair.mockResolvedValue({
      kind: "mismatch",
      message: "The page changed since this repair was proposed — re-check drift.",
    });

    const response = await POST(post());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("page changed"),
    });
  });

  it("returns retryable 409 when the strict wiki lock is busy", async () => {
    repair.applyRepair.mockResolvedValue({
      kind: "busy",
      message: "The wiki is busy — retry the repair.",
    });

    const response = await POST(post());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("busy"),
    });
  });

  it("acts for the person using the app, and reports the Location commit a wiki repository's repair stamped", async () => {
    repair.applyRepair.mockResolvedValue({ kind: "ok", locatedAt: "0123456789ab" });

    const response = await POST(post());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, locatedAt: "0123456789ab" });
    expect(repair.applyRepair).toHaveBeenCalledWith(
      "testpage",
      0,
      { kind: "file", path: "login.ts" },
      { kind: "file", path: "auth.ts" },
      { cwd: "/repo", wikiDir: "/repo/.codewiki" },
      { authority: "human" },
    );
  });

  it("answers an in-repo repair, which stamps nothing, with ok alone", async () => {
    repair.applyRepair.mockResolvedValue({ kind: "ok" });

    const response = await POST(post());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it("forwards a well-formed Missing-evidence confirmation, as the shared boundary parses it", async () => {
    repair.applyRepair.mockResolvedValue({ kind: "ok", locatedAt: "0123456789ab" });

    const response = await POST(post({ confirmation: { shas: ["ABCDEF012345"], readAt: 1_790_000_000_000 } }));

    expect(response.status).toBe(200);
    expect(repair.applyRepair.mock.calls[0][5]).toEqual({
      authority: "human",
      confirmation: { shas: ["abcdef012345"], readAt: 1_790_000_000_000 },
    });
  });

  it.each([
    ["a non-object", "yes"],
    ["no shas", { shas: [], readAt: 0 }],
    ["a sha that is not hex", { shas: ["not-a-sha"], readAt: 0 }],
    ["a fractional read time", { shas: ["abcdef012345"], readAt: 1.5 }],
  ])("refuses a confirmation with %s as 400, repairing nothing", async (_name, confirmation) => {
    const response = await POST(post({ confirmation }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("Invalid Missing-evidence confirmation"),
    });
    expect(repair.applyRepair).not.toHaveBeenCalled();
  });

  it("returns a Checkout remedy refusal as 409, the refusal under `refusal` beside the one message", async () => {
    const refusal = {
      code: "evidence-missing",
      remedy: "fetch-then-confirm",
      values: ["0123456789ab"],
      readAt: 1_790_000_000_000,
      message: "This Page holds evidence the code repository's clone does not have (0123456789ab).",
    };
    repair.applyRepair.mockResolvedValue({ kind: "needs-checkout-remedy", ...refusal });

    const response = await POST(post());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      kind: "needs-checkout-remedy",
      ...refusal,
      error: refusal.message,
      refusal,
    });
  });

  it.each(["off-trunk", "configuration", "anchor-unavailable"] as const)(
    "returns a %s refusal of the Location commit as 409, with its code",
    async (code) => {
      const refused = { kind: "refused", code, message: `Refusing to anchor this Page (${code}).` };
      repair.applyRepair.mockResolvedValue(refused);

      const response = await POST(post());

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: refused.message, ...refused });
    },
  );

  it("returns a forbidden authority as 403", async () => {
    const forbidden = {
      kind: "forbidden",
      message: "An Unattended run never repairs a Reference's anchor (ADR-0059).",
    };
    repair.applyRepair.mockResolvedValue(forbidden);

    const response = await POST(post());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: forbidden.message, ...forbidden });
  });

  it("never reads a result it does not know as success", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    repair.applyRepair.mockResolvedValue({ kind: "something-new", message: "?" });

    const response = await POST(post());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.not.toHaveProperty("ok");
    error.mockRestore();
  });
});
