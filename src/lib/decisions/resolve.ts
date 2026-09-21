import { getProviderCredential } from "@/lib/agents/credentials";
import type { DecisionProvider } from "./provider";
import { decisionsEnabled, type DecisionSettings } from "./settings";
import { createTypeSafeProvider } from "./typesafe";

// Register new adapters here; feature callers only depend on DecisionProvider.
const factories: Record<string, (model: string) => Promise<DecisionProvider | null>> = {
  typesafe: async (model) => {
    const credential = await getProviderCredential("typesafe");
    return credential ? createTypeSafeProvider({ apiKey: credential.apiKey, model }) : null;
  },
};
export async function resolveDecisionProvider(settings: DecisionSettings): Promise<DecisionProvider | null> {
  if (!decisionsEnabled(settings)) return null;
  return factories[settings.provider]?.(settings.model) ?? null;
}
