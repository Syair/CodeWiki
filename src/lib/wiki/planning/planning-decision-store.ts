/**
 * Where explicit personal Planning decisions persist (ADR-0034): the
 * machine-local per-project state beside the registry, never the wiki.
 * Whatever is stored is validated on read, so a decision written by another
 * version, or edited by hand, is dropped rather than trusted.
 */

import { z } from "zod";
import {
  readProjectState,
  updateProjectState,
  type ProjectStateSlot,
} from "@/lib/projects/project-state";
import { PLANNING_DECISION_REASONS, type PlanningDecision } from "./planning-contract";
import { PAGE_TYPES } from "@/lib/wiki/page/schema";

const PlanningDecisionSchema = z.object({
  key: z.string(),
  title: z.string(),
  type: z.enum(PAGE_TYPES),
  reason: z.enum(PLANNING_DECISION_REASONS),
  matchedPageId: z.string().optional(),
  evidenceHash: z.string(),
  createdAt: z.string(),
}) satisfies z.ZodType<PlanningDecision>;

function parseDecisions(raw: unknown): PlanningDecision[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((item) => {
    const parsed = PlanningDecisionSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

const DECISIONS: ProjectStateSlot<PlanningDecision[]> = {
  name: "planningDecisions",
  parse: parseDecisions,
  legacy: {
    fields: ["planningDecisions"],
    read: (fields) => parseDecisions(fields.planningDecisions),
  },
};

export async function getPlanningDecisions(path: string): Promise<PlanningDecision[]> {
  return (await readProjectState(path, DECISIONS)) ?? [];
}

export async function savePlanningDecision(
  path: string,
  decision: PlanningDecision,
): Promise<void> {
  await updateProjectState(path, DECISIONS, (current = []) => [
    ...current.filter((item) => item.key !== decision.key),
    decision,
  ]);
}

export async function removePlanningDecision(path: string, key: string): Promise<void> {
  await updateProjectState(path, DECISIONS, (current = []) =>
    current.filter((item) => item.key !== key),
  );
}

export async function clearPlanningDecisions(path: string): Promise<void> {
  await updateProjectState(path, DECISIONS, () => []);
}
