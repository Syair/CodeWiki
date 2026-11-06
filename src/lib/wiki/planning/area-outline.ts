/**
 * Round-1 area-outline orchestrator (ADR-0022, COD-38).
 *
 * Ties the pieces together: build the authoritative code-graph partition
 * (COD-37), persist it, then drive a naming agent to title each Area and turn
 * the result into overview `ProposedPage`s that flow through the existing
 * review + batch machinery. The agent call is injected so the loop is testable
 * without spawning a real CLI agent.
 */

import type { Agent } from "@/lib/agents/agent";
import type { GitPort } from "@/lib/git";
import type { BootstrapProposedPage } from "./outline-schema";
import { extractJson } from "@/lib/wiki/page/extract";
import { generateValidatedJson } from "@/lib/agents/agent-json";
import type { Area } from "@/lib/code/graph/cluster";
import type { GodNode } from "@/lib/code/graph/god-nodes";
import type { ImportCycle } from "@/lib/code/graph/cycles";
import {
  buildCodeGraphAreas,
  toArtifact,
  writeClustersArtifact,
  type CodeGraphProgress,
  type CodeGraphBuildOptions,
} from "./area-clusters";
import {
  AreaNamesSchema,
  areasToProposedPages,
  buildAreaNamingPrompt,
  validateAreaNames,
  type AreaName,
} from "./area-naming";

type NameAreasResult =
  | { ok: true; pages: BootstrapProposedPage[]; names: AreaName[] }
  | { ok: false; error: string };

type AreaOutlineResult =
  | { ok: true; pages: BootstrapProposedPage[]; names: AreaName[]; areas: Area[]; fileCount: number }
  | { ok: false; error: string };

/** Progress emitted by the bootstrap's graph, naming, and persistence stages. */
type AreaOutlineProgress = CodeGraphProgress | {
  stage: "proposing" | "validating" | "saving";
  completed?: number;
  total?: number;
  activeUnits?: string[];
  candidateCount?: number;
};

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
  /** Semantic stage callback for long-running bootstrap progress. */
  onProgress?: (progress: AreaOutlineProgress) => void;
  /** Called when naming output needs a validation retry. */
  onValidationRetry?: () => void;
}): Promise<NameAreasResult> {
  const outcome = await generateValidatedJson<
    { areas: AreaName[] },
    { pages: BootstrapProposedPage[]; names: AreaName[] }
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
    extract: (stdout) => extractJson(stdout, { requiredKey: "areas" }),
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
    onAttempt: () => input.onProgress?.({ stage: "proposing", completed: 0, total: 1 }),
    onValidationRetry: input.onValidationRetry,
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
  /** Injected git for the graph walk; defaults to the system git. */
  git?: GitPort;
  /** Wiki output dir where `.clusters.json` is persisted (ADR-0023). */
  wikiDir: string;
  survey: string;
  agent: Agent;
  partition?: CodeGraphBuildOptions;
  maxAttempts?: number;
  now?: Date;
  signal?: AbortSignal;
  /** Live stdout sink for progress UIs. */
  onChunk?: (chunk: string) => void;
  /** Semantic stage callback for graph, naming, and persistence progress. */
  onProgress?: (progress: AreaOutlineProgress) => void;
  /** Called when naming output needs a validation retry. */
  onValidationRetry?: () => void;
}): Promise<AreaOutlineResult> {
  const { areas, fileCount, godNodes, cycles } = await buildCodeGraphAreas({
    cwd: input.cwd,
    // Same persisted graph artifact live Coverage reads (COD-197): bootstrap
    // warms it rather than paying for a private parse of the same tree.
    wikiDir: input.wikiDir,
    git: input.git,
    options: input.partition,
    onProgress: input.onProgress,
  });
  if (areas.length === 0) {
    return {
      ok: false,
      error:
        "Code-graph produced no Areas (no-resolvable-imports) — no resolvable intra-repo imports found; add supported source imports or configure tsconfig/jsconfig paths.",
    };
  }
  input.onProgress?.({ stage: "saving", completed: 0, total: 1, activeUnits: ["clusters"] });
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
    onProgress: input.onProgress,
    onValidationRetry: input.onValidationRetry,
  });
  if (!named.ok) return named;
  return { ok: true, pages: named.pages, names: named.names, areas, fileCount };
}
