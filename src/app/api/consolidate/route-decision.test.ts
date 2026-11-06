import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DECISION_SETTINGS } from "@/lib/decisions/settings";
const deps = vi.hoisted(() => ({ settings: vi.fn(), resolve: vi.fn(), record: vi.fn(), agent: vi.fn(), judge: vi.fn() }));
vi.mock("@/lib/decisions/store", () => ({ readDecisionSettings: deps.settings, recordDecisionReview: deps.record }));
vi.mock("@/lib/decisions/resolve", () => ({ resolveDecisionProvider: deps.resolve }));
vi.mock("@/lib/wiki/operations/project-agent", async (original) => ({ ...await original<typeof import("@/lib/wiki/operations/project-agent")>(), requireProjectAgent: deps.agent }));
vi.mock("@/app/api/preamble", async (original) => ({ ...await original<typeof import("@/app/api/preamble")>(), requireProjectTarget: async () => ({ wikiDir: "/wiki", project: { path: "/project" } }) }));
vi.mock("@/lib/wiki/store/routing-map", () => ({ loadOrBuildRoutingMapReadOnly: async () => ({ pages: [] }) }));
vi.mock("@/lib/wiki/consolidation/consolidate", () => ({ proposeConsolidation: () => ({}), enrichProposal: () => ({ merges: [{ keep: { id: "keep", title: "Keep", purpose: "Parent" }, dissolve: { id: "old", title: "Old", purpose: "Child" }, crossCategory: false }], reparents: [] }) }));
vi.mock("@/lib/wiki/consolidation/consolidate-judge", async (original) => ({ ...await original<typeof import("@/lib/wiki/consolidation/consolidate-judge")>(), judgeConsolidation: deps.judge }));
import { POST } from "./route";
const run = () => POST(new Request("http://localhost/api/consolidate", { method: "POST", body: JSON.stringify({ op: "judge", agentId: "deepseek" }) }));
beforeEach(() => {
  vi.clearAllMocks(); deps.settings.mockResolvedValue({ ...DEFAULT_DECISION_SETTINGS, tasks: { ...DEFAULT_DECISION_SETTINGS.tasks, consolidation: "active" as const } });
  deps.resolve.mockResolvedValue({ id: "typesafe", model: "jev-1.13.0", evaluate: async () => ({ ok: true, model: "jev-1.13.0", requests: 1, durationMs: 1, answers: { C0: { kind: "choice", value: "endorse", confidence: 0.99, probabilities: { endorse: 0.99 } } } }) });
  deps.record.mockResolvedValue(undefined); deps.agent.mockResolvedValue({ id: "deepseek" });
  deps.judge.mockResolvedValue({ ok: true, verdicts: [{ kind: "merge", id: "old", target: "keep", verdict: "flag", reason: "Agent reason" }] });
});
describe("Consolidate routes through the server's decision snapshot", () => {
  it("active accepted decisions skip resolving or invoking the Agent", async () => {
    const response = await run(); expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ verdicts: [{ id: "old", target: "keep", verdict: "endorse" }], decision: { outcome: "accelerated" } });
    expect(deps.agent).not.toHaveBeenCalled(); expect(deps.judge).not.toHaveBeenCalled();
  });
  it("off preserves the original Agent route", async () => {
    deps.settings.mockResolvedValue(DEFAULT_DECISION_SETTINGS);
    const response = await run(); expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ verdicts: [{ verdict: "flag" }] });
    expect(deps.resolve).not.toHaveBeenCalled(); expect(deps.judge).toHaveBeenCalledOnce();
  });
  it("missing provider credentials fall back with an explicit report", async () => {
    deps.resolve.mockResolvedValue(null);
    expect(await (await run()).json()).toMatchObject({ decision: { outcome: "fallback", reason: "unavailable" }, verdicts: [{ verdict: "flag" }] });
    expect(deps.judge).toHaveBeenCalledOnce();
  });
});
