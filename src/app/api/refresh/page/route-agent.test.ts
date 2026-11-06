/**
 * The Agent a route resolves belongs to the project the request acts on
 * (COD-172): its capacity pool and its telemetry are that project's, not the
 * registry's current selection's, whichever project the request named.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveAgent: vi.fn(),
  refreshPage: vi.fn(),
}));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  getCurrentProject: async () => ({ path: "/current", name: "current" }),
  getProjectByPath: async (path: string) =>
    path === "/other" ? { path: "/other", name: "other" } : null,
}));
vi.mock("@/lib/agents/resolve", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agents/resolve")>()),
  resolveAgent: mocks.resolveAgent,
}));
vi.mock("@/lib/wiki/refresh/page-refresh", () => ({ refreshPage: mocks.refreshPage }));

const { POST } = await import("./route");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveAgent.mockResolvedValue({ ok: true, agent: { id: "claude" } });
  mocks.refreshPage.mockResolvedValue({ status: "updated", slug: "login-flow" });
});

describe("POST /api/refresh/page — the Agent's project", () => {
  it("draws on the named project's capacity pool and reports into its telemetry", async () => {
    const res = await POST(
      new Request("http://localhost/api/refresh/page", {
        method: "POST",
        body: JSON.stringify({ slug: "login-flow", agentId: "claude", cwd: "/other" }),
      }),
    );

    expect(res.status).toBe(200);
    expect(mocks.resolveAgent).toHaveBeenCalledTimes(1);
    const { policy } = mocks.resolveAgent.mock.calls[0][0] as {
      policy: { capacityKey: string; onCall?: unknown };
    };
    expect(policy.capacityKey).toBe("/other");
    expect(policy.onCall).toEqual(expect.any(Function));
    expect(mocks.refreshPage.mock.calls[0][0]).toMatchObject({ cwd: "/other" });
  });
});
