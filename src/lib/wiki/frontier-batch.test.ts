/**
 * The Handoff-frontier batch operations (COD-168) — tested through the
 * interface, because the interface is what the ordering invariant lives in.
 *
 * `handoff-frontier.test.ts` covers each step in isolation. What it cannot
 * cover is the *sequence*: before COD-168 the eight steps were open-coded in
 * `planning-ops`, so nothing anywhere asserted that staling must precede aging
 * or that seeding must follow both. These tests pin those constraints by their
 * observable consequences, so a reordering fails here rather than silently
 * corrupting a frontier weeks later.
 */

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  _frontierInternals,
  completeFrontierBatch,
  MAX_UNMATCHED_OBSERVATIONS,
  newBatchRunId,
  prepareFrontierBatch,
  readHandoffFrontier,
  writeHandoffFrontier,
  type FrontierEntry,
  type FrontierState,
} from "./handoff-frontier";
import { scratchDir } from "@/test/scratch-dir";

// Fixture construction only — the assertions all go through the two
// operations, which are the module's interface.
const { emptyHandoffFrontier, frontierEntryId, frontierFingerprint } = _frontierInternals;
import { contentHash } from "@/lib/drift/hash";
import type { PlanningSlice } from "./planning-slices";
import type { ScoutResult } from "./scout-schema";

/* The repository, as a map — injected through `readSource` so a test can edit
   a cited file by editing an entry. */
let sources: Map<string, string>;
const readSource = async (path: string) => sources.get(path) ?? "";
/** Mirrors the operation's own fingerprinting, so a fixture can be built
 *  "already fresh" against the current sources on purpose. */
const hashOfNow = (path: string) => contentHash(sources.get(path) ?? "");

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

/** The two slices that observe opposite ends of one import edge. */
const EDGE = { from: "ui/a.ts", to: "api/b.ts", weight: 1 };
const uiSlice = slice({
  id: "area:ui",
  seedGaps: ["ui/a.ts"],
  areaIds: ["UI"],
  frontierEdges: [EDGE],
});
const apiSlice = slice({
  id: "area:api",
  seedGaps: ["api/b.ts"],
  areaIds: ["API"],
  frontierEdges: [EDGE],
});

/** An import entry as the seeder would have written it. */
function importEntry(over: {
  sourceSliceId: string;
  direction: "emit" | "consume";
  state: FrontierState;
  observedRuns?: number;
  matchGroup?: string;
  /** Fingerprint over these paths as they read *right now* unless overridden. */
  fingerprintOf?: string;
}): FrontierEntry {
  const key = `${EDGE.from} -> ${EDGE.to}`;
  const citedPaths = [EDGE.from, EDGE.to].sort();
  return {
    id: frontierEntryId({
      kind: "import",
      key,
      direction: over.direction,
      sourceSliceId: over.sourceSliceId,
    }),
    kind: "import",
    key,
    direction: over.direction,
    sourceSliceId: over.sourceSliceId,
    sourceAreaIds: [over.sourceSliceId === "area:ui" ? "UI" : "API"],
    citedPaths,
    evidenceFingerprint:
      over.fingerprintOf ?? frontierFingerprint(citedPaths, hashOfNow),
    counterpartCandidates: [],
    state: over.state,
    lastObservedRun: "run-earlier",
    observedRuns: over.observedRuns ?? 0,
    ...(over.matchGroup ? { matchGroup: over.matchGroup } : {}),
  };
}

describe("prepareFrontierBatch — the step order it owns (COD-168)", () => {
  let cwd: string;
  let wikiDir: string;

  beforeEach(async () => {
    cwd = await scratchDir("frontier-batch-");
    wikiDir = join(cwd, ".codewiki");
    sources = new Map([
      ["ui/a.ts", "export const a = 1;"],
      ["api/b.ts", "export const b = 2;"],
    ]);
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  async function storeFrontier(entries: FrontierEntry[]) {
    const frontier = emptyHandoffFrontier();
    frontier.entries = entries;
    await writeHandoffFrontier(wikiDir, frontier);
  }

  async function prepare(
    slices: PlanningSlice[] = [uiSlice, apiSlice],
    scope: "batch" | "area" = "batch",
  ) {
    return prepareFrontierBatch({
      wikiDir,
      cwd,
      runId: newBatchRunId(1),
      scope,
      slices,
      edges: [EDGE],
      liveGaps: new Set(["ui/a.ts", "api/b.ts"]),
      scoutBudget: 8,
      readSource,
    });
  }

  it("does not charge an observed run to evidence it just found stale", async () => {
    // stale-before-age. The entry is unmatched and its cited evidence changed;
    // aging first would spend one of its 12 observations on evidence this very
    // run invalidated — the double-count ADR-0046's lifecycle forbids.
    await storeFrontier([
      importEntry({ sourceSliceId: "area:ui", direction: "emit", state: "unmatched", observedRuns: 5 }),
    ]);
    sources.set("ui/a.ts", "export const a = 999;");

    // No slice re-seeds this edge, so nothing revives the entry.
    await prepare([slice({ id: "area:ui", seedGaps: ["ui/a.ts"], areaIds: ["UI"] })]);

    const entry = (await readHandoffFrontier(wikiDir)).entries[0];
    expect(entry.state).toBe("stale");
    expect(entry.observedRuns).toBe(5);
  });

  it("cannot exhaust an entry on the run that staled it", async () => {
    // The same invariant at the boundary that actually costs something: one
    // observation short of exhaustion, with changed evidence.
    await storeFrontier([
      importEntry({
        sourceSliceId: "area:ui",
        direction: "emit",
        state: "unmatched",
        observedRuns: MAX_UNMATCHED_OBSERVATIONS,
      }),
    ]);
    sources.set("ui/a.ts", "export const a = 999;");

    await prepare([slice({ id: "area:ui", seedGaps: ["ui/a.ts"], areaIds: ["UI"] })]);

    const entry = (await readHandoffFrontier(wikiDir)).entries[0];
    expect(entry.state).toBe("stale");
    expect(entry.state).not.toBe("exhausted");
  });

  it("revives stale evidence with its observation count reset, not pre-charged", async () => {
    // age-before-seed. A stale entry re-observed this run is revived by the
    // seeder with observedRuns 0; aging after seeding would immediately charge
    // it for the very run that revived it.
    await storeFrontier([
      importEntry({
        sourceSliceId: "area:ui",
        direction: "emit",
        state: "stale",
        observedRuns: 7,
      }),
    ]);

    await prepare([uiSlice]);

    const entry = (await readHandoffFrontier(wikiDir)).entries[0];
    expect(entry.state).toBe("unmatched");
    expect(entry.observedRuns).toBe(0);
  });

  it("re-seeding changed evidence does not preserve a match built on the old evidence", async () => {
    // stale-before-seed. Seeding refreshes fingerprints; if it ran first the
    // staleness check would compare current-against-current, see nothing, and
    // the match group would survive on evidence that changed underneath it.
    // Staling first dissolves the group — the pair may re-form this run, but
    // only by being re-observed, and with its observation count reset.
    const group = "frontier:import:whatever";
    await storeFrontier([
      importEntry({
        sourceSliceId: "area:ui",
        direction: "emit",
        state: "matched",
        matchGroup: group,
        observedRuns: 4,
      }),
      importEntry({
        sourceSliceId: "area:api",
        direction: "consume",
        state: "matched",
        matchGroup: group,
        observedRuns: 4,
      }),
    ]);
    sources.set("ui/a.ts", "export const a = 999;");

    await prepare();

    const entries = (await readHandoffFrontier(wikiDir)).entries;
    // The stale group key is gone: whatever group they carry now was minted
    // this run by matching, not inherited from the invalidated evidence.
    expect(entries.every((entry) => entry.matchGroup !== group)).toBe(true);
    expect(entries.every((entry) => entry.observedRuns === 0)).toBe(true);
  });

  it("matches evidence seeded in the same run rather than deferring a batch", async () => {
    // match-after-seed. Both ends observed for the first time this run must
    // join now; matching before seeding would postpone every new workflow.
    await storeFrontier([]);

    const flow = await prepare();

    const entries = (await readHandoffFrontier(wikiDir)).entries;
    expect(entries).toHaveLength(2);
    expect(entries.every((entry) => entry.state === "matched")).toBe(true);
    expect(flow.flowSlices.length).toBeGreaterThan(0);
  });

  it("re-homes an entry whose slice vanished instead of staling it", async () => {
    // reconcile-before-stale. The slice id is gone but a live slice owns the
    // cited path, so the entry belongs to that slice now — not to the bin.
    await storeFrontier([
      importEntry({ sourceSliceId: "area:gone", direction: "emit", state: "unmatched" }),
    ]);

    await prepare();

    const rehomed = (await readHandoffFrontier(wikiDir)).entries.find(
      (entry) => entry.sourceSliceId === "area:ui",
    );
    expect(rehomed).toBeDefined();
    expect(rehomed!.state).not.toBe("stale");
  });

  it("degrades to breadth-only planning instead of failing the run", async () => {
    // ADR-0046's fail-open posture, now owned by the operation rather than by
    // every caller remembering a try/catch.
    const flow = await prepareFrontierBatch({
      wikiDir,
      cwd,
      runId: newBatchRunId(1),
      scope: "batch",
      slices: [uiSlice],
      edges: [EDGE],
      liveGaps: new Set(["ui/a.ts"]),
      scoutBudget: 8,
      readSource: async () => {
        throw new Error("unreadable repository");
      },
    });
    expect(flow).toEqual({ flowSlices: [], pendingFlowSliceIds: [] });
  });

  it("gives an Area-scoped plan no flow lane, and does not touch the frontier", async () => {
    // ADR-0046: injecting cross-Area workflow work into an explicit
    // single-Area intent would violate the scope the user asked for. Owning
    // the exclusion here also means an Area run cannot age, seed, or prune
    // evidence that belongs to the batch lane's lifecycle.
    await storeFrontier([
      importEntry({
        sourceSliceId: "area:ui",
        direction: "emit",
        state: "unmatched",
        observedRuns: 3,
      }),
    ]);

    const flow = await prepare([uiSlice, apiSlice], "area");

    expect(flow).toEqual({ flowSlices: [], pendingFlowSliceIds: [] });
    const entries = (await readHandoffFrontier(wikiDir)).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0].observedRuns).toBe(3);
    expect(entries[0].lastObservedRun).toBe("run-earlier");
  });
});

describe("one batch is one observed run (COD-168)", () => {
  let cwd: string;
  let wikiDir: string;

  beforeEach(async () => {
    cwd = await scratchDir("frontier-run-id-");
    wikiDir = join(cwd, ".codewiki");
    sources = new Map([
      ["ui/a.ts", "export const a = 1;"],
      ["api/b.ts", "export const b = 2;"],
    ]);
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("stamps preparation and completion with the same run identity", async () => {
    // Preparation and completion each used to mint `run-<Date.now()>`, so one
    // batch left two different observations in the store.
    const runId = newBatchRunId(4242);

    await prepareFrontierBatch({
      wikiDir,
      cwd,
      runId,
      scope: "batch",
      slices: [uiSlice, apiSlice],
      edges: [EDGE],
      liveGaps: new Set(["ui/a.ts", "api/b.ts"]),
      scoutBudget: 8,
      readSource,
    });

    const scout: ScoutResult = {
      sliceId: "area:ui",
      areaIds: ["UI"],
      handoffs: [{ kind: "http", key: "POST /api/orders", direction: "emit" }],
      proposals: [],
    } as unknown as ScoutResult;

    await completeFrontierBatch({
      wikiDir,
      cwd,
      runId,
      scouts: [scout],
      slices: [uiSlice, apiSlice],
      resolveAliases: async () => [],
      readSource,
    });

    const runs = new Set(
      (await readHandoffFrontier(wikiDir)).entries.map((entry) => entry.lastObservedRun),
    );
    expect([...runs]).toEqual([runId]);
  });

  it("keeps both folds when the foreground and speculative lanes complete at once", async () => {
    // ADR-0036: Scout-ahead folds its Handoffs while the batch runs. Each fold
    // is a read-modify-write of the whole file, so one taken from a snapshot
    // read before the other's write would erase it.
    const handoffScout = (sliceId: string, key: string): ScoutResult =>
      ({
        sliceId,
        areaIds: [],
        handoffs: [{ kind: "http", key, direction: "emit" }],
        proposals: [],
      }) as unknown as ScoutResult;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const slow = completeFrontierBatch({
      wikiDir,
      cwd,
      runId: newBatchRunId(1),
      scouts: [handoffScout("area:ui", "POST /api/orders")],
      slices: [uiSlice],
      resolveAliases: async () => [],
      readSource: async (path) => {
        await gate;
        return readSource(path);
      },
    });
    await completeFrontierBatch({
      wikiDir,
      cwd,
      runId: newBatchRunId(2),
      scouts: [handoffScout("area:api", "GET /api/users")],
      slices: [apiSlice],
      resolveAliases: async () => [],
      readSource,
    });
    release();
    await slow;

    const keys = (await readHandoffFrontier(wikiDir)).entries.map((entry) => entry.key).sort();
    expect(keys).toEqual(["GET /api/users", "POST /api/orders"]);
  });

  it("persists nothing when the run was cancelled", async () => {
    await writeHandoffFrontier(wikiDir, emptyHandoffFrontier());
    const controller = new AbortController();
    controller.abort();

    await completeFrontierBatch({
      wikiDir,
      cwd,
      runId: newBatchRunId(1),
      scouts: [],
      slices: [uiSlice],
      resolveAliases: async () => [],
      signal: controller.signal,
      readSource,
    });

    expect((await readHandoffFrontier(wikiDir)).entries).toEqual([]);
  });
});
