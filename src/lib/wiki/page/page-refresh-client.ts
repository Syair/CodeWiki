import { readActionResponse } from "@/lib/http/action-result";
import { createRunClient } from "@/lib/wiki/runtime/run-client";
import type {
  RefreshPageResult,
  RevalidatePageResult,
} from "./page-refresh";
import type { RefreshRunSnapshot } from "@/lib/wiki/freshness/refresh-run";
import type { MissingEvidenceConfirmation } from "@/lib/wiki/publish/checkout-refusal";

export type RefreshTransportError = {
  status: "transport-error";
  message: string;
};

async function post<T>(
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T | RefreshTransportError> {
  try {
    const response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const result = await readActionResponse(response);
      return {
        status: "transport-error",
        message: result.ok ? `Request failed (${response.status})` : result.error,
      };
    }
    return (await response.json()) as T;
  } catch (err) {
    if ((err as Error).name === "AbortError") {
      return { status: "transport-error", message: "Cancelled" };
    }
    return {
      status: "transport-error",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Refresh one Page. `confirmation` is a human's Missing-evidence confirmation
 * (ADR-0059), re-sent exactly as an `evidence-missing` refusal gave it.
 */
export function runPageRefresh(
  input: {
    slug: string;
    agentId: string;
    model?: string;
    effort?: string;
    confirmation?: MissingEvidenceConfirmation;
  },
  signal?: AbortSignal,
) {
  return post<RefreshPageResult>("/api/refresh/page", input, signal);
}

export type PageBatchRefreshStart = {
  slugs: string[];
  agentId: string;
  model?: string;
  effort?: string;
};

/**
 * Batch refresh is a process-owned run like generation and Categorization, so
 * it speaks the shared three-verb transport rather than a private GET/DELETE
 * of its own (COD-196). Single-page refresh above stays a plain POST: it has
 * no run to reattach to.
 */
export const pageBatchRefreshClient = createRunClient<
  RefreshRunSnapshot,
  PageBatchRefreshStart
>("/api/refresh/pages");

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
