/**
 * The decision tasks: the one list every task-keyed shape derives from (the
 * settings' per-task modes and defaults, the review report, and each model's
 * gate below), so adding a task is one entry here plus its gates.
 */
export const DECISION_TASKS = ["consolidation", "frontierAlias", "scoutContext"] as const;
export type DecisionTask = typeof DECISION_TASKS[number];

/** The acceptance gate a model's answer must clear for one task. */
type DecisionGate = { minConfidence: number; minProbability: number; version: string };

/** The bounds of one decision pass, whatever the task or model. */
export const DECISION_PASS_LIMITS = {
  /** A pass is an accelerator: past this it yields to the Agent baseline. */
  deadlineMs: 3_000,
  /** Questions one request may carry; more is an input-limit, not a partial pass. */
  maxQuestions: 24,
} as const;

/** Browser-safe metadata. Provider implementations and credentials remain server-side. */
export const DECISION_PROVIDERS = [{
  id: "typesafe",
  name: "TypeSafe",
  credentialEnv: "TYPESAFE_API_KEY",
  models: [{ id: "jev-1.13.0", name: "Jev 1.13.0", consolidation: { minConfidence: 0.9, minProbability: 0.95, version: "consolidation-v1" },
    // Experimental task-specific gates, not calibrated accuracy claims.
    frontierAlias: { minConfidence: 0.95, minProbability: 0.98, version: "frontier-alias-v1" },
    scoutContext: { minConfidence: 0.95, minProbability: 0.98, version: "scout-context-v1" } }],
}] as const satisfies readonly {
  id: string;
  name: string;
  credentialEnv: string;
  models: readonly ({ id: string; name: string } & Record<DecisionTask, DecisionGate>)[];
}[];
