import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  agent: { id: "codex" },
  ensureRoles: vi.fn(),
  headSha: vi.fn(),
  rebalanceCategories: vi.fn(),
  requireAgent: vi.fn(),
  requireProjectTarget: vi.fn(),
  writeRoutingMap: vi.fn(),
}));

vi.mock("@/app/api/http", () => ({
  handle: (fn: () => Promise<Response>) => fn(),
  HttpError: class HttpError extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message);
    }
  },
  parseJson: async (request: Request) => request.json(),
  requireAgent: mocks.requireAgent,
  requireProjectTarget: mocks.requireProjectTarget,
}));
vi.mock("@/lib/git", () => ({ systemGit: { headSha: mocks.headSha } }));
vi.mock("@/lib/wiki/category-service", () => ({
  rebalanceCategories: mocks.rebalanceCategories,
}));
vi.mock("@/lib/wiki/routing-map", () => ({
  ensureRoles: mocks.ensureRoles,
  writeRoutingMap: mocks.writeRoutingMap,
}));

const { POST } = await import("./route");

describe("POST /api/categorize", () => {
  it("uses the submitted maintenance selection and rebuilds the map after applying", async () => {
    mocks.requireAgent.mockReturnValue(mocks.agent);
    mocks.requireProjectTarget.mockResolvedValue({
      cwd: "C:/repo",
      wikiDir: "C:/repo/.codewiki",
    });
    mocks.headSha.mockResolvedValue("abc123");
    mocks.ensureRoles.mockResolvedValue([]);
    mocks.rebalanceCategories.mockResolvedValue({
      ok: true,
      status: "applied",
      created: [{ id: "cat-1", slug: "coverage", title: "Coverage" }],
      reused: ["cat-0"],
      dissolved: [],
    });

    const response = await POST(
      new Request("http://localhost/api/categorize", {
        method: "POST",
        body: JSON.stringify({
          agentId: "codex",
          model: "gpt-5.6-sol",
          effort: "medium",
        }),
        headers: { "content-type": "application/json" },
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.requireAgent).toHaveBeenCalledWith(
      "codex",
      "gpt-5.6-sol",
      "medium",
    );
    expect(mocks.rebalanceCategories).toHaveBeenCalledWith(
      expect.objectContaining({
        wikiDir: "C:/repo/.codewiki",
        cwd: "C:/repo",
        agent: mocks.agent,
        sha: "abc123",
        signal: expect.any(AbortSignal),
      }),
    );
    expect(mocks.writeRoutingMap).toHaveBeenCalledWith("C:/repo/.codewiki");
    await expect(response.json()).resolves.toEqual({
      ok: true,
      result: {
        ok: true,
        status: "applied",
        created: [{ id: "cat-1", slug: "coverage", title: "Coverage" }],
        reused: ["cat-0"],
        dissolved: [],
      },
    });
  });
});
