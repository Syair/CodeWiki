/**
 * Round-1 area-outline orchestrator (ADR-0022, COD-38).
 *
 * Ties the pieces together: build the authoritative code-graph partition
 * (COD-37), persist it, then drive a naming agent to title each Area and turn
 * the result into overview `ProposedPage`s that flow through the existing
 * review + batch machinery. The agent call is injected so the loop is testable
 * without spawning a real CLI agent.
 */

import type { Agent } from "@/lib/agents";
import type { ProposedPage } from "../outline-schema";
import type { Area, PartitionOptions } from "./cluster";
import { buildCodeGraphAreas, toArtifact, writeClustersArtifact } from "./build";
import {
  AreaNamesSchema,
  areasToProposedPages,
  buildAreaNamingPrompt,
  validateAreaNames,
  type AreaName,
} from "./area-naming";

export type NameAreasResult =
  | { ok: true; pages: ProposedPage[]; names: AreaName[] }
  | { ok: false; error: string };

export type AreaOutlineResult =
  | { ok: true; pages: ProposedPage[]; names: AreaName[]; areas: Area[]; fileCount: number }
  | { ok: false; error: string };

/** First fenced ```json block (or a labeled one, or raw `{`), else null. */
export function extractJsonBlock(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const labeled = /```json\s*\n([\s\S]*?)\n?```/i.exec(trimmed);
  if (labeled) return labeled[1].trim();
  const fence = /```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?```/.exec(trimmed);
  if (fence) return fence[1].trim();
  if (trimmed.startsWith("{")) return trimmed;
  return null;
}

/**
 * Drive the naming agent over a fixed set of Areas, retrying on extraction /
 * schema / title-rule failures. Pure aside from the injected `invoke`.
 */
export async function nameAreas(input: {
  areas: Area[];
  survey: string;
  agent: Agent;
  maxAttempts?: number;
  signal?: AbortSignal;
  /** Working dir for the agent run (the target codebase). */
  cwd?: string;
  /** Live stdout sink for progress UIs. */
  onChunk?: (chunk: string) => void;
}): Promise<NameAreasResult> {
  const maxAttempts = input.maxAttempts ?? 2;
  let errors: string[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const prompt = buildAreaNamingPrompt({
      areas: input.areas,
      survey: input.survey,
      validationErrors: errors.length > 0 ? errors : undefined,
    });
    const res = await input.agent.invoke(prompt, {
      cwd: input.cwd,
      signal: input.signal,
      onChunk: input.onChunk,
    });
    if (input.signal?.aborted) return { ok: false, error: "Cancelled" };
    if (res.code !== 0) {
      return {
        ok: false,
        error: `Naming agent exited with code ${res.code}${res.stderr ? `: ${res.stderr.trim()}` : ""}`,
      };
    }

    const json = extractJsonBlock(res.stdout);
    if (!json) {
      errors = ["Could not extract a JSON block from the agent output."];
      continue;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(json);
    } catch (e) {
      errors = [`JSON failed to parse: ${e instanceof Error ? e.message : String(e)}`];
      continue;
    }
    const parsed = AreaNamesSchema.safeParse(parsedJson);
    if (!parsed.success) {
      errors = parsed.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`);
      continue;
    }
    const titleIssues = validateAreaNames(parsed.data.areas);
    if (titleIssues.length > 0) {
      errors = titleIssues;
      continue;
    }
    const pages = areasToProposedPages(input.areas, parsed.data.areas);
    if (pages.length === 0) {
      errors = ["No Areas matched a name — every Area id must be named."];
      continue;
    }
    return { ok: true, pages, names: parsed.data.areas };
  }

  return {
    ok: false,
    error: `Area naming failed after ${maxAttempts} attempts${errors.length ? `: ${errors.join("; ")}` : ""}`,
  };
}

/**
 * Full Round-1 producer: partition the repo on disk, persist the cluster
 * artifact, then name the Areas. Returns overview ProposedPages on success.
 */
export async function produceAreaOutline(input: {
  cwd: string;
  /** Wiki output dir where `.clusters.json` is persisted (ADR-0023). */
  wikiDir: string;
  survey: string;
  agent: Agent;
  partition?: PartitionOptions & { alias?: Record<string, string> };
  maxAttempts?: number;
  now?: Date;
  signal?: AbortSignal;
  /** Live stdout sink for progress UIs. */
  onChunk?: (chunk: string) => void;
}): Promise<AreaOutlineResult> {
  const { areas, fileCount } = await buildCodeGraphAreas(input.cwd, input.partition);
  if (areas.length === 0) {
    return {
      ok: false,
      error: "Code-graph produced no Areas — no resolvable intra-repo imports found.",
    };
  }
  await writeClustersArtifact(input.wikiDir, toArtifact(areas, fileCount, input.now ?? new Date()));

  const named = await nameAreas({
    areas,
    survey: input.survey,
    agent: input.agent,
    maxAttempts: input.maxAttempts,
    signal: input.signal,
    cwd: input.cwd,
    onChunk: input.onChunk,
  });
  if (!named.ok) return named;
  return { ok: true, pages: named.pages, names: named.names, areas, fileCount };
}
