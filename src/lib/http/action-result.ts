/**
 * Reading a mutation endpoint's `fetch` Response into one uniform shape, so the
 * client's action hook decodes every endpoint the same way regardless of which
 * route it hit.
 *
 * The app's routes settled on one failure convention — JSON `{ error: string }`
 * (see `@/app/api/http`) — but the reader stays defensive: a stray plain-text
 * body or a bare status still yields a usable message. Success bodies are JSON
 * (or empty, for 204); a non-JSON success body degrades to `undefined` data
 * rather than throwing.
 */

export type ActionFailure = {
  ok: false;
  error: string;
  /** HTTP status when the server answered; absent for a transport failure. */
  status?: number;
  /** True when the caller's own AbortSignal ended the request. */
  aborted?: boolean;
};

export type ActionResult<T> = { ok: true; data: T } | ActionFailure;

export async function readActionResponse<T>(
  res: Response,
): Promise<ActionResult<T>> {
  const raw = await res.text();
  if (res.ok) {
    return { ok: true, data: (raw ? safeJson(raw) : undefined) as T };
  }
  return { ok: false, error: errorMessage(raw, res.status), status: res.status };
}

/**
 * The whole request, not just the response: `fetch` + {@link readActionResponse}
 * with the network failure folded into the same `ActionResult`. Every
 * hand-rolled `fetch(...)` / `res.ok` / `res.json()` triple in the client was a
 * fresh chance to disagree about what an error message is — a bare status here,
 * a `body.error` there, an unhandled `TypeError` on a dropped connection. This
 * never throws, so a caller branches once on `ok` and nothing else.
 *
 * `body` is the *value* to send: it is JSON-stringified and given the header,
 * so callers stop repeating that pair. Pass a string/FormData/etc. through
 * `init.body` instead when a route wants a non-JSON payload.
 */
export async function fetchJson<T>(
  input: string,
  init: Omit<RequestInit, "body"> & { body?: unknown } = {},
): Promise<ActionResult<T>> {
  const { body, headers, ...rest } = init;
  try {
    const res = await fetch(input, {
      ...rest,
      ...(body === undefined
        ? { ...(headers ? { headers } : {}) }
        : {
            headers: { "Content-Type": "application/json", ...headers },
            body: JSON.stringify(body),
          }),
    });
    return await readActionResponse<T>(res);
  } catch (err) {
    // An abort is the caller's own doing, not a failure to report: it is
    // flagged so a superseded request can be dropped silently.
    if (err instanceof Error && err.name === "AbortError") {
      return { ok: false, error: "Cancelled", aborted: true };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** A read that must not be served from the browser cache. */
export function getJson<T>(
  input: string,
  init: Omit<RequestInit, "body" | "method"> = {},
): Promise<ActionResult<T>> {
  return fetchJson<T>(input, { cache: "no-store", ...init });
}

/** A JSON mutation: the method plus the body/header pair, in one call. */
export function postJson<T>(
  input: string,
  body: unknown,
  init: Omit<RequestInit, "body" | "method"> = {},
): Promise<ActionResult<T>> {
  return fetchJson<T>(input, { ...init, method: "POST", body });
}

/** Extract a failure message: the `{ error }` field, else any text body, else
 *  a bare status line. */
function errorMessage(raw: string, status: number): string {
  const parsed = raw ? safeJson(raw) : undefined;
  if (parsed && typeof parsed === "object" && "error" in parsed) {
    const err = (parsed as { error: unknown }).error;
    if (typeof err === "string" && err) {
      // Some 400s (e.g. outline/edit's zod failures) carry a per-field `issues`
      // list; fold it into the message so that detail isn't dropped.
      const issues = (parsed as { issues?: unknown }).issues;
      if (Array.isArray(issues) && issues.length > 0) {
        return `${err}: ${issues.join("; ")}`;
      }
      return err;
    }
  }
  const trimmed = raw.trim();
  if (trimmed) return trimmed;
  return `Request failed (${status})`;
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
