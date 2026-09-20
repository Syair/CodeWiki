/** Browser-safe metadata. Provider implementations and credentials remain server-side. */
export const DECISION_PROVIDERS = [{
  id: "typesafe",
  name: "TypeSafe",
  credentialEnv: "TYPESAFE_API_KEY",
  models: [{ id: "jev-1.13.0", name: "Jev 1.13.0", consolidation: { minConfidence: 0.9, minProbability: 0.95, version: "consolidation-v1" } }],
}] as const;
