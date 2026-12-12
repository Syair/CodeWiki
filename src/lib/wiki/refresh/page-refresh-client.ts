/**
 * Browser transport for incremental Page refresh and explicit Revalidation:
 * one Page at a time from the reader's dialog, and the
 * process-owned batch run behind the Drift dashboard.
 */

import type { AgentSelection } from "@/lib/agents/preferences";
import { postJson, type ActionFailure } from "@/lib/http/action-result";
import { agentSelectionBody } from "@/lib/agents/agents-client";
import {
  withCheckoutRefusal,
  type MissingEvidenceConfirmation,
  type RefusableResult,
} from "@/lib/wiki/placement/checkout-refusal";
import type { RefreshPageResult, RevalidatePageResult } from "./page-refresh";
import type { PageReview } from "./refresh-evidence";
import type { RefreshRunSnapshot } from "./refresh-run";
import { createRunClient } from "@/lib/runs/run-client";

/** A refresh that wrote the Page, or whose Agent found nothing to change. */
type PageRefreshAnswer = Extract<RefreshPageResult, { status: "updated" | "revalidation-required" }>;

/** A Revalidation that attested the Page. */
type PageRevalidationAnswer = Extract<RevalidatePageResult, { status: "revalidated" }>;

/**
 * Every refusal answers its outcome class's status with the server's one
 * wording as `error` (`refreshOutcome`, `revalidationOutcome`), and a
 * Checkout refusal is read off it as `refusal`.
 */
function post<T>(
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<RefusableResult<T>> {
  return postJson<T>(path, body, signal ? { signal } : {}).then(withCheckoutRefusal);
}

/**
 * True when a refresh was refused because only a complete rebuild can repair
 * the Page: a refused body carries the result's own `status` beside `error`.
 */
export function needsFullRepair(failure: ActionFailure): boolean {
  const body = failure.body;
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { status?: unknown }).status === "needs-full-repair"
  );
}

/**
 * Refresh one Page. `confirmation` is a human's Missing-evidence confirmation,
 * re-sent exactly as an `evidence-missing` refusal gave it.
 */
export function runPageRefresh(
  input: {
    slug: string;
    agent: AgentSelection;
    confirmation?: MissingEvidenceConfirmation;
  },
  signal?: AbortSignal,
) {
  return post<PageRefreshAnswer>(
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
 * confirmation, re-sent exactly as an `evidence-missing` refusal
 * gave it.
 */
export function runPageRevalidation(
  slug: string,
  signal?: AbortSignal,
  confirmation?: MissingEvidenceConfirmation,
  review?: PageReview,
) {
  return post<PageRevalidationAnswer>(
    "/api/revalidate/page",
    { slug, confirmation, review },
    signal,
  );
}
