import { randomUUID } from "node:crypto";
import { mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { generationTimingDir } from "@/lib/wiki/store/layout";
import { ensureWikiCacheDir } from "@/lib/wiki/store/wiki-dir-hygiene";
import type { Agent } from "@/lib/agents/agent";

type GenerationTimingStage = "anchor" | "source-evidence" | "model" | "queue" | "agent-execution" | "references" | "validation" | "evidence-check" | "prepare-publication" | "publish" | "batch-commit" | "categorize";
export type GenerationTiming = { stage: GenerationTimingStage; durationMs: number; attempt?: number };
const GENERATION_TIMING_HISTORY_LIMIT = 100;

/** A report id whose lexical order is its chronological order — pruning sorts on it. */
export function timingReportId(): string {
  return `${Date.now()}-${randomUUID()}`;
}

/**
 * Write one run report to `<dir>/<id>.json`, a timing folder of the wiki dir's
 * cache (`generationTimingDir`, `refreshTimingDir`), and keep only the newest
 * {@link GENERATION_TIMING_HISTORY_LIMIT} in that folder
 * (ADR-0056). Every timed lane — generation, Page refresh — persists through
 * here so they share one retention rule. Best-effort by contract: unwritable
 * telemetry must never discard the work it was observing.
 */
export async function persistTimingReport(
  wikiDir: string,
  dir: string,
  id: string,
  report: unknown,
): Promise<void> {
  try {
    await ensureWikiCacheDir(wikiDir);
    await mkdir(dir, { recursive: true });
    await atomicReplace(join(dir, `${id}.json`), JSON.stringify(report, null, 2));
    const files = (await readdir(dir)).filter((name) => /^\d+-[\da-f-]+\.json$/.test(name)).sort().reverse();
    await Promise.all(files.slice(GENERATION_TIMING_HISTORY_LIMIT).map((name) => unlink(join(dir, name)).catch(() => {})));
  } catch { /* Unwritable telemetry must not discard a generated Page. */ }
}

/** Bounded history of observed phases. No source, prompts, or credentials. */
export function createGenerationTiming(input: {
  wikiDir: string;
  agent: Pick<Agent, "id" | "model" | "effort">;
  kind?: "page" | "group" | "batch";
  parentId?: string;
  onTiming?: (event: GenerationTiming) => void;
}) {
  const started = performance.now();
  const id = timingReportId();
  const report = {
    version: 1, id, parentId: input.parentId, kind: input.kind ?? "page", startedAt: new Date().toISOString(),
    agent: { id: input.agent.id, model: input.agent.model, effort: input.agent.effort },
    status: "running", elapsedMs: 0, updatedAt: "",
    stages: [] as GenerationTiming[], droppedTimings: 0,
    evidence: { requested: 0, included: 0, omitted: 0 },
  };
  const record = (event: GenerationTiming) => {
    const value = { ...event, durationMs: Math.max(0, Math.round(event.durationMs)) };
    if (report.stages.length < 64) report.stages.push(value);
    else report.droppedTimings++;
    try { input.onTiming?.(value); } catch { /* Observation cannot fail generation. */ }
  };
  return {
    id,
    record,
    evidence(counts: { requested: number; included: number; omitted: number }) {
      report.evidence = { requested: counts.requested, included: counts.included, omitted: counts.omitted };
    },
    async measure<T>(stage: GenerationTimingStage, work: () => Promise<T>, attempt?: number): Promise<T> {
      const start = performance.now();
      try { return await work(); }
      finally { record({ stage, durationMs: performance.now() - start, ...(attempt === undefined ? {} : { attempt }) }); }
    },
    async finish(status: "prepared" | "completed" | "failed" | "cancelled") {
      report.status = status;
      report.elapsedMs = Math.max(0, Math.round(performance.now() - started));
      report.updatedAt = new Date().toISOString();
      await persistTimingReport(input.wikiDir, generationTimingDir(input.wikiDir), id, report);
    },
  };
}
