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
import { generateValidatedJson } from "../agent-json";
import type { Area, PartitionOptions } from "./cluster";
import type { GodNode } from "./god-nodes";
import type { ImportCycle } from "./cycles";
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
 * schema / title-rule failures. The validate/retry loop is the shared
 * `generateValidatedJson` (COD-46); this only supplies the naming specifics —
 * prompt, schema, and the title-rule + page-shaping transform.
 */
export async function nameAreas(input: {
  areas: Area[];
  survey: string;
  /** Load-bearing files mined from the import graph (COD-51), advisory naming context. */
  godNodes?: GodNode[];
  /** Import cycles mined from the import graph (COD-50), advisory naming context. */
  cycles?: ImportCycle[];
  agent: Agent;
  maxAttempts?: number;
  signal?: AbortSignal;
  /** Working dir for the agent run (the target codebase). */
  cwd?: string;
  /** Live stdout sink for progress UIs. */
  onChunk?: (chunk: string) => void;
}): Promise<NameAreasResult> {
  const outcome = await generateValidatedJson<
    { areas: AreaName[] },
    { pages: ProposedPage[]; names: AreaName[] }
  >({
    agent: input.agent,
    label: "Naming",
    buildPrompt: (validationErrors) =>
      buildAreaNamingPrompt({
        areas: input.areas,
        survey: input.survey,
        godNodes: input.godNodes,
        cycles: input.cycles,
        validationErrors: validationErrors.length > 0 ? validationErrors : undefined,
      }),
    extract: extractJsonBlock,
    schema: AreaNamesSchema,
    transform: (data) => {
      const titleIssues = validateAreaNames(data.areas);
      if (titleIssues.length > 0) return { errors: titleIssues };
      const pages = areasToProposedPages(input.areas, data.areas);
      if (pages.length === 0) {
        return { errors: ["No Areas matched a name — every Area id must be named."] };
      }
      return { value: { pages, names: data.areas } };
    },
    maxAttempts: input.maxAttempts,
    cwd: input.cwd,
    signal: input.signal,
    onChunk: input.onChunk,
  });
  if (!outcome.ok) return { ok: false, error: outcome.error };
  return { ok: true, pages: outcome.value.pages, names: outcome.value.names };
}

/**
 * The code-graph bootstrap — the one deep module for Round 1 (COD-46). Repo path
 * in, Areas out: partition the repo on disk (Louvain over the import graph),
 * persist the `.clusters.json` artifact, then drive the naming agent. Stage
 * order (build → persist → name) lives here and nowhere else; callers see a
 * single interface that matches `area-outline.integration.test.ts`.
 */
export async function bootstrapCodeGraph(input: {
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
  const { areas, fileCount, godNodes, cycles } = await buildCodeGraphAreas(
    input.cwd,
    input.partition,
  );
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
    godNodes,
    cycles,
    agent: input.agent,
    maxAttempts: input.maxAttempts,
    signal: input.signal,
    cwd: input.cwd,
    onChunk: input.onChunk,
  });
  if (!named.ok) return named;
  return { ok: true, pages: named.pages, names: named.names, areas, fileCount };
}
