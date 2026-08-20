import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Agent } from "@/lib/agents";
import { meteredAgent } from "@/lib/agents";
import { capacityLimitedAgent, configuredAgentCapacity } from "@/lib/agents/capacity";
import { recordCall } from "./token-usage";
import { buildCoverageGraph } from "./coverage";
import { scoutAheadPath, scoutCacheDir } from "./layout";
import { atomicReplace } from "./atomic-file";
import { buildPlanningBrief } from "./planning-brief";
import { recordExhaustedSlices } from "./slice-exhaustion";
import { buildPlanningSlices, type PlanningSlice } from "./planning-slices";
import { mergeScoutProposals, type MergeResult } from "./merge-run";
import { persistMergedProposals } from "./proposal-backlog";
import { persistPlanningThroughput } from "./planning-throughput-service";
import {
  avoidedInvocationRecord,
  invocationRecordFromCall,
} from "./planning-throughput";
import {
  getState,
  recordPlanningInvocation,
  recordPlanningSpeculation,
} from "./outline-state";
import {
  proposeSliceScout,
  runScouts,
  scoutEvidenceHashForSlice,
  withScoutCache,
  type RunScoutsResult,
  type ScoutResult,
} from "./scout-run";

const SCOUT_AHEAD_VERSION = 1;
type ProvisionalScoutFile = {
  version: number;
  createdAt: string;
  results: ScoutResult[];
};

const controllers = new Map<string, { controller: AbortController; sliceIds: string[] }>();

export type ScoutAheadDeps = {
  runScouts: typeof runScouts;
  merge: typeof mergeScoutProposals;
  buildGraph: typeof buildCoverageGraph;
  persist: typeof persistMergedProposals;
  now: () => number;
};

const defaultDeps: ScoutAheadDeps = {
  runScouts,
  merge: mergeScoutProposals,
  buildGraph: buildCoverageGraph,
  persist: persistMergedProposals,
  now: Date.now,
};

async function writeProvisionalScouts(wikiDir: string, results: ScoutResult[]): Promise<void> {
  const path = scoutAheadPath(wikiDir);
  await mkdir(dirname(path), { recursive: true });
  await atomicReplace(
    path,
    JSON.stringify({
      version: SCOUT_AHEAD_VERSION,
      createdAt: new Date().toISOString(),
      results,
    } satisfies ProvisionalScoutFile, null, 2),
  );
}

export async function readProvisionalScouts(wikiDir: string): Promise<ScoutResult[]> {
  try {
    const parsed = JSON.parse(await readFile(scoutAheadPath(wikiDir), "utf8")) as ProvisionalScoutFile;
    if (parsed.version !== SCOUT_AHEAD_VERSION || !Array.isArray(parsed.results)) return [];
    return parsed.results.filter(
      (result) =>
        result &&
        typeof result.sliceId === "string" &&
        typeof result.evidenceHash === "string" &&
        Array.isArray(result.candidates) &&
        Array.isArray(result.handoffs),
    );
  } catch {
    return [];
  }
}

export function cancelScoutAhead(projectPath: string): void {
  controllers.get(projectPath)?.controller.abort();
}

export function activeScoutAheadSliceIds(projectPath: string): string[] {
  const active = controllers.get(projectPath);
  return active && !active.controller.signal.aborted ? [...active.sliceIds] : [];
}

export async function runScoutAhead(input: {
  projectPath: string;
  agent: Agent;
  cwd: string;
  wikiDir: string;
  slices: readonly PlanningSlice[];
  pageBudget: number;
  generation: Promise<void>;
  /** Review-time queue warming records metrics but leaves the run non-terminal. */
  persistTelemetry?: boolean;
}, deps: ScoutAheadDeps = defaultDeps): Promise<void> {
  if (input.slices.length === 0) return;
  const old = controllers.get(input.projectPath)?.controller;
  if (old && !old.signal.aborted) old.abort();
  const controller = new AbortController();
  controllers.set(input.projectPath, {
    controller,
    sliceIds: input.slices.map((slice) => slice.id),
  });
  const startedAt = deps.now();
  let agentCalls = 0;
  let cacheHits = 0;
  const agent = meteredAgent(
    capacityLimitedAgent(input.agent, {
      key: input.projectPath,
      limit: configuredAgentCapacity(),
    }),
    (call) => {
      agentCalls += 1;
      recordCall(getState(input.projectPath).tokenUsage.planning, call);
      // Speculative work is attributed like foreground work, marked so the
      // summary can separate hidden cost from foreground cost (COD-106).
      recordPlanningInvocation(
        input.projectPath,
        invocationRecordFromCall({ call, agent: input.agent, speculative: true }),
      );
    },
  );
  const finishTelemetry = async (metrics: {
    discarded: number;
    hiddenMs: number;
    persist?: boolean;
  }): Promise<void> => {
    recordPlanningSpeculation(input.projectPath, {
      agentCalls,
      cacheHits,
      discarded: metrics.discarded,
      hiddenMs: metrics.hiddenMs,
      foregroundWaitSavedMs: metrics.hiddenMs,
    });
    if (metrics.persist) {
      try {
        await persistPlanningThroughput({ projectPath: input.projectPath, wikiDir: input.wikiDir });
      } catch (error) {
        console.error("[scout-ahead] failed to persist speculation telemetry:", error);
      }
    }
    if (controllers.get(input.projectPath)?.controller === controller) {
      controllers.delete(input.projectPath);
    }
  };

  let provisional: RunScoutsResult;
  try {
    provisional = await deps.runScouts({
      slices: input.slices,
      agent,
      cwd: input.cwd,
      signal: controller.signal,
      propose: withScoutCache(proposeSliceScout, {
        dir: scoutCacheDir(input.wikiDir),
        onCache: (result, sliceId) => {
          if (result === "hit") {
            cacheHits += 1;
            recordPlanningInvocation(
              input.projectPath,
              avoidedInvocationRecord({
                stage: "scout",
                unit: sliceId,
                agent: input.agent,
                speculative: true,
              }),
            );
          }
        },
      }),
    });
    await writeProvisionalScouts(input.wikiDir, provisional.results);
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error("[scout-ahead] speculative scouts failed:", error);
    }
    await finishTelemetry({ discarded: input.slices.length, hiddenMs: 0 });
    return;
  }
  const scoutsFinishedAt = deps.now();

  const generationOutcome = await new Promise<"finished" | "aborted">((resolve) => {
    if (controller.signal.aborted) {
      resolve("aborted");
      return;
    }
    const onAbort = () => resolve("aborted");
    controller.signal.addEventListener("abort", onAbort, { once: true });
    void input.generation
      .catch(() => {
        // Foreground generation owns its own error path; speculation remains best-effort.
      })
      .then(() => resolve("finished"))
      .finally(() => controller.signal.removeEventListener("abort", onAbort));
  });
  const generationFinishedAt = deps.now();
  const hiddenMs = Math.max(
    0,
    Math.min(scoutsFinishedAt, generationFinishedAt) - startedAt,
  );
  if (generationOutcome === "aborted" || controller.signal.aborted) {
    await finishTelemetry({ discarded: provisional.failures.length, hiddenMs });
    return;
  }

  let discarded = provisional.failures.length;
  try {
    const graph = await deps.buildGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
    const currentSlices = buildPlanningSlices({
      gaps: graph.report.gaps,
      edges: graph.edges,
      areas: graph.report.areas,
      map: graph.map,
    });
    const currentById = new Map(currentSlices.map((slice) => [slice.id, slice]));
    const validResults: ScoutResult[] = [];
    const validSlices: PlanningSlice[] = [];
    for (const result of provisional.results) {
      const current = currentById.get(result.sliceId);
      if (!current) {
        discarded += 1;
        continue;
      }
      const currentHash = await scoutEvidenceHashForSlice(current, input.cwd);
      if (currentHash !== result.evidenceHash) {
        discarded += 1;
        continue;
      }
      validResults.push({
        ...result,
        areaIds: current.areaIds,
        areaTitles: current.areaTitles,
        nearbyPages: current.nearbyPages,
      });
      validSlices.push(current);
    }
    if (validResults.length > 0) {
      const brief = buildPlanningBrief({
        map: graph.map,
        focusFiles: validSlices.flatMap((slice) => slice.seedGaps),
        focusAreaIds: validSlices.flatMap((slice) => slice.areaIds),
      });
      const merged: MergeResult = await deps.merge({
        scouts: validResults,
        existingTitles: graph.map.pages.map((page) => page.title),
        existingMap: graph.map,
        planningBrief: brief.text,
        activeDecisions: getState(input.projectPath).planningDecisions,
        agent,
        pageBudget: input.pageBudget,
        cwd: input.cwd,
        signal: controller.signal,
      });
      if (merged.ok) {
        discarded += validResults.reduce((count, result) => count + result.candidates.length, 0) - merged.pages.length;
        if (merged.pages.length > 0) {
          await deps.persist({
            cwd: input.cwd,
            wikiDir: input.wikiDir,
            proposals: merged.pages,
            scouts: validResults,
            slices: validSlices,
          });
        }
        await recordExhaustedSlices({
          wikiDir: input.wikiDir,
          scouts: validResults,
          survivingSliceIds: new Set(merged.pages.flatMap((page) => page.evidence.sourceSliceIds)),
          now: new Date(deps.now()).toISOString(),
        });
      } else {
        discarded += validResults.reduce((count, result) => count + result.candidates.length, 0);
      }
    }
  } catch (error) {
    console.error("[scout-ahead] provisional recheck failed:", error);
    discarded += provisional.results.length;
  } finally {
    await finishTelemetry({
      discarded,
      hiddenMs,
      persist: input.persistTelemetry !== false,
    });
  }
}

export function startScoutAhead(
  input: Parameters<typeof runScoutAhead>[0],
): Promise<void> {
  return runScoutAhead(input);
}
