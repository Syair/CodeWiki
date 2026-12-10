import { ZodError } from "zod";
import { OperationError, type FailureOutcome } from "@/lib/outcome";
import { WORKSPACE_DIR_VARIABLE, WorkspaceNotConfiguredError } from "@/lib/wiki/workspace/workspace-map-agent";
import { explainWorkspaceImpact, MAX_IMPACT_DIFF_BYTES, summarizeWorkspaceImpact, summarizeWorkspaceImpactAt } from "@/lib/wiki/workspace-impact";

export { MAX_IMPACT_DIFF_BYTES, WORKSPACE_IMPACT_VERSION } from "@/lib/wiki/workspace-impact/schema";

// JSON escaping can use six bytes for one input byte. Leave room for the envelope.
export const MAX_IMPACT_REQUEST_BYTES = 6 * MAX_IMPACT_DIFF_BYTES + 16 * 1024;
export const MAX_IMPACT_DETAIL_REQUEST_BYTES = 16 * 1024;
export const IMPACT_INPUT_TIMEOUT_MS = 10000;

type ImpactOperationOptions = { signal?: AbortSignal; workspaceLocation?: string };
type WorkspaceImpactFailure = { code: FailureOutcome | "configuration" | "internal"; message: string };

/** Only operation-owned messages cross transports; SDK and Zod issues can echo caller input. */
export function workspaceImpactFailure(error: unknown): WorkspaceImpactFailure {
  if (error instanceof WorkspaceNotConfiguredError) {
    return { code: "configuration", message: `Set ${WORKSPACE_DIR_VARIABLE} to a Workspace save directory.` };
  }
  if (error instanceof OperationError) return { code: error.outcome, message: error.message };
  if (error instanceof ZodError) return { code: "bad-request", message: "Invalid Workspace impact V1 request." };
  return { code: "internal", message: "Workspace impact failed unexpectedly." };
}

function requestError(error: unknown): never {
  // Schema failures may include arbitrary caller-supplied keys. Keep them out of the wire error.
  if (error instanceof ZodError) throw new OperationError("bad-request", "Invalid Workspace impact V1 request. Check the version, scope, input, ids and limits.");
  throw error;
}

export function workspaceImpactSummaryOp(raw: unknown, options: ImpactOperationOptions = {}) {
  const { workspaceLocation, signal } = options;
  return (workspaceLocation === undefined ? summarizeWorkspaceImpact(raw, { signal })
    : summarizeWorkspaceImpactAt(workspaceLocation, raw, { signal })).catch(requestError);
}

export function workspaceImpactDetailOp(raw: unknown, options: ImpactOperationOptions = {}) {
  return explainWorkspaceImpact(raw, options).catch(requestError);
}
