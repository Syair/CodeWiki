import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OperationError } from "@/lib/outcome";
import type { RunAskTurnInput } from "@/lib/wiki/ask/ask";

const mocks = vi.hoisted(() => ({
  agent: { id: "deepseek", model: "deepseek-v4-flash", effort: null },
  requireAgent: vi.fn(),
  requireProjectTarget: vi.fn(),
  runAskTurn: vi.fn(),
}));

vi.mock("@/lib/wiki/operations/project-agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/operations/project-agent")>()),
  requireProjectAgent: mocks.requireAgent,
}));
vi.mock("@/app/api/preamble", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/api/preamble")>()),
  requireProjectTarget: mocks.requireProjectTarget,
}));
vi.mock("@/lib/wiki/ask/ask", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/ask/ask")>()),
  runAskTurn: mocks.runAskTurn,
}));

const { POST } = await import("./route");

const post = (body: unknown) =>
  new Request("http://localhost/api/ask", { method: "POST", body: JSON.stringify(body) });

const answered = {
  status: "answered",
  answer: "In place.",
  pages: [],
  quotes: [],
  degraded: false,
};

/** The routing options the route handed Ask on its one call. */
const routingOf = () => (mocks.runAskTurn.mock.calls[0][0] as RunAskTurnInput).routing!;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireProjectTarget.mockResolvedValue({ cwd: "C:/repo", wikiDir: "C:/repo/.codewiki" });
  mocks.requireAgent.mockResolvedValue(mocks.agent);
});

afterEach(() => vi.unstubAllEnvs());

describe("POST /api/ask routing (COD-208, ADR-0069)", () => {
  it("routes by default, and the response names the configuration that answered", async () => {
    mocks.runAskTurn.mockResolvedValue({
      ...answered,
      configuration: { agentId: "deepseek", model: "deepseek-v4-flash", effort: "none" },
    });

    const response = await POST(post({ question: "Where is the forest validated?" }));

    expect(routingOf().enabled).toBe(true);
    expect((await response.json()).agent).toEqual({
      id: "deepseek",
      model: "deepseek-v4-flash",
      effort: "none",
    });
  });

  it("names the caller's Agent when no configuration came back", async () => {
    mocks.runAskTurn.mockResolvedValue(answered);
    const response = await POST(post({ question: "Where is the forest validated?" }));
    expect((await response.json()).agent).toMatchObject({ model: "deepseek-v4-flash", effort: null });
  });

  it("turns routing off with CODEWIKI_ASK_ROUTING=off", async () => {
    vi.stubEnv("CODEWIKI_ASK_ROUTING", "off");
    mocks.runAskTurn.mockResolvedValue(answered);
    await POST(post({ question: "Where is the forest validated?" }));
    expect(routingOf().enabled).toBe(false);
  });

  it("builds the routed Agent with routing's runtime overrides, and null when it cannot", async () => {
    mocks.runAskTurn.mockResolvedValue(answered);
    await POST(post({ question: "Where is the forest validated?" }));
    const configuration = { agentId: "deepseek", model: "deepseek-v4-flash", effort: "none" };
    const runtimePolicy = { roundAttempts: 1 };

    const routedAgent = { id: "deepseek", model: "deepseek-v4-flash", effort: "none" };
    mocks.requireAgent.mockResolvedValueOnce(routedAgent);
    expect(await routingOf().createAgent(configuration, runtimePolicy)).toBe(routedAgent);
    // The request's project, as the chosen Agent was resolved on.
    expect(mocks.requireAgent).toHaveBeenLastCalledWith(
      { cwd: "C:/repo", wikiDir: "C:/repo/.codewiki" },
      { agentId: "deepseek", model: "deepseek-v4-flash", effort: "none" },
      { runtimePolicy },
    );

    // Only a resolution refusal means "run as chosen"; a fault is not hidden.
    mocks.requireAgent.mockRejectedValueOnce(new OperationError("conflict", "no credential"));
    expect(await routingOf().createAgent(configuration, runtimePolicy)).toBeNull();
    mocks.requireAgent.mockRejectedValueOnce(new Error("registry unreadable"));
    await expect(routingOf().createAgent(configuration, runtimePolicy)).rejects.toThrow(
      "registry unreadable",
    );
  });
});
