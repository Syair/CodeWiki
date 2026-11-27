import { describe, expect, it } from "vitest";
import type { RefDrift } from "@/lib/drift/classify";
import { checkPageRenderability } from "@/lib/wiki/page/renderability";
import { stateChartPage } from "@/test/state-chart-page";
import { chartEvidence } from "./chart-evidence";

async function model() {
  const result = await checkPageRenderability(stateChartPage());
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result.stateCharts[0]!;
}

const ref = (symbol: string, status: RefDrift["status"], reason = `${symbol} reads ${status}.`) => ({
  ref: { kind: "symbol" as const, path: "src/auth.ts", symbol },
  status,
  reason,
});

describe("chartEvidence", () => {
  it("reads each transition as the worst of its keys, and marks the states it touches", async () => {
    // submit and reject cite login; accept cites login and logout.
    const evidence = chartEvidence(await model(), {
      state: "broken",
      refs: [ref("login", "stale"), ref("logout", "broken")],
    });

    expect(evidence.transitions.submit).toEqual({
      status: "stale",
      keys: [{ key: "src/auth.ts#login", status: "stale", reason: "login reads stale." }],
    });
    expect(evidence.transitions.accept!.status).toBe("broken");
    expect(evidence.marked).toEqual(["submit", "accept", "reject"]);
    expect(evidence.states).toEqual({ form: "stale", checking: "broken", "signed-in": "broken" });
    expect(evidence.pageState).toBe("broken");
  });

  it("marks nothing when the Page's evidence is fresh", async () => {
    const evidence = chartEvidence(await model(), {
      state: "fresh",
      refs: [ref("login", "fresh"), ref("logout", "fresh")],
    });
    expect(evidence.marked).toEqual([]);
    expect(evidence.states).toEqual({});
    expect(evidence.transitions.accept!.status).toBe("fresh");
  });

  it("reads a transition none of whose keys the Page judged as having no evidence, never as Fresh", async () => {
    const evidence = chartEvidence(await model(), { state: "fresh", refs: [ref("logout", "fresh")] });
    expect(evidence.transitions.submit).toEqual({
      status: "none",
      keys: [{ key: "src/auth.ts#login", status: null, reason: null }],
    });
    // A transition with one judged key reads that key.
    expect(evidence.transitions.accept!.status).toBe("fresh");
  });

  it("leaves an Unknown transition unmarked", async () => {
    const evidence = chartEvidence(await model(), { state: "unknown", refs: [ref("login", "unknown")] });
    expect(evidence.transitions.submit!.status).toBe("unknown");
    expect(evidence.marked).toEqual([]);
  });
});
