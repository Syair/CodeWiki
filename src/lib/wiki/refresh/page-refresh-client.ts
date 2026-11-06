/**
 * Browser transport for incremental Page refresh and explicit Revalidation
 * (ADR-0039): one Page at a time from the reader's dialog, and the
 * process-owned batch run behind the Drift dashboard.
 */

import type { AgentSelection } from "@/lib/agents/preferences";
import { postJson, type ActionResult } from "@/lib/http/action-result";
import { agentSelectionBody } from "@/lib/agents/agents-client";
import type { MissingEvidenceConfirmation } from "@/lib/wiki/placement/checkout-refusal";
import type { RefreshPageResult, RevalidatePageResult } from "./page-refresh";
import type { RefreshRunSnapshot } from "./refresh-run";
import { createRunClient } from "@/lib/runs/run-client";

/**
 * A request that never produced a result, folded into the result unions below
 * so a surface words every outcome from one `status` switch. It is the shared
 * transport failure (`ActionFailure`) under that discriminant, not a second
 * failure type: `aborted` marks the caller's own cancel.
 */
export type RefreshTransportError = {
  status: "transport-error";
  message: string;
  aborted?: boolean;
};

async function post<T>(
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T | RefreshTransportError> {
  const result: ActionResult<T> = await postJson<T>(path, body, signal ? { signal } : {});
  if (result.ok) return result.data;
  // A refusal answers its outcome class's status with the result's own fields
  // beside `error`, so the result is read back as the union it is.
  if (isResultBody(result.body)) return result.body as T;
  return {
    status: "transport-error",
    message: result.error,
    ...(result.aborted ? { aborted: true } : {}),
  };
}

function isResultBody(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    typeof (body as { status?: unknown }).status === "string"
  );
}

/**
 * Refresh one Page. `confirmation` is a human's Missing-evidence confirmation
 * (ADR-0059), re-sent exactly as an `evidence-missing` refusal gave it.
 */
export function runPageRefresh(
  input: {
    slug: string;
    agent: AgentSelection;
    confirmation?: MissingEvidenceConfirmation;
  },
  signal?: AbortSignal,
) {
  return post<RefreshPageResult>(
    "/api/refresh/page",
    {
      slug: input.slug,
      ...agentSelectionBody(input.agent),
      ...(input.confirmation ? { confirmation: input.confirmation } : {}),
    },
    signal,
  );
}

/** A batch, with the Maintenance selection the surface shows. */
export type PageBatchRefreshStart = { slugs: string[]; agent: AgentSelection };

/**
 * Batch refresh is a process-owned run like generation and Categorization, so
 * it speaks the shared three-verb transport rather than a private GET/DELETE
 * of its own (COD-196). Single-page refresh above stays a plain POST: it has
 * no run to reattach to.
 */
export const pageBatchRefreshClient = createRunClient<
  RefreshRunSnapshot,
  PageBatchRefreshStart
>("/api/refresh/pages", ({ slugs, agent }) => ({ slugs, ...agentSelectionBody(agent) }));

/**
 * Revalidate one Page. `confirmation` is a human's Missing-evidence
 * confirmation (ADR-0059), re-sent exactly as an `evidence-missing` refusal
 * gave it.
 */
export function runPageRevalidation(
  slug: string,
  signal?: AbortSignal,
  confirmation?: MissingEvidenceConfirmation,
) {
  return post<RevalidatePageResult>(
    "/api/revalidate/page",
    confirmation ? { slug, confirmation } : { slug },
    signal,
  );
}
