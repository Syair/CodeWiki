import { z } from "zod";
import { DECISION_PROVIDERS } from "./catalog";

export const DECISION_TASKS = ["consolidation", "frontierAlias", "scoutContext"] as const;
export type DecisionTask = typeof DECISION_TASKS[number];
const mode = z.enum(["off", "shadow", "active"]);
export const DecisionSettingsSchema = z.object({
  version: z.literal(2),
  provider: z.string(),
  model: z.string(),
  tasks: z.object({ consolidation: mode, frontierAlias: mode, scoutContext: mode }).strict(),
}).strict().refine((value) => DECISION_PROVIDERS.some((provider) =>
  provider.id === value.provider && provider.models.some((model) => model.id === value.model)),
{ message: "Unknown decision provider or model" });
export type DecisionSettings = z.infer<typeof DecisionSettingsSchema>;
export const DEFAULT_DECISION_SETTINGS: DecisionSettings = {
  version: 2, provider: "typesafe", model: "jev-1.13.0",
  tasks: { consolidation: "off", frontierAlias: "off", scoutContext: "off" },
};
/** Migrate only the old consumer; installing new capabilities never enables them. */
export const StoredDecisionSettingsSchema = z.union([
  DecisionSettingsSchema,
  z.object({ version: z.literal(1), enabled: z.boolean(), mode: z.enum(["shadow", "active"]),
    provider: z.string(), model: z.string() }).strict().transform((old): DecisionSettings => ({
      version: 2 as const, provider: old.provider, model: old.model,
      tasks: { consolidation: old.enabled ? old.mode : "off" as const,
        frontierAlias: "off" as const, scoutContext: "off" as const },
    })).pipe(DecisionSettingsSchema),
]);
export function decisionsEnabled(settings: DecisionSettings): boolean {
  return DECISION_TASKS.some((task) => settings.tasks[task] !== "off");
}
