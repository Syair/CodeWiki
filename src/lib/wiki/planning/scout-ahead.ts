import { readDecisionSettings } from "@/lib/decisions/store";
import { readFile } from "node:fs/promises";
import type { Agent } from "@/lib/agents/agent";
import { buildCoverageGraph } from "@/lib/wiki/coverage/coverage";
import { scoutAheadPath, scoutCacheDir } from "@/lib/wiki/runtime/layout";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { ensureWikiCacheDir } from "@/lib/wiki/runtime/wiki-dir-hygiene";
import { buildPlanningBrief } from "./planning-brief";
import { buildPlanningSlices, type PlanningSlice } from "./planning-slices";
import { foldScoutResults } from "./scout-pipeline";
import {
  persistPlanningThroughput,
  recordPlanningThroughput,
} from "./planning-throughput-service";
import { avoidedInvocationRecord } from "./planning-throughput";
import { getState } from "./outline-state";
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
  /** Merge, fold Handoffs, persist — the spine this lane shares (COD-169). */
  fold: typeof foldScoutResults;
  buildGraph: typeof buildCoverageGraph;
  now: () => number;
};

const defaultDeps: ScoutAheadDeps = {
  runScouts,
  fold: foldScoutResults,
  buildGraph: buildCoverageGraph,
  now: Date.now,
};

async function writeProvisionalScouts(wikiDir: string, results: ScoutResult[]): Promise<void> {
  const path = scoutAheadPath(wikiDir);
  await ensureWikiCacheDir(wikiDir);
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

/**
 * Tag every invocation of `agent` as belonging to the speculative lane, and
 * count it. A marker, not a meter: the invocation still reports through the one
 * sink composed at resolution.
 */
function speculativeLane(agent: Agent, onInvoke: () => void): Agent {
  return {
    ...agent,
    invoke(prompt, opts = {}) {
      onInvoke();
      return agent.invoke(prompt, {
        ...opts,
        attribution: { ...(opts.attribution ?? { stage: "other" }), speculative: true },
      });
    },
  };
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
  const decisionSettings = await readDecisionSettings();
  // Read before the wait: by the time speculation finishes, this run may be
  // over, and an Area-scoped proposal that loses its jurisdiction is marked
  // stale by the very next backlog refresh (COD-169).
  const runScope = getState(input.projectPath).scope;
  const forcedParent = runScope?.kind === "area" ? runScope.parentId : null;
  let agentCalls = 0;
  let cacheHits = 0;
  // The Agent already draws on the project's capacity pool and reports through
  // its telemetry sink (COD-172) — this lane only *marks* its invocations, so
  // the summary can separate hidden cost from foreground cost while both share
  // one pool and one sink (ADR-0036, COD-106).
  const agent = speculativeLane(input.agent, () => {
    agentCalls += 1;
  });
  const finishTelemetry = async (metrics: {
    discarded: number;
    hiddenMs: number;
    persist?: boolean;
  }): Promise<void> => {
    recordPlanningThroughput(input.projectPath, {
      kind: "speculation",
      agentCalls,
      cacheHits,
      discarded: metrics.discarded,
      hiddenMs: metrics.hiddenMs,
      foregroundWaitSavedMs: metrics.hiddenMs,
    });
    if (metrics.persist) {
      await persistPlanningThroughput({
        projectPath: input.projectPath,
        wikiDir: input.wikiDir,
        context: "scout-ahead",
      });
    }
    if (controllers.get(input.projectPath)?.controller === controller) {
      controllers.delete(input.projectPath);
    }
  };

  let provisional: RunScoutsResult;
  try {
    provisional = await deps.runScouts({
      decisionSettings,
      slices: input.slices,
      agent,
      cwd: input.cwd,
      signal: controller.signal,
      propose: withScoutCache(proposeSliceScout, {
        dir: scoutCacheDir(input.wikiDir),
        onCache: (result, sliceId) => {
          if (result === "hit") {
            cacheHits += 1;
            recordPlanningThroughput(input.projectPath, {
              kind: "invocation",
              record: avoidedInvocationRecord({
                stage: "scout",
                unit: sliceId,
                agent: input.agent,
                speculative: true,
              }),
            });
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
      // The revalidated results go through the same spine the foreground batch
      // runs — same slice-bounded evidence validation, same Handoff fold, same
      // backlog write. `validSlices` is the live rebuild of exactly the slices
      // these results were scouted from, so the evidence check is at least as
      // strict here as in the foreground lane.
      const folded = await deps.fold({
        decisionSettings,
        lane: "speculative",
        cwd: input.cwd,
        wikiDir: input.wikiDir,
        agent,
        slices: validSlices,
        scouts: validResults,
        map: graph.map,
        planningBrief: brief.text,
        activeDecisions: getState(input.projectPath).planningDecisions,
        pageBudget: input.pageBudget,
        forcedParent,
        signal: controller.signal,
      });
      discarded += folded.ok
        ? folded.discarded
        : validResults.reduce((count, result) => count + result.candidates.length, 0);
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
