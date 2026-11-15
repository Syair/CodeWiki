import { beforeEach, describe, expect, it, vi } from "vitest";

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

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireProjectTarget.mockResolvedValue({ cwd: "C:/repo", wikiDir: "C:/repo/.codewiki" });
  mocks.requireAgent.mockResolvedValue(mocks.agent);
});

describe("POST /api/ask", () => {
  it("names the caller's Agent beside the answer", async () => {
    mocks.runAskTurn.mockResolvedValue(answered);
    const response = await POST(post({ question: "Where is the forest validated?" }));
    expect((await response.json()).agent).toEqual({ id: "deepseek", model: "deepseek-v4-flash", effort: null });
  });
});
