import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Agent } from "@/lib/agents/agent";
import { OperationError } from "@/lib/outcome";
import type { GitPort } from "@/lib/git";
import { surveyPath } from "@/lib/wiki/store/layout";
import { buildCoverageGraph } from "@/lib/wiki/coverage/coverage";
import {
  buildAreaRefreshPlan,
  type AreaRefreshPlan,
  type AreaRefreshStrategy,
} from "./refresh-areas";
import { nameAreas } from "@/lib/wiki/planning/area-outline";
import type { WikiTarget } from "@/lib/wiki/store/target";

export type NamedNewArea = {
  key: string;
  title: string;
  purpose: string;
  files: string[];
};

export type AreaRefreshPreview = AreaRefreshPlan & {
  token: string;
  namedNewAreas: NamedNewArea[];
};

export function areaRefreshToken(plan: AreaRefreshPlan): string {
  return createHash("sha256")
    .update(JSON.stringify(plan))
    .digest("hex")
    .slice(0, 20);
}

async function surveyContext(wikiDir: string): Promise<string> {
  try {
    return await readFile(surveyPath(wikiDir), "utf8");
  } catch {
    return "No saved Survey is available. Name each Area from its member file paths.";
  }
}

/**
 * Build a read-only Refresh Areas proposal. The import graph draws every
 * boundary; the Agent is invoked only when a genuinely new Area needs a name.
 * A proposal that cannot be named (no Agent given, or its answer unusable)
 * is a `conflict` refusal; anything else thrown is a fault, not the caller's.
 */
export async function previewAreaRefresh(input: {
  target: WikiTarget;
  strategy: AreaRefreshStrategy;
  agent?: Agent;
  /** The git port the graph is read through; commit must be given the same one. */
  git?: GitPort;
}): Promise<AreaRefreshPreview> {
  const graph = await buildCoverageGraph(input.target, { git: input.git });
  const plan = buildAreaRefreshPlan(graph, input.strategy);
  let namedNewAreas: NamedNewArea[] = [];

  if (plan.newAreas.length > 0) {
    if (!input.agent) {
      throw new OperationError("conflict", "An Agent is required to name new Areas");
    }
    const named = await nameAreas({
      areas: plan.newAreas.map((area, id) => ({ id, files: area.files })),
      survey: await surveyContext(input.target.wikiDir),
      agent: input.agent,
      cwd: input.target.cwd,
    });
    if (!named.ok) throw new OperationError("conflict", named.error);
    const namesById = new Map(named.names.map((name) => [name.id, name]));
    namedNewAreas = plan.newAreas.map((area, id) => {
      const name = namesById.get(id);
      if (!name) throw new OperationError("conflict", `Agent did not name ${area.key}`);
      return {
        key: area.key,
        title: name.title,
        purpose: name.purpose,
        files: area.files,
      };
    });
  }

  return { ...plan, token: areaRefreshToken(plan), namedNewAreas };
}
