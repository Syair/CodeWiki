import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  agent: { id: "codex", model: "gpt-5.6-sol", effort: "medium" },
  ensureRoles: vi.fn(),
  headSha: vi.fn(),
  rebalanceCategories: vi.fn(),
  requireAgent: vi.fn(),
  requireProjectTarget: vi.fn(),
}));

vi.mock("@/lib/wiki/operations/project-agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/operations/project-agent")>()),
  requireProjectAgent: mocks.requireAgent,
}));
vi.mock("@/app/api/preamble", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/api/preamble")>()),
  requireProjectTarget: mocks.requireProjectTarget,
}));
vi.mock("@/lib/git", () => ({ systemGit: { headSha: mocks.headSha } }));
vi.mock("@/lib/wiki/categories/category-service", () => ({
  rebalanceCategories: mocks.rebalanceCategories,
}));
vi.mock("@/lib/wiki/store/routing-map", () => ({
  ensureRoles: mocks.ensureRoles,
}));

const { DELETE, GET, POST } = await import("./route");
const { clearCategorizeRuns } = await import("@/lib/wiki/categories/categorize-run-store");

const CWD = "C:/repo";

const applied = {
  ok: true,
  status: "applied",
  created: [{ id: "cat-1", slug: "coverage", title: "Coverage" }],
  reused: ["cat-0"],
  dissolved: [],
};

function primeHappyPath() {
  mocks.requireAgent.mockReturnValue(mocks.agent);
  mocks.requireProjectTarget.mockResolvedValue({
    cwd: CWD,
    wikiDir: "C:/repo/.codewiki",
  });
  mocks.headSha.mockResolvedValue({ ok: true, value: "abc123" });
  mocks.ensureRoles.mockResolvedValue([]);
}

function post() {
  return POST(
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
}

function get() {
  return GET(new Request("http://localhost/"));
}

afterEach(() => {
  clearCategorizeRuns();
  vi.clearAllMocks();
});

describe("POST /api/categorize", () => {
  it("starts a run, returns immediately, and keeps the result pollable", async () => {
    primeHappyPath();
    let finish!: (value: unknown) => void;
    mocks.rebalanceCategories.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );

    const response = await post();
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      phase: "running",
      projectPath: CWD,
      result: null,
    });

    // The Agent is the request's project's (COD-172).
    expect(mocks.requireAgent).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: CWD }),
      expect.objectContaining({ agentId: "codex", model: "gpt-5.6-sol", effort: "medium" }),
    );
    expect(mocks.rebalanceCategories).toHaveBeenCalledWith(
      expect.objectContaining({
        wikiDir: "C:/repo/.codewiki",
        cwd: CWD,
        agent: mocks.agent,
        // A person started it from the web app.
        authority: "human",
        signal: expect.any(AbortSignal),
      }),
    );

    // The client that started the run has navigated away by now; this is the
    // reattach the control performs when it comes back.
    finish(applied);
    await vi.waitFor(async () => {
      const polled = await (await get()).json();
      expect(polled.run.phase).toBe("complete");
    });
    const polled = await (await get()).json();
    expect(polled.run.result).toEqual(applied);
  });

  it("refuses a second start while one is in flight", async () => {
    primeHappyPath();
    mocks.rebalanceCategories.mockReturnValue(new Promise(() => {}));

    await post();
    const second = await post();
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "A categorization run is already in progress" });
  });

  it("records a refused precondition as a terminal error, not a thrown 409", async () => {
    primeHappyPath();
    mocks.headSha.mockResolvedValue({ ok: false, cause: "git-failed" });

    expect((await post()).status).toBe(202);
    await vi.waitFor(async () => {
      const polled = await (await get()).json();
      expect(polled.run.phase).toBe("error");
    });
    const polled = await (await get()).json();
    expect(polled.run.error).toContain("requires a git repository");
  });

  it("reports a failed rebalance as a terminal error", async () => {
    primeHappyPath();
    mocks.rebalanceCategories.mockResolvedValue({
      ok: false,
      error: "the Agent returned an unusable plan",
    });

    await post();
    await vi.waitFor(async () => {
      const polled = await (await get()).json();
      expect(polled.run.phase).toBe("error");
    });
    const polled = await (await get()).json();
    expect(polled.run.error).toBe("the Agent returned an unusable plan");
  });

  it("cancels an in-flight run through DELETE", async () => {
    primeHappyPath();
    mocks.rebalanceCategories.mockReturnValue(new Promise(() => {}));
    const { id } = await (await post()).json();

    const cancelled = await (
      await DELETE(new Request("http://localhost/?runId=" + id))
    ).json();
    expect(cancelled.run.phase).toBe("cancelling");
  });
});
