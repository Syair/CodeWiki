import { readActionResponse } from "@/lib/http/action-result";
import type {
  RefreshPageResult,
  RevalidatePageResult,
} from "./page-refresh";
import type { RefreshRunSnapshot } from "./refresh-run";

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

export function runPageRefresh(
  input: { slug: string; agentId: string; model?: string; effort?: string },
  signal?: AbortSignal,
) {
  return post<RefreshPageResult>("/api/refresh/page", input, signal);
}

export function runPageBatchRefresh(
  input: { slugs: string[]; agentId: string; model?: string; effort?: string },
) {
  return post<RefreshRunSnapshot>("/api/refresh/pages", input);
}

async function readRun(
  method: "GET" | "DELETE",
): Promise<{ run: RefreshRunSnapshot | null } | RefreshTransportError> {
  try {
    const response = await fetch("/api/refresh/pages", {
      method,
      cache: "no-store",
    });
    if (!response.ok) {
      const result = await readActionResponse(response);
      return {
        status: "transport-error",
        message: result.ok ? `Request failed (${response.status})` : result.error,
      };
    }
    return (await response.json()) as { run: RefreshRunSnapshot | null };
  } catch (error) {
    return {
      status: "transport-error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export function readPageBatchRefresh() {
  return readRun("GET");
}

export function cancelPageBatchRefresh() {
  return readRun("DELETE");
}

export function runPageRevalidation(slug: string, signal?: AbortSignal) {
  return post<RevalidatePageResult>(
    "/api/revalidate/page",
    { slug },
    signal,
  );
}
