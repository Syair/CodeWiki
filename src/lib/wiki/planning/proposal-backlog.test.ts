import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { planningBacklogPath } from "@/lib/wiki/store/layout";
import { makePlanningDecision } from "./planning-decisions";
import { PLANNING_BATCH_PRESETS } from "./planning-contract";
import { summarizePlanningQueue } from "./planning-queue";
import type { PlanningSlice } from "./planning-slices";
import type { EvidenceProposedPage } from "./merge-run";
import {
  persistMergedProposals,
  readProposalBacklog,
  readyBacklogDrafts,
  refreshProposalBacklog,
  sweepStrandedProposals,
  transitionProposalBacklog,
  transitionProposals,
} from "./proposal-backlog";
import { buildRoutingMap } from "@/lib/wiki/store/routing-map";
import { scratchDir } from "@/test/scratch-dir";
import type { ScoutResult } from "./scout-schema";

let cwd: string;
let wikiDir: string;

const slice = (id: string, source: string, context: string): PlanningSlice => ({
  id,
  kind: "area",
  seedGaps: [source],
  contextFiles: [context],
  edges: [],
  areaIds: [id.replace("area:", "")],
  areaTitles: [id],
  areaContext: [{
    id: id.replace("area:", ""),
    title: id,
    type: "overview",
    role: "area",
    parent: null,
    purpose: `Purpose ${id}`,
  }],
  nearbyPages: [],
  priority: { uniqueGaps: 1, degree: 1, areaCount: 1 },
});

const proposal = (title: string, sourceSlice: string, target: string): EvidenceProposedPage => ({
  title,
  type: "flow",
  purpose: `Purpose ${title}`,
  topic: `Document ${title}`,
  candidate_references: [{ kind: "file", path: target }],
  evidence: {
    sourceSliceIds: [sourceSlice],
    targetFiles: [target],
    nearbyPageIds: [],
    areaIds: [sourceSlice.replace("area:", "")],
    handoffs: [],
    evidenceHash: `evidence-${title}`,
    noveltyMatches: [],
  },
});

const scout = (id: string): ScoutResult => ({
  sliceId: id,
  kind: "area",
  areaIds: [id.replace("area:", "")],
  areaTitles: [id],
  nearbyPages: [],
  evidenceHash: `scout-${id}`,
  candidates: [],
  handoffs: [],
});

beforeEach(async () => {
  cwd = await scratchDir("proposal-backlog-");
  wikiDir = join(cwd, ".codewiki");
  await mkdir(join(cwd, "src"), { recursive: true });
  await writeFile(join(cwd, "src/a.ts"), "a", "utf8");
  await writeFile(join(cwd, "src/a-context.ts"), "a context", "utf8");
  await writeFile(join(cwd, "src/b.ts"), "b", "utf8");
  await writeFile(join(cwd, "src/b-context.ts"), "b context", "utf8");
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

describe("proposal backlog persistence", () => {
  it("survives a fresh read with stable proposal identity and origin evidence", async () => {
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const first = await persistMergedProposals({
      cwd,
      wikiDir,
      proposals: [proposal("Auth flow", a.id, "src/a.ts")],
      scouts: [scout(a.id)],
      slices: [a],
      now: "2026-07-21T10:00:00.000Z",
    });
    const recovered = await readProposalBacklog(wikiDir);

    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({ id: first[0].id, status: "ready" });
    expect(recovered[0].sourceFiles).toEqual(["src/a-context.ts", "src/a.ts"]);
    expect(recovered[0].sliceEvidenceHashes).toEqual({ "area:a": "scout-area:a" });
    expect(readyBacklogDrafts(recovered, ["area:a"], 8)[0].id).toBe(first[0].id);
  });

  it("cold-rebuilds on corruption or a schema-version mismatch", async () => {
    await mkdir(join(wikiDir, ".cache"), { recursive: true });
    await writeFile(planningBacklogPath(wikiDir), "not json", "utf8");
    expect(await readProposalBacklog(wikiDir)).toEqual([]);
    await writeFile(
      planningBacklogPath(wikiDir),
      JSON.stringify({ version: 999, entries: [{ id: "untrusted" }] }),
      "utf8",
    );
    expect(await readProposalBacklog(wikiDir)).toEqual([]);
  });

  it("reads a backlog in the layout earlier versions wrote", async () => {
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const [draft] = await persistMergedProposals({
      cwd,
      wikiDir,
      proposals: [proposal("Auth flow", a.id, "src/a.ts")],
      scouts: [scout(a.id)],
      slices: [a],
    });
    // Pretty-printed with `version` first: the bytes on users' machines.
    const entries = await readProposalBacklog(wikiDir);
    await writeFile(
      planningBacklogPath(wikiDir),
      JSON.stringify({ version: 1, entries }, null, 2),
      "utf8",
    );

    expect((await readProposalBacklog(wikiDir)).map((entry) => entry.id)).toEqual([draft.id]);
  });

  it("refuses to read an unreadable backlog as empty", async () => {
    // Read as "no proposals", the next write would replace every entry.
    await mkdir(planningBacklogPath(wikiDir), { recursive: true });
    await expect(readProposalBacklog(wikiDir)).rejects.toMatchObject({ code: "EISDIR" });
  });

  it("drops one damaged entry and still refreshes its siblings", async () => {
    // ADR-0035: corruption loses cached work, never fails the pass. A
    // `sourceHashes: null` entry used to pass the validator (typeof null is
    // "object"), then `Object.keys(null)` threw inside refreshProposalBacklog
    // and took every healthy entry's re-validation down with it.
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const [draft] = await persistMergedProposals({
      cwd,
      wikiDir,
      proposals: [proposal("Auth flow", a.id, "src/a.ts")],
      scouts: [scout(a.id)],
      slices: [a],
    });
    const file = JSON.parse(await readFile(planningBacklogPath(wikiDir), "utf8")) as {
      version: number;
      entries: Record<string, unknown>[];
    };
    file.entries.push({ ...file.entries[0], id: "proposal-damaged", sourceHashes: null });
    await writeFile(planningBacklogPath(wikiDir), JSON.stringify(file), "utf8");

    const refreshed = await refreshProposalBacklog({
      cwd,
      wikiDir,
      map: buildRoutingMap([]),
      liveGapFiles: ["src/a.ts"],
      slices: [a],
      decisions: [],
    });
    expect(refreshed.map((entry) => entry.id)).toEqual([draft.id]);
    expect(refreshed[0].status).toBe("ready");
  });

  it("serializes concurrent per-Page transitions without losing siblings", async () => {
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const b = slice("area:b", "src/b.ts", "src/b-context.ts");
    const drafts = await persistMergedProposals({
      cwd, wikiDir,
      proposals: [proposal("A flow", a.id, "src/a.ts"), proposal("B flow", b.id, "src/b.ts")],
      scouts: [scout(a.id), scout(b.id)], slices: [a, b],
    });

    await transitionProposals(wikiDir, [drafts[0].id], "approve");
    await Promise.all([
      transitionProposals(wikiDir, [drafts[0].id], "start"),
      transitionProposals(wikiDir, [drafts[1].id], "approve"),
    ]);
    const entries = await readProposalBacklog(wikiDir);
    expect(entries.find((entry) => entry.id === drafts[0].id)?.status).toBe("generating");
    expect(entries.find((entry) => entry.id === drafts[1].id)?.status).toBe("approved");
  });

  it("returns one draft per id when a merge emits the same proposal twice", async () => {
    // Two `DraftPage`s sharing one id survive into `state.batch`, where every
    // `find`/`findIndex` resolves the first — the second row never leaves
    // "queued". One backlog entry must yield exactly one draft.
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const duplicate = proposal("Auth flow", a.id, "src/a.ts");
    const drafts = await persistMergedProposals({
      cwd, wikiDir,
      proposals: [duplicate, { ...duplicate }],
      scouts: [scout(a.id)], slices: [a],
    });

    expect(drafts).toHaveLength(1);
    expect(await readProposalBacklog(wikiDir)).toHaveLength(1);
  });

  it("hashes each unique source once per operation and re-reads on the next run", async () => {
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const b = slice("area:b", "src/b.ts", "src/b-context.ts");
    const proposals = [
      proposal("A flow one", a.id, "src/a.ts"),
      proposal("A flow two", a.id, "src/a.ts"),
      proposal("B flow", b.id, "src/b.ts"),
    ];
    const expectedPaths = ["src/a-context.ts", "src/a.ts", "src/b-context.ts", "src/b.ts"];
    const reads: string[] = [];
    const readSourceFile = async (path: string) => {
      reads.push(path);
      return readFile(join(cwd, path), "utf8");
    };

    await persistMergedProposals({
      cwd,
      wikiDir,
      proposals,
      scouts: [scout(a.id), scout(b.id)],
      slices: [a, b],
      readSourceFile,
    });
    expect(reads.sort()).toEqual(expectedPaths);

    reads.length = 0;
    const refresh = () => refreshProposalBacklog({
      cwd,
      wikiDir,
      map: buildRoutingMap([]),
      liveGapFiles: ["src/a.ts", "src/b.ts"],
      slices: [a, b],
      decisions: [],
      readSourceFile,
    });
    expect((await refresh()).every((entry) => entry.status === "ready")).toBe(true);
    expect(reads.sort()).toEqual(expectedPaths);

    await writeFile(join(cwd, "src/a.ts"), "changed", "utf8");
    reads.length = 0;
    const refreshed = await refresh();
    expect(reads.sort()).toEqual(expectedPaths);
    expect(refreshed.filter((entry) => entry.evidence?.areaIds.includes("a")))
      .toHaveLength(2);
    expect(refreshed.filter((entry) => entry.evidence?.areaIds.includes("a"))
      .every((entry) => entry.status === "stale")).toBe(true);
    expect(refreshed.find((entry) => entry.evidence?.areaIds.includes("b"))?.status)
      .toBe("ready");
  });

  it("merges two concurrent persists instead of dropping one", async () => {
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const b = slice("area:b", "src/b.ts", "src/b-context.ts");
    await Promise.all([
      persistMergedProposals({
        cwd, wikiDir, proposals: [proposal("A flow", a.id, "src/a.ts")],
        scouts: [scout(a.id)], slices: [a],
      }),
      persistMergedProposals({
        cwd, wikiDir, proposals: [proposal("B flow", b.id, "src/b.ts")],
        scouts: [scout(b.id)], slices: [b],
      }),
    ]);

    const titles = (await readProposalBacklog(wikiDir)).map((entry) => entry.title).sort();
    expect(titles).toEqual(["A flow", "B flow"]);
  });

  it("keeps proposals persisted while a refresh is re-hashing its snapshot", async () => {
    // The refresh reads, then spends a long await-heavy hashing pass, then
    // writes. Writing its pre-read array back would delete everything a
    // concurrent scout-ahead persisted in the meantime.
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const b = slice("area:b", "src/b.ts", "src/b-context.ts");
    await persistMergedProposals({
      cwd, wikiDir,
      proposals: Array.from({ length: 20 }, (_, index) =>
        proposal(`Flow ${index}`, a.id, "src/a.ts")),
      scouts: [scout(a.id)], slices: [a],
    });

    const refreshing = refreshProposalBacklog({
      cwd, wikiDir, map: buildRoutingMap([]),
      liveGapFiles: ["src/a.ts"], slices: [a], decisions: [],
    });
    await persistMergedProposals({
      cwd, wikiDir, proposals: [proposal("B flow", b.id, "src/b.ts")],
      scouts: [scout(b.id)], slices: [b],
    });
    await refreshing;

    const titles = (await readProposalBacklog(wikiDir)).map((entry) => entry.title);
    expect(titles).toContain("B flow");
    expect(titles).toHaveLength(21);
  });

  it("applies every review preset while preferring Area diversity and marginal gaps", async () => {
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const b = slice("area:b", "src/b.ts", "src/b-context.ts");
    await persistMergedProposals({
      cwd,
      wikiDir,
      proposals: Array.from({ length: 30 }, (_, index) =>
        proposal(`Flow ${index}`, index % 3 === 0 ? b.id : a.id, index % 3 === 0 ? "src/b.ts" : "src/a.ts")),
      scouts: [scout(a.id), scout(b.id)],
      slices: [a, b],
    });
    const entries = await readProposalBacklog(wikiDir);

    for (const preset of PLANNING_BATCH_PRESETS) {
      expect(readyBacklogDrafts(entries, [a.id, b.id], preset)).toHaveLength(preset);
    }
    const firstTwo = readyBacklogDrafts(entries, [a.id, b.id], 2);
    expect(new Set(firstTwo.flatMap((entry) => entry.evidence?.areaIds ?? [])).size).toBe(2);
  });

  it("summarizes ready, stale, updating, Area, and live-gap queue coverage", async () => {
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const b = slice("area:b", "src/b.ts", "src/b-context.ts");
    await persistMergedProposals({
      cwd, wikiDir,
      proposals: [proposal("A flow", a.id, "src/a.ts"), proposal("B flow", b.id, "src/b.ts")],
      scouts: [scout(a.id), scout(b.id)], slices: [a, b],
    });
    const entries = await readProposalBacklog(wikiDir);
    entries.find((entry) => entry.title === "B flow")!.status = "stale";

    expect(summarizePlanningQueue({
      entries,
      eligibleSliceIds: [a.id, b.id],
      liveGapFiles: ["src/a.ts", "src/b.ts", "src/c.ts"],
      updatingSliceIds: [b.id, "area:outside"],
    })).toEqual({
      readyProposals: 1,
      staleProposals: 1,
      staleSlices: 0,
      updatingSlices: 1,
      areasRepresented: 1,
      targetGapsRepresented: 1,
      remainingLiveGaps: 3,
    });
  });
});

describe("selective freshness", () => {
  it("invalidates only the slice affected by a target or one-hop context edit", async () => {
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const b = slice("area:b", "src/b.ts", "src/b-context.ts");
    await persistMergedProposals({
      cwd,
      wikiDir,
      proposals: [proposal("A flow", a.id, "src/a.ts"), proposal("B flow", b.id, "src/b.ts")],
      scouts: [scout(a.id), scout(b.id)],
      slices: [a, b],
    });
    await writeFile(join(cwd, "src/a-context.ts"), "changed", "utf8");

    const refreshed = await refreshProposalBacklog({
      cwd,
      wikiDir,
      map: buildRoutingMap([]),
      liveGapFiles: ["src/a.ts", "src/b.ts"],
      slices: [a, b],
      decisions: [],
    });

    expect(refreshed.find((entry) => entry.title === "A flow")?.status).toBe("stale");
    expect(refreshed.find((entry) => entry.title === "B flow")?.status).toBe("ready");
  });

  it("invalidates relevant local Page/Area structure and preserves unrelated Areas", async () => {
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const b = slice("area:b", "src/b.ts", "src/b-context.ts");
    await persistMergedProposals({
      cwd, wikiDir,
      proposals: [proposal("A flow", a.id, "src/a.ts"), proposal("B flow", b.id, "src/b.ts")],
      scouts: [scout(a.id), scout(b.id)], slices: [a, b],
    });
    const changedA = {
      ...a,
      areaContext: [{ ...a.areaContext![0], purpose: "Changed jurisdiction" }],
    };
    const refreshed = await refreshProposalBacklog({
      cwd, wikiDir, map: buildRoutingMap([]),
      liveGapFiles: ["src/a.ts", "src/b.ts"], slices: [changedA, b], decisions: [],
    });

    expect(refreshed.find((entry) => entry.title === "A flow")?.status).toBe("stale");
    expect(refreshed.find((entry) => entry.title === "B flow")?.status).toBe("ready");
  });

  it("represents decisions and covered outcomes without conflicting states", async () => {
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const [draft] = await persistMergedProposals({
      cwd, wikiDir, proposals: [proposal("A flow", a.id, "src/a.ts")],
      scouts: [scout(a.id)], slices: [a],
    });
    const defer = makePlanningDecision({ proposal: draft, reason: "defer" });
    let refreshed = await refreshProposalBacklog({
      cwd, wikiDir, map: buildRoutingMap([]), liveGapFiles: ["src/a.ts"],
      slices: [a], decisions: [defer],
    });
    expect(refreshed[0].status).toBe("deferred");

    const notUseful = makePlanningDecision({ proposal: draft, reason: "not-useful" });
    refreshed = await refreshProposalBacklog({
      cwd, wikiDir, map: buildRoutingMap([]), liveGapFiles: ["src/a.ts"],
      slices: [a], decisions: [notUseful],
    });
    expect(refreshed[0].status).toBe("not-useful");

    refreshed = await refreshProposalBacklog({
      cwd, wikiDir, map: buildRoutingMap([]), liveGapFiles: [], slices: [a], decisions: [],
    });
    expect(refreshed[0].status).toBe("covered");
    await transitionProposals(wikiDir, [draft.id], "reclaim");
    await transitionProposals(wikiDir, [draft.id], "approve");
    expect((await readProposalBacklog(wikiDir))[0].status).toBe("approved");
    await transitionProposals(wikiDir, [draft.id], "start");
    expect((await readProposalBacklog(wikiDir))[0].status).toBe("generating");
    refreshed = await refreshProposalBacklog({
      cwd, wikiDir, map: buildRoutingMap([]), liveGapFiles: ["src/a.ts"],
      slices: [a], decisions: [],
    });
    expect(refreshed[0].status).toBe("ready");
  });

  it("covers an entry once a Page fills its gap and leaves unrelated Areas ready", async () => {
    // ADR-0035 invalidation is a pull: the refresh compares each entry against
    // the live Gap list and the complete Routing map. A Page that documents
    // src/a.ts removes it from the gaps, so "A flow" is covered while "B flow",
    // whose evidence nothing touched, stays ready.
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const b = slice("area:b", "src/b.ts", "src/b-context.ts");
    await persistMergedProposals({
      cwd, wikiDir,
      proposals: [proposal("A flow", a.id, "src/a.ts"), proposal("B flow", b.id, "src/b.ts")],
      scouts: [scout(a.id), scout(b.id)], slices: [a, b],
    });

    const refreshed = await refreshProposalBacklog({
      cwd, wikiDir,
      map: buildRoutingMap([{
        id: "PAGE_A", slug: "page-a", title: "Unrelated title", type: "flow",
        parent: null, provenance: "outline", referencePaths: ["src/a.ts"],
      }]),
      liveGapFiles: ["src/b.ts"], slices: [a, b], decisions: [],
    });

    expect(refreshed.find((entry) => entry.title === "A flow")?.status).toBe("covered");
    expect(refreshed.find((entry) => entry.title === "B flow")?.status).toBe("ready");
  });

  it("marks only the Area whose forced Parent moved, and keeps unchanged evidence ready", async () => {
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const b = slice("area:b", "src/b.ts", "src/b-context.ts");
    await persistMergedProposals({
      cwd, wikiDir,
      proposals: [proposal("A flow", a.id, "src/a.ts"), proposal("B flow", b.id, "src/b.ts")],
      scouts: [scout(a.id), scout(b.id)], slices: [a, b],
    });

    const refreshed = await refreshProposalBacklog({
      cwd, wikiDir, map: buildRoutingMap([]),
      liveGapFiles: ["src/a.ts", "src/b.ts"], slices: [a, b], decisions: [],
      forcedParentByArea: { a: "AREA_A_PAGE" },
    });

    expect(refreshed.find((entry) => entry.title === "A flow")?.status).toBe("stale");
    expect(refreshed.find((entry) => entry.title === "B flow")?.status).toBe("ready");
  });
});

describe("the backlog as a state machine (COD-171, ADR-0038)", () => {
  const seed = async () => {
    const a = slice("area:a", "src/a.ts", "src/a-context.ts");
    const [draft] = await persistMergedProposals({
      cwd, wikiDir,
      proposals: [proposal("A flow", a.id, "src/a.ts")],
      scouts: [scout(a.id)], slices: [a],
    });
    return { a, id: draft.id };
  };
  const statusOf = async (id: string) =>
    (await readProposalBacklog(wikiDir)).find((entry) => entry.id === id)?.status;

  it("refuses an illegal move and leaves the entry where it was", async () => {
    const { id } = await seed();

    const result = await transitionProposals(wikiDir, [id], "start");

    expect(result.applied).toEqual([]);
    expect(result.refused).toEqual([
      { id, transition: "start", status: "ready", reason: "illegal" },
    ]);
    expect(await statusOf(id)).toBe("ready");
  });

  it("reports an id that is not in the backlog rather than inventing one", async () => {
    const result = await transitionProposals(wikiDir, ["proposal-ghost"], "complete");

    expect(result.refused).toEqual([
      { id: "proposal-ghost", transition: "complete", reason: "unknown" },
    ]);
    expect(await readProposalBacklog(wikiDir)).toEqual([]);
  });

  it("refuses a move decided against a status another writer has since changed", async () => {
    const { id } = await seed();
    await transitionProposals(wikiDir, [id], "approve");
    await transitionProposals(wikiDir, [id], "start");

    // A recovery pass that read `approved` before the runner claimed the entry.
    const result = await transitionProposalBacklog(wikiDir, [
      { id, transition: "reclaim", expect: "approved" },
    ]);

    expect(result.refused).toEqual([
      { id, transition: "reclaim", status: "generating", reason: "superseded" },
    ]);
    expect(await statusOf(id)).toBe("generating");
  });

  it("does not recover an entry a runner claimed while revalidation was hashing", async () => {
    // The real race: `refreshProposalBacklog` hashes every source file outside
    // the write queue, so an entry it observed as `approved` can be claimed by
    // a batch runner before the derived moves are applied. Recovering it would
    // hand the same proposal to review while an Agent is writing its Page.
    const { a, id } = await seed();
    await transitionProposals(wikiDir, [id], "approve");

    const refreshing = refreshProposalBacklog({
      cwd, wikiDir, map: buildRoutingMap([]), liveGapFiles: ["src/a.ts"],
      slices: [a], decisions: [],
      readSourceFile: async (path) => {
        await transitionProposals(wikiDir, [id], "start");
        return readFile(join(cwd, path), "utf8");
      },
    });
    await refreshing;

    expect(await statusOf(id)).toBe("generating");
  });

  it("sweeps a claim stranded by a stopped process back to approved", async () => {
    // `start` ran and the `complete`/`fail` that answers it never will. ADR-0038
    // gives that "fail": the approval survives so the work can be retried
    // inside it, and the phantom `mayInvokeAgent` claim is released.
    const { id } = await seed();
    await transitionProposals(wikiDir, [id], "approve");
    await transitionProposals(wikiDir, [id], "start");

    const result = await sweepStrandedProposals({
      wikiDir,
      // Stand in for "claimed before this process started" — the only durable
      // evidence there is, since the run registry dies with the process.
      isStranded: () => true,
    });

    expect(result.applied).toEqual([id]);
    expect(await statusOf(id)).toBe("approved");
  });

  it("leaves a claim this process is still working on alone", async () => {
    const { id } = await seed();
    await transitionProposals(wikiDir, [id], "approve");
    await transitionProposals(wikiDir, [id], "start");

    // The default liveness rule: the claim was stamped after this process
    // started, so a run here may still answer it.
    const result = await sweepStrandedProposals({ wikiDir });

    expect(result).toEqual({ applied: [], refused: [] });
    expect(await statusOf(id)).toBe("generating");
    // And `complete` still lands, because the claim was never released.
    await transitionProposals(wikiDir, [id], "complete");
    expect(await statusOf(id)).toBe("covered");
  });

  it("refuses to sweep a claim re-made between the snapshot and the write", async () => {
    const { id } = await seed();
    await transitionProposals(wikiDir, [id], "approve");
    await transitionProposals(wikiDir, [id], "start");
    await transitionProposals(wikiDir, [id], "fail");

    // The sweep decided against `generating`; by the time it writes, the entry
    // is back at `approved`. `expect` refuses rather than applying blind.
    const result = await transitionProposalBacklog(wikiDir, [
      { id, transition: "fail", expect: "generating" },
    ]);

    expect(result.refused).toEqual([
      { id, transition: "fail", status: "approved", reason: "superseded" },
    ]);
  });

  it("still recovers an entry left generating by a stopped process", async () => {
    const { a, id } = await seed();
    await transitionProposals(wikiDir, [id], "approve");
    await transitionProposals(wikiDir, [id], "start");

    const refreshed = await refreshProposalBacklog({
      cwd, wikiDir, map: buildRoutingMap([]), liveGapFiles: ["src/a.ts"],
      slices: [a], decisions: [],
    });

    expect(refreshed.find((entry) => entry.id === id)?.status).toBe("ready");
  });

  it("keeps a written Page covered when its unrelated source files change", async () => {
    const { a, id } = await seed();
    await transitionProposals(wikiDir, [id], "approve");
    await transitionProposals(wikiDir, [id], "start");
    await transitionProposals(wikiDir, [id], "complete");
    await writeFile(join(cwd, "src/a-context.ts"), "rewritten context", "utf8");

    const refreshed = await refreshProposalBacklog({
      cwd, wikiDir, map: buildRoutingMap([]), liveGapFiles: ["src/a.ts"],
      slices: [a], decisions: [],
    });

    // `stale` is illegal from `covered`, so the derivation proposes nothing and
    // the finished work survives an edit that has nothing to do with it.
    expect(refreshed.find((entry) => entry.id === id)?.status).toBe("covered");
  });
});
