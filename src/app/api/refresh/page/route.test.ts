import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RefreshPageOptions } from "@/lib/wiki/refresh/page-refresh";

const mocks = vi.hoisted(() => ({
  agent: { id: "claude", invoke: () => undefined },
  requireAgent: vi.fn(),
  requireProjectTarget: vi.fn(),
  refreshPage: vi.fn(),
}));

// The real handle/parseBody, so a refused body reaches the client as the
// route's own status; only the Agent and project lookups are stubbed.
vi.mock("@/lib/wiki/operations/project-agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/operations/project-agent")>()),
  requireProjectAgent: mocks.requireAgent,
}));
vi.mock("@/app/api/preamble", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/api/preamble")>()),
  requireProjectTarget: mocks.requireProjectTarget,
}));
vi.mock("@/lib/wiki/refresh/page-refresh", () => ({ refreshPage: mocks.refreshPage }));

const { POST } = await import("./route");

const SHA = "f00dfeed0000";

function post(body: unknown): Promise<Response> {
  return POST(
    new Request("http://localhost/api/refresh/page", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAgent.mockResolvedValue(mocks.agent);
  mocks.requireProjectTarget.mockResolvedValue({ cwd: "C:/repo", wikiDir: "C:/repo/.codewiki" });
  mocks.refreshPage.mockResolvedValue({ status: "updated", slug: "login-flow" });
});

describe("POST /api/refresh/page — Missing-evidence confirmation (ADR-0059)", () => {
  it("forwards none when the body carries none, under human authority", async () => {
    const res = await post({ slug: "login-flow", agentId: "claude" });

    expect(res.status).toBe(200);
    const opts = mocks.refreshPage.mock.calls[0][0] as RefreshPageOptions;
    expect(opts.authority).toBe("human");
    expect(opts).not.toHaveProperty("confirmation");
  });

  it("forwards a well-formed confirmation, normalised, under human authority", async () => {
    const res = await post({
      slug: "login-flow",
      agentId: "claude",
      confirmation: { shas: [SHA.toUpperCase()], readAt: 1_790_000_000_000 },
    });

    expect(res.status).toBe(200);
    expect(mocks.refreshPage).toHaveBeenCalledTimes(1);
    expect(mocks.refreshPage.mock.calls[0][0]).toMatchObject({
      slug: "login-flow",
      agent: mocks.agent,
      authority: "human",
      confirmation: { shas: [SHA], readAt: 1_790_000_000_000 },
    });
  });

  it.each([
    ["empty shas", { shas: [], readAt: 0 }],
    ["over 64 shas", { shas: Array.from({ length: 65 }, (_, i) => i.toString(16).padStart(8, "0")), readAt: 0 }],
    ["a sha that is not hex", { shas: ["zzzzzzzz"], readAt: 0 }],
    ["a sha too long", { shas: ["a".repeat(65)], readAt: 0 }],
    ["a negative readAt", { shas: [SHA], readAt: -1 }],
    ["a non-finite readAt (null once serialised)", { shas: [SHA], readAt: Number.NaN }],
    ["null", null],
  ])("400s a confirmation with %s before any Agent is resolved", async (_, confirmation) => {
    const res = await post({ slug: "login-flow", agentId: "claude", confirmation });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/^Invalid Missing-evidence confirmation: /);
    expect(mocks.refreshPage).not.toHaveBeenCalled();
    expect(mocks.requireAgent).not.toHaveBeenCalled();
  });
});
