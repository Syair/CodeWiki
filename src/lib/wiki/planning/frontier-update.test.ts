import { readFile, rm, writeFile } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildAliasPrompt, resolveFrontierAliases, updateFrontierAfterScouts } from "./frontier-update";
import {
  _frontierInternals,
  readHandoffFrontier,
  writeHandoffFrontier,
} from "./handoff-frontier";
import { scratchDir } from "@/test/scratch-dir";

// See handoff-frontier.test.ts: the steps are internals; these tests set up
// fixtures with them rather than asserting on the module's interface.
const { aliasCandidatePairs, emptyHandoffFrontier, planFlowLane, seedImportFrontier } =
  _frontierInternals;
import { handoffFrontierPath } from "@/lib/wiki/store/layout";
import type { PlanningSlice } from "./planning-slices";
import type { ScoutResult } from "./scout-schema";
import { createFakeAgent } from "@/test/agents";

const fence = (o: unknown) => "```json\n" + JSON.stringify(o) + "\n```";

const slice = (over: Partial<PlanningSlice> & { id: string }): PlanningSlice => ({
  kind: "area",
  seedGaps: [],
  contextFiles: [],
  edges: [],
  areaIds: [],
  areaTitles: [],
  nearbyPages: [],
  priority: { uniqueGaps: 0, degree: 0, areaCount: 1 },
  ...over,
});

const scoutResult = (over: Partial<ScoutResult> & { sliceId: string }): ScoutResult => ({
  kind: "area",
  areaIds: [],
  areaTitles: [],
  nearbyPages: [],
  evidenceHash: "",
  candidates: [],
  handoffs: [],
  ...over,
});

let wikiDir: string;
let cwd: string;

beforeEach(async () => {
  wikiDir = await scratchDir("codewiki-frontier-int-");
  cwd = await scratchDir("codewiki-frontier-src-");
});

afterEach(async () => {
  await rm(wikiDir, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});

const seedFile = async (path: string, content: string) => {
  await mkdir(dirname(join(cwd, path)), { recursive: true });
  await writeFile(join(cwd, path), content, "utf8");
};

describe("updateFrontierAfterScouts", () => {
  it("spends no Agent call when there are no alias pairs", async () => {
    const agent = createFakeAgent({ respond: [] }); // throws if invoked
    await updateFrontierAfterScouts({
      wikiDir,
      cwd,
      scouts: [
        scoutResult({
          sliceId: "area:ui",
          handoffs: [{ direction: "consume", kind: "http", key: "POST /api/orders" }],
        }),
      ],
      slices: [slice({ id: "area:ui", seedGaps: [] })],
      agent,
    });
    expect(agent.calls).toHaveLength(0);
    expect((await readHandoffFrontier(wikiDir)).entries).toHaveLength(1);
  });

  it("leaves the previous frontier untouched when cancelled — truthful and resumable", async () => {
    const before = emptyHandoffFrontier();
    await writeHandoffFrontier(wikiDir, before, "2026-07-31T00:00:00.000Z");
    const raw = await readFile(handoffFrontierPath(wikiDir), "utf8");
    const controller = new AbortController();
    controller.abort();
    await updateFrontierAfterScouts({
      wikiDir,
      cwd,
      scouts: [
        scoutResult({
          sliceId: "area:ui",
          handoffs: [{ direction: "emit", kind: "http", key: "POST /cancelled" }],
        }),
      ],
      slices: [],
      agent: createFakeAgent({ respond: [] }),
      signal: controller.signal,
    });
    expect(await readFile(handoffFrontierPath(wikiDir), "utf8")).toBe(raw);
  });

  it("resolves evidence-backed alias pairs with one bounded no-tools call", async () => {
    // Seed two near-miss keys from different slices, opposite directions.
    const frontier = emptyHandoffFrontier();
    await writeHandoffFrontier(wikiDir, frontier);
    const agent = createFakeAgent({
      respond: fence({ matches: [{ pair: 0, same: true }] }),
    });
    await updateFrontierAfterScouts({
      wikiDir,
      cwd,
      scouts: [
        scoutResult({
          sliceId: "area:api",
          handoffs: [{ direction: "emit", kind: "http", key: "POST /api/login" }],
        }),
        scoutResult({
          sliceId: "area:ui",
          handoffs: [{ direction: "consume", kind: "http", key: "POST /api/login/submit" }],
        }),
      ],
      slices: [],
      agent,
    });
    expect(agent.calls).toHaveLength(1);
    expect(agent.calls[0].opts.repositoryAccess).toEqual({ mode: "none" });
    expect(agent.calls[0].opts.attribution).toEqual({ stage: "frontier" });
    const persisted = await readHandoffFrontier(wikiDir);
    expect(persisted.entries.every((e) => e.state === "matched")).toBe(true);
  });

  it("treats a failed alias comparison as no matches, never as a run failure", async () => {
    const agent = createFakeAgent({ respond: { stdout: "", stderr: "boom", code: 1 } });
    await updateFrontierAfterScouts({
      wikiDir,
      cwd,
      scouts: [
        scoutResult({
          sliceId: "area:api",
          handoffs: [{ direction: "emit", kind: "http", key: "POST /api/login" }],
        }),
        scoutResult({
          sliceId: "area:ui",
          handoffs: [{ direction: "consume", kind: "http", key: "POST /api/login/submit" }],
        }),
      ],
      slices: [],
      agent,
    });
    const persisted = await readHandoffFrontier(wikiDir);
    expect(persisted.entries.every((e) => e.state === "unmatched")).toBe(true);
  });
});

describe("resolveFrontierAliases prompt", () => {
  it("carries keys and evidence only — no prompts, completions, or source bodies", () => {
    const frontier = emptyHandoffFrontier();
    seedImportFrontier({
      frontier,
      runId: "run-1",
      hashOf: () => "h",
      slices: [],
    });
    const prompt = buildAliasPrompt({
      pairs: [
        {
          a: {
            id: "frontier-entry:a",
            kind: "http",
            key: "POST /api/login",
            direction: "emit",
            sourceSliceId: "area:api",
            sourceAreaIds: ["api"],
            citedPaths: ["api/login.ts"],
            evidenceFingerprint: "f",
            counterpartCandidates: [],
            state: "unmatched",
            lastObservedRun: "run-1",
            observedRuns: 0,
          },
          b: {
            id: "frontier-entry:b",
            kind: "http",
            key: "POST /api/login/submit",
            direction: "consume",
            sourceSliceId: "area:ui",
            sourceAreaIds: ["ui"],
            citedPaths: ["ui/login-form.tsx"],
            evidenceFingerprint: "f",
            counterpartCandidates: [],
            state: "unmatched",
            lastObservedRun: "run-1",
            observedRuns: 0,
          },
        },
      ],
    });
    expect(prompt).toContain("POST /api/login");
    expect(prompt).toContain("api/login.ts");
    expect(prompt).toContain("When unsure, answer false");
  });

  it("rejects out-of-range pair indexes from the model", async () => {
    const frontier = emptyHandoffFrontier();
    const pairs = (() => {
      // Build one legitimate pair through the public path.
      const f = frontier;
      f.entries.push(
        {
          id: "frontier-entry:a",
          kind: "http",
          key: "POST /api/login",
          direction: "emit",
          sourceSliceId: "area:api",
          sourceAreaIds: [],
          citedPaths: [],
          evidenceFingerprint: "f",
          counterpartCandidates: [],
          state: "unmatched",
          lastObservedRun: "r",
          observedRuns: 0,
        },
        {
          id: "frontier-entry:b",
          kind: "http",
          key: "POST /api/login/submit",
          direction: "consume",
          sourceSliceId: "area:ui",
          sourceAreaIds: [],
          citedPaths: [],
          evidenceFingerprint: "f",
          counterpartCandidates: [],
          state: "unmatched",
          lastObservedRun: "r",
          observedRuns: 0,
        },
      );
      return aliasCandidatePairs(f);
    })();
    const agent = createFakeAgent({
      respond: [
        fence({ matches: [{ pair: 99, same: true }] }), // invented index → retry
        fence({ matches: [{ pair: 0, same: false }] }),
      ],
    });
    const confirmed = await resolveFrontierAliases({ cwd: "/repo/under/planning", pairs, agent });
    expect(confirmed).toEqual([]);
    expect(agent.calls).toHaveLength(2);
    // The no-tools comparison still spawns in the repository, never the server's own cwd.
    expect(agent.calls.map((call) => call.opts.cwd)).toEqual(["/repo/under/planning", "/repo/under/planning"]);
  });
});

describe("progressive Flow discovery across batches (integration)", () => {
  it("closes a UI → route → service → persistence workflow discovered over three batches with restarts", async () => {
    await seedFile("ui/orders-form.tsx", "fetch('/api/orders')");
    await seedFile("api/orders-route.ts", "handler");
    await seedFile("services/orders-service.ts", "service");
    await seedFile("db/orders-store.ts", "store");

    const uiSlice = slice({
      id: "area:ui/orders",
      seedGaps: ["ui/orders-form.tsx"],
      areaIds: ["ui"],
    });
    const apiSlice = slice({
      id: "area:api/orders",
      seedGaps: ["api/orders-route.ts", "services/orders-service.ts"],
      areaIds: ["api"],
    });
    const dbSlice = slice({
      id: "area:db/orders",
      seedGaps: ["db/orders-store.ts"],
      areaIds: ["db"],
    });
    const noAgent = createFakeAgent({ respond: [] }); // no aliases → never called

    /* Batch 1: only the UI side is scouted; its handoff waits unmatched. */
    await updateFrontierAfterScouts({
      wikiDir,
      cwd,
      scouts: [
        scoutResult({
          sliceId: uiSlice.id,
          areaIds: ["ui"],
          handoffs: [{ direction: "consume", kind: "http", key: "POST /api/orders" }],
        }),
      ],
      slices: [uiSlice],
      agent: noAgent,
    });
    let frontier = await readHandoffFrontier(wikiDir); // restart 1
    expect(frontier.entries.map((e) => e.state)).toEqual(["unmatched"]);

    /* Batch 2 (after restart): the API side emits the same endpoint and hands
       off to persistence via a queue that stays unmatched for now. */
    await updateFrontierAfterScouts({
      wikiDir,
      cwd,
      scouts: [
        scoutResult({
          sliceId: apiSlice.id,
          areaIds: ["api"],
          handoffs: [
            { direction: "emit", kind: "http", key: "post /api/orders" },
            { direction: "emit", kind: "queue", key: "orders.persist" },
          ],
        }),
      ],
      slices: [apiSlice],
      agent: noAgent,
    });
    frontier = await readHandoffFrontier(wikiDir); // restart 2
    const httpStates = frontier.entries.filter((e) => e.kind === "http").map((e) => e.state);
    expect(httpStates).toEqual(["matched", "matched"]);
    expect(frontier.entries.find((e) => e.kind === "queue")?.state).toBe("unmatched");

    /* Batch 3 (after restart): persistence consumes the queue — the workflow
       closes end to end. */
    await updateFrontierAfterScouts({
      wikiDir,
      cwd,
      scouts: [
        scoutResult({
          sliceId: dbSlice.id,
          areaIds: ["db"],
          handoffs: [{ direction: "consume", kind: "queue", key: "orders.persist" }],
        }),
      ],
      slices: [dbSlice],
      agent: noAgent,
    });
    frontier = await readHandoffFrontier(wikiDir); // restart 3
    expect(frontier.entries.every((e) => e.state === "matched")).toBe(true);

    /* Next preparation: the flow lane proposes stable boundary slices for
       review — the frontier itself created no Page and no proposal. */
    const liveGaps = new Set([
      "ui/orders-form.tsx",
      "api/orders-route.ts",
      "services/orders-service.ts",
      "db/orders-store.ts",
    ]);
    const plan = planFlowLane({
      frontier,
      slices: [uiSlice, apiSlice, dbSlice],
      edges: [],
      liveGaps,
      budget: 2,
    });
    expect(plan.flowSlices).toHaveLength(2); // one per closed endpoint group
    for (const boundary of plan.flowSlices) {
      expect(boundary.kind).toBe("boundary");
      expect(boundary.id).toMatch(/^frontier:/);
    }
    // The http boundary spans the UI and API sides' evidence.
    const httpBoundary = plan.flowSlices.find((s) => s.id.startsWith("frontier:http:"))!;
    expect(httpBoundary.seedGaps).toContain("ui/orders-form.tsx");
    expect(httpBoundary.seedGaps).toContain("api/orders-route.ts");

    /* The proposing run completes → groups become proposed; replanning does
       not enqueue them again (duplicate suppression). */
    await updateFrontierAfterScouts({
      wikiDir,
      cwd,
      scouts: [],
      slices: plan.flowSlices,
      agent: noAgent,
    });
    frontier = await readHandoffFrontier(wikiDir);
    expect(frontier.entries.every((e) => e.state === "proposed")).toBe(true);
    const replanned = planFlowLane({
      frontier,
      slices: [uiSlice, apiSlice, dbSlice],
      edges: [],
      liveGaps,
      budget: 2,
    });
    expect(replanned.flowSlices).toHaveLength(0);
  });

  it("marks only touched evidence stale when a source file changes", async () => {
    await seedFile("ui/a.tsx", "one");
    await seedFile("api/b.ts", "two");
    const uiSlice = slice({ id: "area:ui", seedGaps: ["ui/a.tsx"] });
    const apiSlice = slice({ id: "area:api", seedGaps: ["api/b.ts"] });
    const noAgent = createFakeAgent({ respond: [] });
    await updateFrontierAfterScouts({
      wikiDir,
      cwd,
      scouts: [
        scoutResult({
          sliceId: uiSlice.id,
          handoffs: [{ direction: "consume", kind: "http", key: "POST /a" }],
        }),
        scoutResult({
          sliceId: apiSlice.id,
          handoffs: [{ direction: "emit", kind: "event", key: "b.changed" }],
        }),
      ],
      slices: [uiSlice, apiSlice],
      agent: noAgent,
    });

    await seedFile("ui/a.tsx", "EDITED");
    const frontier = await readHandoffFrontier(wikiDir);
    const { markStaleEvidence } = _frontierInternals;
    const { hashSliceFiles } = await import("./scout-cache");
    const hashes = await hashSliceFiles(["ui/a.tsx", "api/b.ts"], (p) =>
      readFile(join(cwd, p), "utf8"),
    );
    markStaleEvidence(frontier, (p) => hashes[p] ?? "∅");
    const stateBySlice = new Map(frontier.entries.map((e) => [e.sourceSliceId, e.state]));
    expect(stateBySlice.get("area:ui")).toBe("stale");
    expect(stateBySlice.get("area:api")).toBe("unmatched");
  });
});
