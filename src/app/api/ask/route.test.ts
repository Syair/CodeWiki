import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunAskTurnInput } from "@/lib/wiki/search/ask";

const mocks = vi.hoisted(() => ({
  agent: { id: "deepseek", model: "deepseek-v4-flash", effort: null },
  requireAgent: vi.fn(),
  requireProjectTarget: vi.fn(),
  runAskTurn: vi.fn(),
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
vi.mock("@/lib/wiki/search/ask", () => ({ runAskTurn: mocks.runAskTurn }));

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
      degradedChannel: false,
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
    expect(mocks.requireAgent).toHaveBeenLastCalledWith("deepseek", "deepseek-v4-flash", "none", {
      runtimePolicy,
    });

    mocks.requireAgent.mockRejectedValueOnce(new Error("no credential"));
    expect(await routingOf().createAgent(configuration, runtimePolicy)).toBeNull();
  });
});
