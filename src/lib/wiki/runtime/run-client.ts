/**
 * Browser transport for a process-owned run endpoint.
 *
 * Every `run-store` route speaks the same three verbs — POST to start (202 +
 * snapshot), GET to read `{ run }`, DELETE to cancel — so the client is one
 * factory rather than one module per operation.
 *
 * Transport failures come back as a value, never a throw, so a polling caller
 * can decide whether one failed request matters: a dev-server restart mid-run
 * should surface an error, a single dropped poll while the Agent works should
 * not tear the UI down.
 */

import { readActionResponse } from "@/lib/http/action-result";

export type RunTransportError = {
  status: "transport-error";
  message: string;
  /** HTTP status when the server returned a response; absent for network errors. */
  httpStatus?: number;
};

export function isRunTransportError(value: unknown): value is RunTransportError {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as RunTransportError).status === "transport-error"
  );
}

export type RunClient<TSnapshot, TStartBody> = {
  /** Start a run. A 409 (one already in flight) arrives as a transport error. */
  start(body: TStartBody): Promise<TSnapshot | RunTransportError>;
  read(): Promise<{ run: TSnapshot | null } | RunTransportError>;
  cancel(): Promise<{ run: TSnapshot | null } | RunTransportError>;
};

export function createRunClient<TSnapshot, TStartBody = unknown>(
  endpoint: string,
): RunClient<TSnapshot, TStartBody> {
  const request = async <T>(
    method: "POST" | "GET" | "DELETE",
    body?: unknown,
  ): Promise<T | RunTransportError> => {
    try {
      const response = await fetch(endpoint, {
        method,
        cache: "no-store",
        ...(body === undefined
          ? {}
          : {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            }),
      });
      if (!response.ok) {
        const result = await readActionResponse(response);
        return {
          status: "transport-error",
          message: result.ok ? `Request failed (${response.status})` : result.error,
          httpStatus: response.status,
        };
      }
      return (await response.json()) as T;
    } catch (err) {
      return {
        status: "transport-error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  };

  return {
    start: (body) => request<TSnapshot>("POST", body),
    read: () => request<{ run: TSnapshot | null }>("GET"),
    cancel: () => request<{ run: TSnapshot | null }>("DELETE"),
  };
}
