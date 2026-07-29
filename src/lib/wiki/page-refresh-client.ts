import { readActionResponse } from "@/lib/http/action-result";
import type {
  RefreshPageResult,
  RefreshPagesResult,
  RevalidatePageResult,
} from "./page-refresh";

async function post<T>(
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T | { status: "transport-error"; message: string }> {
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

export function runPageRefresh(
  input: { slug: string; agentId: string; model?: string; effort?: string },
  signal?: AbortSignal,
) {
  return post<RefreshPageResult>("/api/refresh/page", input, signal);
}

export function runPageBatchRefresh(
  input: { slugs: string[]; agentId: string; model?: string; effort?: string },
  signal?: AbortSignal,
) {
  return post<RefreshPagesResult>("/api/refresh/pages", input, signal);
}

export function runPageRevalidation(slug: string, signal?: AbortSignal) {
  return post<RevalidatePageResult>(
    "/api/revalidate/page",
    { slug },
    signal,
  );
}
