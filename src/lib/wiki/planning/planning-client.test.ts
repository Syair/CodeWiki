import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approvePlan, cancelPlanning, decidePlan, editPlan, refreshOutlineState,
  reproposePlan, resetOutlineStateFeed, retryPlannedPage,
  retryPlanningCategorization, startPlanning, subscribeOutlineState,
} from "./planning-client";

const agent = { agentId: "codex", model: "", effort: "" };
beforeEach(() => resetOutlineStateFeed());
afterEach(() => { resetOutlineStateFeed(); vi.unstubAllGlobals(); });

const verbs = [
  ["start", () => startPlanning({ agent, intent: { kind: "default" } })],
  ["approve", () => approvePlan({ agent, pageIds: ["one"] })],
  ["re-propose", () => reproposePlan(agent)],
  ["cancel", () => cancelPlanning()],
  ["retry", () => retryPlannedPage({ agent, pageId: "one" })],
  ["categorize", () => retryPlanningCategorization(agent)],
  ["edit", () => editPlan({ op: "rename", id: "one", title: "New title" })],
  ["decision", () => decidePlan({ op: "clear" })],
] as const;

describe("Planning mutations and the shared feed", () => {
  it.each(verbs)("publishes %s to both subscribers without a redundant read", async (verb, mutate) => {
    const reads: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        expect(url).toBe(`/api/outline/${verb}`);
        return Response.json({ phase: "review", draftPages: [{ id: "new" }] });
      }
      reads.push(url);
      return Response.json({ phase: "idle", draftPages: [] });
    }));
    const session = vi.fn();
    const sidebar = vi.fn();
    subscribeOutlineState({ representation: "full", cadence: () => null, onUpdate: session });
    subscribeOutlineState({ representation: "phase", cadence: () => null, onUpdate: sidebar });
    await refreshOutlineState();
    const before = reads.length;
    const result = await mutate();
    expect(result.ok).toBe(true);
    expect(reads).toHaveLength(before);
    const update = { representation: "full", snapshot: { phase: "review", draftPages: [{ id: "new" }] } };
    expect(session).toHaveBeenLastCalledWith(update);
    expect(sidebar).toHaveBeenLastCalledWith(update);
  });

  it("re-reads a malformed success, but leaves failure recovery to its caller", async () => {
    let reply: Response;
    const reads: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return reply;
      reads.push(String(input));
      return Response.json({ phase: "review", draftPages: [] });
    }));
    const subscriber = vi.fn();
    subscribeOutlineState({ representation: "full", cadence: () => null, onUpdate: subscriber });
    await refreshOutlineState();
    const before = reads.length;
    reply = Response.json({ accepted: true });
    expect((await cancelPlanning()).ok).toBe(true);
    expect(reads).toHaveLength(before + 1);
    const updates = subscriber.mock.calls.length;
    reply = Response.json({ error: "Already running" }, { status: 409 });
    expect(await cancelPlanning()).toMatchObject({ ok: false, error: "Already running" });
    expect(reads).toHaveLength(before + 1);
    expect(subscriber).toHaveBeenCalledTimes(updates);
  });
});
