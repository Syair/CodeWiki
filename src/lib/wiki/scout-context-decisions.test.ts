import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeAgent } from "@/lib/agents";
import { DEFAULT_DECISION_SETTINGS } from "@/lib/decisions/settings";
import type { DecisionProvider, DecisionRequest, DecisionResult } from "@/lib/decisions/provider";
import type { PlanningSlice } from "./planning-slices";
import { buildScoutContextRequest, prepareScoutContext } from "./scout-context-decisions";
import { buildScoutPrompt, proposeSliceScout, scoutEvidenceHashForSlice, withScoutCache } from "./scout-run";
const deps = vi.hoisted(() => ({ resolve: vi.fn(), record: vi.fn(async () => {}) }));
vi.mock("@/lib/decisions/resolve", () => ({ resolveDecisionProvider: deps.resolve }));
vi.mock("@/lib/decisions/store", () => ({ recordDecisionReview: deps.record }));
const settings = (mode: "off" | "shadow" | "active") => ({ ...DEFAULT_DECISION_SETTINGS,
  tasks: { ...DEFAULT_DECISION_SETTINGS.tasks, scoutContext: mode } });
const slice = (): PlanningSlice => ({ id: "auth", kind: "area", seedGaps: ["source.ts"], contextFiles: ["shared.ts"],
  edges: [{ from: "source.ts", to: "shared.ts", weight: 1 }], areaIds: ["area"], areaTitles: ["Authentication"],
  areaContext: [{ id: "ancestor", title: "System", role: "category", type: "overview", parent: null, purpose: "Required ancestor evidence" }],
  nearbyPages: [
    { id: "area", title: "Authentication", role: "area", type: "overview", parent: "ancestor", purpose: "Required Area evidence" },
    { id: "unrelated", title: "Shipping parcels", role: "content", type: "flow", parent: null, purpose: "Optional parcel delivery details" },
    { id: "relevant", title: "Sessions", role: "content", type: "module", parent: "area", purpose: "Session rotation and login state" },
  ], priority: { uniqueGaps: 1, degree: 1, areaCount: 1 } });
function provider(value = "irrelevant", confidence = 0.999): DecisionProvider {
  return { id: "typesafe", model: "jev-1.13.0", evaluate: vi.fn(async (request: DecisionRequest): Promise<DecisionResult> => ({
    ok: true, model: "jev-1.13.0", requests: 1, durationMs: 1,
    answers: Object.fromEntries(Object.keys(request.questions).map((id) => [id, { kind: "choice",
      value: id === "P2" ? "relevant" : value, confidence, probabilities: { [id === "P2" ? "relevant" : value]: 0.999 } }])),
  })) };
}
let dir: string;
beforeEach(async () => {
  vi.clearAllMocks(); dir = await mkdtemp(join(tmpdir(), "planning-context-"));
  await writeFile(join(dir, "source.ts"), "export const login = 1;");
  await writeFile(join(dir, "shared.ts"), "export const session = 1;");
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("Scout context experiment", () => {
  it("only asks about optional summaries, with no source bodies", () => {
    const request = buildScoutContextRequest(slice());
    expect(Object.keys(request.questions)).toEqual(["P1", "P2"]);
    expect(JSON.stringify(request)).not.toContain("export const login");
  });
  it("shadow leaves the exact input/prompt untouched and reports only hypothetical reduction", async () => {
    const original = slice();
    const chosen = await prepareScoutContext({ slice: original, settings: settings("shadow"), provider: provider() });
    expect(chosen.slice).toBe(original); expect(chosen.identity).toBe("");
    expect(buildScoutPrompt({ slice: chosen.slice })).toBe(buildScoutPrompt({ slice: original }));
    expect(chosen.report).toMatchObject({ outcome: "shadow", contextSummariesOmitted: 1, avoidedAgentCalls: 0, compared: 0 });
    expect(chosen.report!.contextCharsAfter!).toBeLessThan(chosen.report!.contextCharsBefore!);
  });
  it("active preserves all identities, source scope, targets, edges and protected context", async () => {
    const original = slice();
    const chosen = await prepareScoutContext({ slice: original, settings: settings("active"), provider: provider() });
    expect(chosen.slice.seedGaps).toEqual(original.seedGaps);
    expect(chosen.slice.contextFiles).toEqual(original.contextFiles);
    expect(chosen.slice.edges).toEqual(original.edges);
    expect(chosen.slice.areaContext).toEqual(original.areaContext);
    expect(chosen.slice.nearbyPages.map((p) => p.id)).toEqual(original.nearbyPages.map((p) => p.id));
    expect(chosen.slice.nearbyPages[0]).toEqual(original.nearbyPages[0]);
    expect(chosen.slice.nearbyPages[1]).toEqual({ ...original.nearbyPages[1], purpose: "" });
    expect(chosen.slice.nearbyPages[2]).toEqual(original.nearbyPages[2]);
    expect(buildScoutPrompt({ slice: chosen.slice })).not.toContain("Optional parcel delivery details");
    expect(buildScoutPrompt({ slice: chosen.slice })).toContain("Shipping parcels");
    expect(original.nearbyPages[1].purpose).toBe("Optional parcel delivery details");
  });
  it.each([["insufficient_evidence", 0.999], ["irrelevant", 0.2]])("retains uncertain %s at %s", async (value, confidence) => {
    const chosen = await prepareScoutContext({ slice: slice(), settings: settings("active"), provider: provider(String(value), Number(confidence)) });
    expect(chosen.slice.nearbyPages[1].purpose).toBe("Optional parcel delivery details");
  });
  it("reuses selector decisions but invalidates source, original text and model identities", async () => {
    const engine = provider();
    const input = { slice: slice(), settings: settings("active"), provider: engine, cacheDir: dir, evidenceHash: "source-v1" };
    const first = await prepareScoutContext(input);
    expect((await prepareScoutContext(input)).report?.decisionCacheHit).toBe(true);
    expect(engine.evaluate).toHaveBeenCalledTimes(1);
    const changedSource = await prepareScoutContext({ ...input, evidenceHash: "source-v2" });
    expect(changedSource.identity).not.toBe(first.identity);
    expect(engine.evaluate).toHaveBeenCalledTimes(2);
    const changedText = slice(); changedText.nearbyPages[1].purpose = "A new meaning";
    await prepareScoutContext({ ...input, slice: changedText });
    expect(engine.evaluate).toHaveBeenCalledTimes(3);
    const changedModel = await prepareScoutContext({ ...input, settings: { ...input.settings, model: "future-model" } });
    expect(changedModel.report?.reason).toBe("unavailable");
    expect(changedModel.slice.nearbyPages[1].purpose).toBe("Optional parcel delivery details");
  });
  it("Scout cache hits spend neither Agent nor decision calls, including shadow hits", async () => {
    const engine = provider(); deps.resolve.mockResolvedValue(engine);
    const baseline = createFakeAgent({ respond: JSON.stringify({ candidates: [], handoffs: [] }) });
    const cached = withScoutCache(proposeSliceScout, { dir: join(dir, "cache") });
    const input = { slice: slice(), cwd: dir, agent: baseline, decisionSettings: settings("active") };
    const first = await cached(input); const second = await cached(input);
    expect(first.ok).toBe(true); expect(second).toEqual(first);
    expect(baseline.calls).toHaveLength(1); expect(engine.evaluate).toHaveBeenCalledTimes(1);
    expect(baseline.calls[0].prompt).not.toContain("Optional parcel delivery details");
    expect(baseline.calls[0].opts.repositoryAccess).toEqual({ mode: "scoped", paths: ["source.ts", "shared.ts"] });
    if (first.ok) {
      expect(first.result.evidenceHash).toBe(await scoutEvidenceHashForSlice(input.slice, dir));
      expect(first.result.nearbyPages[1].purpose).toBe("Optional parcel delivery details");
    }
    await cached({ ...input, decisionSettings: settings("off") });
    expect(baseline.calls).toHaveLength(2);
    expect(baseline.calls[1].prompt).toContain("Optional parcel delivery details");
    await cached({ ...input, decisionSettings: settings("shadow") });
    expect(baseline.calls).toHaveLength(2); expect(engine.evaluate).toHaveBeenCalledTimes(1);
    await writeFile(join(dir, "source.ts"), "export const login = 2;");
    await cached(input);
    expect(baseline.calls).toHaveLength(3); expect(engine.evaluate).toHaveBeenCalledTimes(2);
  });
});
