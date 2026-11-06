import { z } from "zod";
import { DECISION_PROVIDERS, DECISION_TASKS, type DecisionTask } from "./catalog";

const mode = z.enum(["off", "shadow", "active"]);
type Mode = z.infer<typeof mode>;

/** One value per decision task, so no task-keyed shape re-lists the tasks. */
function perTask<T>(value: T): Record<DecisionTask, T> {
  return Object.fromEntries(DECISION_TASKS.map((task) => [task, value])) as Record<DecisionTask, T>;
}

export const DecisionSettingsSchema = z.object({
  version: z.literal(2),
  provider: z.string(),
  model: z.string(),
  tasks: z.object(perTask(mode)).strict(),
}).strict().refine((value) => DECISION_PROVIDERS.some((provider) =>
  provider.id === value.provider && provider.models.some((model) => model.id === value.model)),
{ message: "Unknown decision provider or model" });
export type DecisionSettings = z.infer<typeof DecisionSettingsSchema>;
export const DEFAULT_DECISION_SETTINGS: DecisionSettings = {
  version: 2, provider: "typesafe", model: "jev-1.13.0",
  tasks: perTask<Mode>("off"),
};
/** Migrate only the old consumer; installing new capabilities never enables them. */
export const StoredDecisionSettingsSchema = z.union([
  DecisionSettingsSchema,
  z.object({ version: z.literal(1), enabled: z.boolean(), mode: z.enum(["shadow", "active"]),
    provider: z.string(), model: z.string() }).strict().transform((old): DecisionSettings => ({
      version: 2 as const, provider: old.provider, model: old.model,
      tasks: { ...perTask<Mode>("off"), consolidation: old.enabled ? old.mode : "off" },
    })).pipe(DecisionSettingsSchema),
]);
export function decisionsEnabled(settings: DecisionSettings): boolean {
  return DECISION_TASKS.some((task) => settings.tasks[task] !== "off");
}
