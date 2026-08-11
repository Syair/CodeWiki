import { beforeEach, describe, expect, it, vi } from "vitest";

const target = vi.hoisted(() => ({ resolveAppWikiTarget: vi.fn() }));
const repair = vi.hoisted(() => ({ applyRepair: vi.fn() }));

vi.mock("@/lib/wiki/target", () => ({
  resolveAppWikiTarget: target.resolveAppWikiTarget,
}));
vi.mock("@/lib/drift", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/drift")>()),
  applyRepair: repair.applyRepair,
}));

const { POST } = await import("./route");

function post(): Request {
  return new Request("http://localhost/api/repair/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      slug: "testpage",
      refIndex: 0,
      original: { kind: "file", path: "login.ts" },
      replacement: { kind: "file", path: "auth.ts" },
    }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  target.resolveAppWikiTarget.mockResolvedValue({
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
});
