import { rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _frontierInternals,
  MAX_ALIAS_PAIRS_PER_RUN,
  MAX_FRONTIER_ENTRIES,
  MAX_UNMATCHED_OBSERVATIONS,
  newBatchRunId,
  prepareFrontierBatch,
  readHandoffFrontier,
  writeHandoffFrontier,
  type FrontierEntry,
  type HandoffFrontier,
} from "./handoff-frontier";
import { type PlanningSlice } from "./planning-slices";
import { MAX_SLICE_AREAS, MAX_SLICE_TARGETS } from "./planning-contract";
import { ScoutResultSchema } from "./scout-schema";
import { scratchDir } from "@/test/scratch-dir";
import type { ScoutResult } from "./scout-schema";

// Per-step unit tests reach past the module's interface deliberately — the
// public surface is prepareFrontierBatch/completeFrontierBatch (COD-168), and
// the orderings *between* these steps are tested through those operations in
// frontier-batch.test.ts.
const {
  ageFrontier,
  aliasCandidatePairs,
  applyAliasMatches,
  emptyHandoffFrontier,
  flowLaneBudget,
  frontierEntryId,
  markProposedGroups,
  markStaleEvidence,
  matchExactFrontier,
  normalizeFrontierKey,
  planFlowLane,
  pruneFrontier,
  reconcileFrontierSlices,
  recordScoutHandoffs,
  seedImportFrontier,
} = _frontierInternals;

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

/** Deterministic content hashes; mutate the map to simulate edits/deletes. */
const hasher = (hashes: Record<string, string>) => (path: string) =>
  hashes[path] ?? "∅";

describe("normalizeFrontierKey", () => {
  it("collapses whitespace and upper-cases HTTP verbs only", () => {
    expect(normalizeFrontierKey("http", "  post   /api/login ")).toBe("POST /api/login");
    expect(normalizeFrontierKey("event", "  User  Created ")).toBe("User Created");
  });
});

describe("observation and exact matching", () => {
  it("matches an import edge observed from both sides in different batches", () => {
    const frontier = emptyHandoffFrontier();
    const hashOf = hasher({ "ui/a.ts": "h1", "api/b.ts": "h2" });
    // Batch 1: only the UI slice exists; its frontier edge leaves the slice.
    seedImportFrontier({
      frontier,
      runId: "run-1",
      hashOf,
      slices: [
        slice({
          id: "area:ui/a",
          seedGaps: ["ui/a.ts"],
          areaIds: ["ui"],
          frontierEdges: [{ from: "ui/a.ts", to: "api/b.ts", weight: 1 }],
        }),
      ],
    });
    matchExactFrontier(frontier);
    expect(frontier.entries).toHaveLength(1);
    expect(frontier.entries[0].state).toBe("unmatched");

    // Batch 2: the API side appears — same edge, consuming direction.
    seedImportFrontier({
      frontier,
      runId: "run-2",
      hashOf,
      slices: [
        slice({
          id: "area:api/b",
          seedGaps: ["api/b.ts"],
          areaIds: ["api"],
          frontierEdges: [{ from: "ui/a.ts", to: "api/b.ts", weight: 1 }],
        }),
      ],
    });
    matchExactFrontier(frontier);
    expect(frontier.entries).toHaveLength(2);
    expect(frontier.entries.map((e) => e.state)).toEqual(["matched", "matched"]);
    expect(frontier.entries[0].matchGroup).toBe(frontier.entries[1].matchGroup);
  });

  it("suppresses duplicates: re-observing an edge updates, never re-adds", () => {
    const frontier = emptyHandoffFrontier();
    const hashOf = hasher({ "ui/a.ts": "h1" });
    const scouts = [
      scoutResult({
        sliceId: "area:ui/a",
        areaIds: ["ui"],
        handoffs: [{ direction: "consume", kind: "http", key: "POST /api/orders" }],
      }),
    ];
    const slicesById = new Map([
      ["area:ui/a", slice({ id: "area:ui/a", seedGaps: ["ui/a.ts"] })],
    ]);
    recordScoutHandoffs({ frontier, runId: "run-1", hashOf, scouts, slicesById });
    recordScoutHandoffs({ frontier, runId: "run-2", hashOf, scouts, slicesById });
    expect(frontier.entries).toHaveLength(1);
    expect(frontier.entries[0].lastObservedRun).toBe("run-2");
  });

  it("requires opposite directions from different slices for an exact match", () => {
    const frontier = emptyHandoffFrontier();
    const hashOf = hasher({});
    recordScoutHandoffs({
      frontier,
      runId: "run-1",
      hashOf,
      scouts: [
        scoutResult({
          sliceId: "area:a",
          handoffs: [
            { direction: "emit", kind: "event", key: "user.created" },
            { direction: "consume", kind: "event", key: "user.created" },
          ],
        }),
      ],
      slicesById: new Map(),
    });
    matchExactFrontier(frontier);
    // Same slice talking to itself never matches.
    expect(frontier.entries.every((e) => e.state === "unmatched")).toBe(true);
  });
});

describe("alias candidates", () => {
  const entry = (over: Partial<FrontierEntry>): FrontierEntry => ({
    id: over.id ?? frontierEntryId({
      kind: over.kind ?? "http",
      key: over.key ?? "k",
      direction: over.direction ?? "emit",
      sourceSliceId: over.sourceSliceId ?? "area:x",
    }),
    kind: "http",
    key: "k",
    direction: "emit",
    sourceSliceId: "area:x",
    sourceAreaIds: [],
    citedPaths: [],
    evidenceFingerprint: "f",
    counterpartCandidates: [],
    state: "unmatched",
    lastObservedRun: "run-1",
    observedRuns: 0,
    ...over,
  });

  it("pairs only evidence-backed near-keys with opposite directions", () => {
    const frontier: HandoffFrontier = {
      ...emptyHandoffFrontier(),
      entries: [
        entry({ key: "POST /api/login", direction: "emit", sourceSliceId: "area:api" }),
        entry({ key: "POST /api/login/submit", direction: "consume", sourceSliceId: "area:ui" }),
        entry({ key: "orders.enqueue", kind: "queue", direction: "consume", sourceSliceId: "area:jobs" }),
      ],
    };
    const pairs = aliasCandidatePairs(frontier);
    expect(pairs).toHaveLength(1);
    expect([pairs[0].a.key, pairs[0].b.key].sort()).toEqual([
      "POST /api/login",
      "POST /api/login/submit",
    ]);
  });

  it("never pairs import entries and never exceeds the per-run cap", () => {
    const entries: FrontierEntry[] = [];
    for (let i = 0; i < 30; i++) {
      entries.push(
        entry({
          key: `shared token path ${i}`,
          direction: i % 2 ? "emit" : "consume",
          sourceSliceId: `area:${i}`,
        }),
      );
    }
    entries.push(
      entry({ kind: "import", key: "a.ts -> b.ts", direction: "emit", sourceSliceId: "area:x" }),
      entry({ kind: "import", key: "a.ts -> c.ts", direction: "consume", sourceSliceId: "area:y" }),
    );
    const pairs = aliasCandidatePairs({ ...emptyHandoffFrontier(), entries });
    expect(pairs.length).toBeLessThanOrEqual(MAX_ALIAS_PAIRS_PER_RUN);
    expect(pairs.every((p) => p.a.kind !== "import")).toBe(true);
  });

  it("applies confirmed aliases with an order-independent match group", () => {
    const a = entry({ key: "POST /api/login", direction: "emit", sourceSliceId: "area:api" });
    const b = entry({ key: "POST /api/login/submit", direction: "consume", sourceSliceId: "area:ui" });
    const one: HandoffFrontier = { ...emptyHandoffFrontier(), entries: [a, b] };
    applyAliasMatches(one, [{ aId: a.id, bId: b.id }]);
    const two: HandoffFrontier = {
      ...emptyHandoffFrontier(),
      entries: [
        { ...a, state: "unmatched", matchGroup: undefined },
        { ...b, state: "unmatched", matchGroup: undefined },
      ],
    };
    applyAliasMatches(two, [{ aId: b.id, bId: a.id }]);
    expect(one.entries[0].matchGroup).toBe(two.entries[0].matchGroup);
    expect(one.entries.every((e) => e.state === "matched")).toBe(true);
  });
});

describe("staleness, reconciliation, aging, pruning", () => {
  it("marks only entries whose own evidence changed", () => {
    const frontier = emptyHandoffFrontier();
    const hashes: Record<string, string> = { "a.ts": "h1", "b.ts": "h2" };
    seedImportFrontier({
      frontier,
      runId: "run-1",
      hashOf: hasher(hashes),
      slices: [
        slice({ id: "s1", seedGaps: ["a.ts"], frontierEdges: [{ from: "a.ts", to: "x.ts", weight: 1 }] }),
        slice({ id: "s2", seedGaps: ["b.ts"], frontierEdges: [{ from: "b.ts", to: "y.ts", weight: 1 }] }),
      ],
    });
    hashes["a.ts"] = "CHANGED";
    markStaleEvidence(frontier, hasher(hashes));
    const byId = new Map(frontier.entries.map((e) => [e.sourceSliceId, e.state]));
    expect(byId.get("s1")).toBe("stale");
    expect(byId.get("s2")).toBe("unmatched");
  });

  it("atomically dissolves a matched group when either side becomes stale", () => {
    const frontier = emptyHandoffFrontier();
    const hashes: Record<string, string> = { "a.ts": "h1", "b.ts": "h2" };
    const slices = [
      slice({ id: "s1", seedGaps: ["a.ts"] }),
      slice({ id: "s2", seedGaps: ["b.ts"] }),
    ];
    recordScoutHandoffs({
      frontier,
      runId: "run-1",
      hashOf: hasher(hashes),
      scouts: [
        scoutResult({
          sliceId: "s1",
          handoffs: [{ direction: "emit", kind: "http", key: "POST /x" }],
        }),
        scoutResult({
          sliceId: "s2",
          handoffs: [{ direction: "consume", kind: "http", key: "POST /x" }],
        }),
      ],
      slicesById: new Map(slices.map((item) => [item.id, item])),
    });
    matchExactFrontier(frontier);

    hashes["a.ts"] = "changed";
    markStaleEvidence(frontier, hasher(hashes));

    expect(frontier.entries.map((entry) => entry.state).sort()).toEqual([
      "stale",
      "unmatched",
    ]);
    expect(
      planFlowLane({
        frontier,
        slices,
        edges: [],
        liveGaps: new Set(["a.ts", "b.ts"]),
        budget: 1,
      }).flowSlices,
    ).toEqual([]);
  });

  it("remaps a vanished slice id via cited-path ownership, else stales it", () => {
    const frontier = emptyHandoffFrontier();
    const hashOf = hasher({ "a.ts": "h1", "z.ts": "h9" });
    recordScoutHandoffs({
      frontier,
      runId: "run-1",
      hashOf,
      scouts: [
        scoutResult({
          sliceId: "area:old/a",
          handoffs: [{ direction: "emit", kind: "http", key: "POST /x" }],
        }),
        scoutResult({
          sliceId: "area:gone",
          handoffs: [{ direction: "emit", kind: "event", key: "y" }],
        }),
      ],
      slicesById: new Map([
        ["area:old/a", slice({ id: "area:old/a", seedGaps: ["a.ts"] })],
        ["area:gone", slice({ id: "area:gone", seedGaps: ["z.ts"] })],
      ]),
    });
    // Area split/merge: a.ts now lives in a differently-named micro-slice;
    // z.ts is owned by no current slice.
    reconcileFrontierSlices(frontier, [
      slice({ id: "area:new/a", seedGaps: ["a.ts"], areaIds: ["new"] }),
    ]);
    const remapped = frontier.entries.find((e) => e.citedPaths.includes("a.ts"))!;
    const orphaned = frontier.entries.find((e) => e.citedPaths.includes("z.ts"))!;
    expect(remapped.sourceSliceId).toBe("area:new/a");
    expect(remapped.sourceAreaIds).toEqual(["new"]);
    expect(remapped.state).toBe("unmatched");
    expect(orphaned.state).toBe("stale");
  });

  it("stales an orphaned proposed group after Area churn", () => {
    const frontier = emptyHandoffFrontier();
    const slices = [
      slice({ id: "area:a", seedGaps: ["a.ts"] }),
      slice({ id: "area:b", seedGaps: ["b.ts"] }),
    ];
    recordScoutHandoffs({
      frontier,
      runId: "run-1",
      hashOf: hasher({}),
      scouts: [
        scoutResult({
          sliceId: "area:a",
          handoffs: [{ direction: "emit", kind: "http", key: "POST /x" }],
        }),
        scoutResult({
          sliceId: "area:b",
          handoffs: [{ direction: "consume", kind: "http", key: "POST /x" }],
        }),
      ],
      slicesById: new Map(slices.map((item) => [item.id, item])),
    });
    matchExactFrontier(frontier);
    markProposedGroups(frontier, [frontier.entries[0].matchGroup!]);

    reconcileFrontierSlices(frontier, []);

    expect(frontier.entries.every((entry) => entry.state === "stale")).toBe(true);
    expect(frontier.entries.every((entry) => entry.matchGroup === undefined)).toBe(true);
  });

  it("exhausts long-unmatched entries and revives them on fresh observation", () => {
    const frontier = emptyHandoffFrontier();
    const hashOf = hasher({});
    const observe = () =>
      recordScoutHandoffs({
        frontier,
        runId: "run-x",
        hashOf,
        scouts: [
          scoutResult({
            sliceId: "area:a",
            handoffs: [{ direction: "emit", kind: "http", key: "POST /never-matched" }],
          }),
        ],
        slicesById: new Map(),
      });
    observe();
    for (let i = 0; i <= MAX_UNMATCHED_OBSERVATIONS; i++) ageFrontier(frontier);
    expect(frontier.entries[0].state).toBe("exhausted");
    observe(); // the endpoint is seen again — back in play
    expect(frontier.entries[0].state).toBe("unmatched");
    expect(frontier.entries[0].observedRuns).toBe(0);
  });

  it("prunes beyond the cap, discarding exhausted and stale entries first", () => {
    const frontier = emptyHandoffFrontier();
    for (let i = 0; i < MAX_FRONTIER_ENTRIES + 20; i++) {
      frontier.entries.push({
        id: `frontier-entry:${String(i).padStart(4, "0")}`,
        kind: "event",
        key: `k${i}`,
        direction: "emit",
        sourceSliceId: `area:${i}`,
        sourceAreaIds: [],
        citedPaths: [],
        evidenceFingerprint: "f",
        counterpartCandidates: [],
        state: i < 30 ? "exhausted" : "unmatched",
        lastObservedRun: "run-1",
        observedRuns: 0,
      });
    }
    pruneFrontier(frontier);
    expect(frontier.entries).toHaveLength(MAX_FRONTIER_ENTRIES);
    expect(frontier.entries.filter((e) => e.state === "exhausted")).toHaveLength(10);
  });
});

describe("flow lane", () => {
  const matchedPair = (frontier: HandoffFrontier, citedA: string[], citedB: string[]) => {
    const hashOf = hasher({});
    recordScoutHandoffs({
      frontier,
      runId: "run-1",
      hashOf,
      scouts: [
        scoutResult({
          sliceId: "area:ui",
          areaIds: ["ui"],
          handoffs: [{ direction: "consume", kind: "http", key: "POST /api/orders" }],
        }),
        scoutResult({
          sliceId: "area:api",
          areaIds: ["api"],
          handoffs: [{ direction: "emit", kind: "http", key: "POST /api/orders" }],
        }),
      ],
      slicesById: new Map([
        ["area:ui", slice({ id: "area:ui", seedGaps: citedA })],
        ["area:api", slice({ id: "area:api", seedGaps: citedB })],
      ]),
    });
    matchExactFrontier(frontier);
  };

  it("schedules one stable boundary slice per matched group, preserving evidence", () => {
    const frontier = emptyHandoffFrontier();
    matchedPair(frontier, ["ui/orders.tsx"], ["api/orders.ts"]);
    const plan = planFlowLane({
      frontier,
      slices: [],
      edges: [{ from: "ui/orders.tsx", to: "api/orders.ts", weight: 1 }],
      liveGaps: new Set(["ui/orders.tsx", "api/orders.ts"]),
      budget: 2,
    });
    expect(plan.flowSlices).toHaveLength(1);
    const [boundary] = plan.flowSlices;
    expect(boundary.kind).toBe("boundary");
    expect(boundary.id).toMatch(/^frontier:http:/);
    expect(boundary.seedGaps).toEqual(["api/orders.ts", "ui/orders.tsx"]);
    expect(boundary.areaIds).toEqual(["api", "ui"]);
    // Scheduling alone never marks proposed — only a completed run does.
    expect(frontier.entries.every((e) => e.state === "matched")).toBe(true);
    // Re-planning yields the same stable id (duplicate suppression).
    const again = planFlowLane({
      frontier,
      slices: [],
      edges: [],
      liveGaps: new Set(["ui/orders.tsx", "api/orders.ts"]),
      budget: 2,
    });
    expect(again.flowSlices[0].id).toBe(boundary.id);
  });

  it("keeps frontier-generated boundary slices within the shared target cap", () => {
    const frontier = emptyHandoffFrontier();
    const left = Array.from({ length: 10 }, (_, index) => `ui/f${index}.ts`);
    const right = Array.from({ length: 10 }, (_, index) => `api/f${index}.ts`);
    matchedPair(frontier, left, right);

    const [boundary] = planFlowLane({
      frontier,
      slices: [],
      edges: left.map((file, index) => ({ from: file, to: right[index], weight: 1 })),
      liveGaps: new Set([...left, ...right]),
      budget: 1,
    }).flowSlices;

    expect(boundary.seedGaps.length).toBeLessThanOrEqual(MAX_SLICE_TARGETS);
  });

  it("bounds a workflow group's Area union so its scout result stays schema-valid", () => {
    const frontier = emptyHandoffFrontier();
    const areas = Array.from({ length: MAX_SLICE_AREAS + 2 }, (_, index) => `a${index}`);
    recordScoutHandoffs({
      frontier,
      runId: "run-1",
      hashOf: hasher({}),
      scouts: areas.map((area, index) =>
        scoutResult({
          sliceId: `area:${area}`,
          areaIds: [area],
          handoffs: [
            {
              direction: index % 2 ? "emit" : "consume",
              kind: "event",
              key: "orders.changed",
            },
          ],
        }),
      ),
      slicesById: new Map(
        areas.map((area) => [
          `area:${area}`,
          slice({ id: `area:${area}`, seedGaps: [`${area}/f.ts`] }),
        ]),
      ),
    });
    matchExactFrontier(frontier);
    const [boundary] = planFlowLane({
      frontier,
      slices: [],
      edges: [],
      liveGaps: new Set(areas.map((area) => `${area}/f.ts`)),
      budget: 1,
    }).flowSlices;
    expect(boundary.areaIds).toHaveLength(MAX_SLICE_AREAS);
    expect(boundary.areaTitles).toHaveLength(MAX_SLICE_AREAS);
    expect(() =>
      ScoutResultSchema.parse(
        scoutResult({
          sliceId: boundary.id,
          kind: boundary.kind,
          areaIds: boundary.areaIds,
          areaTitles: boundary.areaTitles,
        }),
      ),
    ).not.toThrow();
  });

  it("pauses budget overflow as pending work instead of failing", () => {
    const frontier = emptyHandoffFrontier();
    matchedPair(frontier, ["ui/orders.tsx"], ["api/orders.ts"]);
    // A second, unrelated matched pair.
    const hashOf = hasher({});
    recordScoutHandoffs({
      frontier,
      runId: "run-2",
      hashOf,
      scouts: [
        scoutResult({
          sliceId: "area:jobs",
          handoffs: [{ direction: "emit", kind: "queue", key: "orders.process" }],
        }),
        scoutResult({
          sliceId: "area:worker",
          handoffs: [{ direction: "consume", kind: "queue", key: "orders.process" }],
        }),
      ],
      slicesById: new Map([
        ["area:jobs", slice({ id: "area:jobs", seedGaps: ["jobs/enqueue.ts"] })],
        ["area:worker", slice({ id: "area:worker", seedGaps: ["worker/process.ts"] })],
      ]),
    });
    matchExactFrontier(frontier);
    const plan = planFlowLane({
      frontier,
      slices: [],
      edges: [],
      liveGaps: new Set(["ui/orders.tsx", "api/orders.ts", "jobs/enqueue.ts", "worker/process.ts"]),
      budget: 1,
    });
    expect(plan.flowSlices).toHaveLength(1);
    expect(plan.pendingFlowSliceIds).toHaveLength(1);
    expect(plan.pendingFlowSliceIds[0]).toMatch(/^frontier:/);
  });

  it("exhausts a matched group whose endpoints are all documented", () => {
    const frontier = emptyHandoffFrontier();
    matchedPair(frontier, ["ui/orders.tsx"], ["api/orders.ts"]);
    const plan = planFlowLane({
      frontier,
      slices: [],
      edges: [],
      liveGaps: new Set(), // everything documented
      budget: 2,
    });
    expect(plan.flowSlices).toHaveLength(0);
    expect(frontier.entries.every((e) => e.state === "exhausted")).toBe(true);
  });

  it("schedules the counterpart-owning neighbor for an unmatched import entry", () => {
    const frontier = emptyHandoffFrontier();
    seedImportFrontier({
      frontier,
      runId: "run-1",
      hashOf: hasher({}),
      slices: [
        slice({
          id: "area:ui/a",
          seedGaps: ["ui/a.ts"],
          frontierEdges: [{ from: "ui/a.ts", to: "api/b.ts", weight: 1 }],
        }),
      ],
    });
    const apiSlice = slice({ id: "area:api/b", seedGaps: ["api/b.ts"] });
    const plan = planFlowLane({
      frontier,
      slices: [apiSlice],
      edges: [],
      liveGaps: new Set(["ui/a.ts", "api/b.ts"]),
      budget: 2,
    });
    expect(plan.flowSlices.map((s) => s.id)).toEqual(["area:api/b"]);
  });

  it("marks proposed only for frontier boundary slices of a completed run", () => {
    const frontier = emptyHandoffFrontier();
    matchedPair(frontier, ["ui/orders.tsx"], ["api/orders.ts"]);
    const group = frontier.entries[0].matchGroup!;
    markProposedGroups(frontier, ["area:something-else"]);
    expect(frontier.entries.every((e) => e.state === "matched")).toBe(true);
    markProposedGroups(frontier, [group]);
    expect(frontier.entries.every((e) => e.state === "proposed")).toBe(true);
  });

  it("budgets the flow lane as a bounded fraction that never starves breadth", () => {
    expect(flowLaneBudget(8, true)).toBe(2);
    expect(flowLaneBudget(4, true)).toBe(1);
    expect(flowLaneBudget(2, true)).toBe(1);
    expect(flowLaneBudget(1, true)).toBe(0);
    expect(flowLaneBudget(8, false)).toBe(0);
  });
});

describe("persistence", () => {
  let wikiDir: string;

  beforeEach(async () => {
    wikiDir = await scratchDir("codewiki-frontier-");
  });

  afterEach(async () => {
    await rm(wikiDir, { recursive: true, force: true });
  });

  it("round-trips through disk — restart recovery is an ordinary read", async () => {
    const frontier = emptyHandoffFrontier();
    recordScoutHandoffs({
      frontier,
      runId: "run-1",
      hashOf: hasher({}),
      scouts: [
        scoutResult({
          sliceId: "area:ui",
          handoffs: [{ direction: "consume", kind: "http", key: "POST /api/orders" }],
        }),
      ],
      slicesById: new Map(),
    });
    await writeHandoffFrontier(wikiDir, frontier);

    // "Restart": a fresh read sees the unmatched entry; the counterpart
    // discovered afterwards matches it.
    const revived = await readHandoffFrontier(wikiDir);
    expect(revived.entries).toHaveLength(1);
    recordScoutHandoffs({
      frontier: revived,
      runId: "run-2",
      hashOf: hasher({}),
      scouts: [
        scoutResult({
          sliceId: "area:api",
          handoffs: [{ direction: "emit", kind: "http", key: "post   /api/orders" }],
        }),
      ],
      slicesById: new Map(),
    });
    matchExactFrontier(revived);
    expect(revived.entries.map((e) => e.state)).toEqual(["matched", "matched"]);
  });

  it("treats corrupt state as empty instead of crashing", async () => {
    await writeHandoffFrontier(wikiDir, emptyHandoffFrontier());
    const { writeFile } = await import("node:fs/promises");
    const { handoffFrontierPath } = await import("@/lib/wiki/store/layout");
    await writeFile(handoffFrontierPath(wikiDir), "not json", "utf8");
    expect((await readHandoffFrontier(wikiDir)).entries).toEqual([]);
  });

  it("drops a malformed entry, keeps its valid siblings, and the next batch repairs the file", async () => {
    // ADR-0046: a corrupt file degrades to re-discovery, never to a crash — and
    // never to a *persistent* disablement. Before per-entry validation, one
    // entry missing `citedPaths` threw inside prepareFrontierBatch, was
    // swallowed by its fail-open catch, and, because the file was never
    // rewritten, did so again on every later batch: the frontier was silently
    // off for good.
    const { writeFile, readFile } = await import("node:fs/promises");
    const { handoffFrontierPath } = await import("@/lib/wiki/store/layout");
    const edge = { from: "ui/a.ts", to: "api/b.ts", weight: 1 };
    const key = `${edge.from} -> ${edge.to}`;
    const valid: FrontierEntry = {
      id: frontierEntryId({ kind: "import", key, direction: "emit", sourceSliceId: "area:ui" }),
      kind: "import",
      key,
      direction: "emit",
      sourceSliceId: "area:ui",
      sourceAreaIds: ["UI"],
      citedPaths: [edge.to, edge.from].sort(),
      evidenceFingerprint: "stale-on-purpose",
      counterpartCandidates: [],
      state: "unmatched",
      lastObservedRun: "run-earlier",
      observedRuns: 0,
    };
    const malformed = { ...valid, id: "frontier-entry:broken", citedPaths: undefined };
    await writeHandoffFrontier(wikiDir, emptyHandoffFrontier());
    await writeFile(
      handoffFrontierPath(wikiDir),
      JSON.stringify({ version: 1, entries: [valid, malformed], pendingFlowSliceIds: [], updatedAt: "" }),
      "utf8",
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const read = await readHandoffFrontier(wikiDir);
      expect(read.entries.map((entry) => entry.id)).toEqual([valid.id]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain("dropped 1 malformed entry");

      // The frontier still does its job: the counterpart slice observing the
      // same edge closes the workflow into a boundary slice this batch.
      const sources = new Map([
        [edge.from, "export const a = 1;"],
        [edge.to, "export const b = 2;"],
      ]);
      const flow = await prepareFrontierBatch({
        wikiDir,
        cwd: wikiDir,
        runId: newBatchRunId(1),
        scope: "batch",
        slices: [
          slice({ id: "area:ui", seedGaps: [edge.from], areaIds: ["UI"], frontierEdges: [edge] }),
          slice({ id: "area:api", seedGaps: [edge.to], areaIds: ["API"], frontierEdges: [edge] }),
        ],
        edges: [edge],
        liveGaps: new Set([edge.from, edge.to]),
        scoutBudget: 8,
        readSource: async (path) => sources.get(path) ?? "",
      });
      expect(error).not.toHaveBeenCalled();
      expect(flow.flowSlices.map((s) => s.kind)).toEqual(["boundary"]);
      expect(flow.flowSlices[0].seedGaps).toEqual([edge.to, edge.from].sort());

      // And the batch's write left the damage behind, so the next read is
      // clean and silent.
      const onDisk = JSON.parse(await readFile(handoffFrontierPath(wikiDir), "utf8")) as HandoffFrontier;
      expect(onDisk.entries.map((entry) => entry.id)).not.toContain(malformed.id);
      warn.mockClear();
      await readHandoffFrontier(wikiDir);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });
});
