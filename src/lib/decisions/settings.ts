import { z } from "zod";
import { DECISION_PROVIDERS } from "./catalog";

export const DecisionSettingsSchema = z.object({
  version: z.literal(1),
  enabled: z.boolean(),
  mode: z.enum(["shadow", "active"]),
  provider: z.string(),
  model: z.string(),
}).strict().refine((value) => DECISION_PROVIDERS.some((provider) =>
  provider.id === value.provider && provider.models.some((model) => model.id === value.model)),
{ message: "Unknown decision provider or model" });
export type DecisionSettings = z.infer<typeof DecisionSettingsSchema>;
export const DEFAULT_DECISION_SETTINGS: DecisionSettings = {
  version: 1, enabled: false, mode: "shadow", provider: "typesafe", model: "jev-1.13.0",
};
