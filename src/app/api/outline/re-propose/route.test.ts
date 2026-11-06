import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireProjectTarget: vi.fn(),
  reproposePlanning: vi.fn(),
}));

vi.mock("@/app/api/preamble", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/api/preamble")>()),
  requireProjectTarget: mocks.requireProjectTarget,
}));
vi.mock("@/lib/wiki/planning/planning-ops", () => ({ reproposePlanning: mocks.reproposePlanning }));

const { POST } = await import("./route");

function post(body: unknown): Promise<Response> {
  return POST(
    new Request("http://localhost/api/outline/re-propose", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireProjectTarget.mockResolvedValue({ cwd: "/repo", wikiDir: "/repo/.codewiki" });
  mocks.reproposePlanning.mockResolvedValue({ ok: true, snapshot: { phase: "outlining" } });
});

describe("POST /api/outline/re-propose", () => {
  it("re-proposes with the selected Agent", async () => {
    const res = await post({ agentId: "claude", model: "opus" });

    expect(res.status).toBe(200);
    expect(mocks.reproposePlanning).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "claude", model: "opus" }),
    );
  });

  // Absence is the wire's one spelling of an Agent's default
  // (agentSelectionBody), and every other Planning route refuses "".
  it.each([
    ["an empty model", { agentId: "claude", model: "" }],
    ["an empty effort", { agentId: "claude", effort: "" }],
  ])("refuses %s, as its neighbours do", async (_, body) => {
    const res = await post(body);

    expect(res.status).toBe(400);
    expect(mocks.reproposePlanning).not.toHaveBeenCalled();
  });
});
