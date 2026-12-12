/**
 * The browser's one HTTP transport. Every client request goes through
 * {@link fetchJson} (or a verb helper below) and comes back as one
 * {@link ActionResult}, so the client has a single failure type whichever
 * route answered. The per-route-family clients (`lib/wiki/*-client.ts` and
 * their siblings) are typed calls on top of this; components hold no `fetch`
 * and no route path.
 *
 * The app's routes settled on one failure convention — JSON `{ error: string }`
 * (see `@/app/api/http-errors`) — but the reader stays defensive: a stray plain-text
 * body or a bare status still yields a usable message. Success bodies are JSON
 * (or empty, for 204); a non-JSON success body degrades to `undefined` data
 * rather than throwing.
 */

import { PROJECT_CHECKOUT_HEADER, PROJECT_ID_HEADER, projectSegmentOfPath, tabCheckout } from "./project-header";

export type ActionFailure = {
  ok: false;
  error: string;
  /** HTTP status when the server answered; absent for a transport failure. */
  status?: number;
  /** True when the caller's own AbortSignal ended the request. */
  aborted?: boolean;
  /**
   * The failure body as parsed JSON, for a route that puts structured fields
   * beside `error` (a Checkout refusal). Absent when the body was
   * empty or not JSON.
   */
  body?: unknown;
};

export type ActionResult<T> = { ok: true; data: T } | ActionFailure;

export async function readActionResponse<T>(
  res: Response,
): Promise<ActionResult<T>> {
  const raw = await res.text();
  if (res.ok) {
    return { ok: true, data: (raw ? safeJson(raw) : undefined) as T };
  }
  const body = raw ? safeJson(raw) : undefined;
  return {
    ok: false,
    error: errorMessage(raw, body, res.status),
    status: res.status,
    ...(body === undefined ? {} : { body }),
  };
}

type JsonInit = Omit<RequestInit, "body"> & { body?: unknown };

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
  init: JsonInit = {},
): Promise<ActionResult<T>> {
  try {
    return await readActionResponse<T>(await send(input, init));
  } catch (err) {
    return transportFailure(err);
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

/** A deletion; like every verb here, it never throws. */
export function deleteJson<T>(
  input: string,
  init: Omit<RequestInit, "body" | "method"> = {},
): Promise<ActionResult<T>> {
  return fetchJson<T>(input, { cache: "no-store", ...init, method: "DELETE" });
}

/** A conditional read's answer: unchanged since the validator sent, or the new body. */
type ConditionalRead<T> =
  | { changed: false }
  | { changed: true; data: T; etag: string | null };

/**
 * A conditional GET. A 304 is a success that carries no body, which is why
 * this cannot be {@link getJson}: the shared reader would read a bodiless 304
 * as a failure, and the validator has to come off the response before the body
 * is decoded. Only a strong, quoted validator is kept; anything else is not
 * one this client can send back.
 */
export async function getJsonIfChanged<T>(
  input: string,
  etag: string | null,
  init: Omit<RequestInit, "body" | "method" | "headers"> = {},
): Promise<ActionResult<ConditionalRead<T>>> {
  try {
    const res = await send(input, {
      cache: "no-store",
      ...init,
      ...(etag ? { headers: { "If-None-Match": etag } } : {}),
    });
    if (res.status === 304) return { ok: true, data: { changed: false } };
    const next = res.headers.get("ETag");
    const result = await readActionResponse<T>(res);
    if (!result.ok) return result;
    return {
      ok: true,
      data: {
        changed: true,
        data: result.data,
        etag: next && /^"[^"]+"$/.test(next) ? next : null,
      },
    };
  } catch (err) {
    return transportFailure(err);
  }
}

/**
 * One request for every concurrent reader. Surfaces mounted together on one
 * route (the Sidebar and the page it frames) read the same expensive endpoint
 * at the same moment; this hands the later reader the in-flight request's
 * promise instead of a second request. Nothing is kept once it settles: the
 * next call asks again. A reader that must see its own preceding write should
 * not join a read that started before that write landed.
 */
export function sharedRead<T>(load: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | null = null;
  return () => {
    inFlight ??= load().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
}

function send(input: string, init: JsonInit): Promise<Response> {
  const { body, headers: given, ...rest } = init;
  const headers = { ...tabProjectHeader(), ...given };
  return fetch(input, {
    ...rest,
    ...(body === undefined
      ? { ...(Object.keys(headers).length > 0 ? { headers } : {}) }
      : {
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify(body),
        }),
  });
}

/**
 * The project of the tab's own URL, as the header every request carries. The
 * URL is the one thing two tabs of one browser do not share, so it is what
 * says which project a tab's requests are about; the registry's current
 * project is machine-wide and changes under a tab that did not ask. Even a
 * legacy URL has a physical checkout, pinned by the reader layout.
 */
function tabProjectHeader(): Record<string, string> {
  if (typeof window === "undefined") return {};
  const segment = projectSegmentOfPath(window.location.pathname);
  const checkout = tabCheckout();
  return {
    ...(segment === null ? {} : { [PROJECT_ID_HEADER]: segment }),
    ...(checkout === undefined ? {} : { [PROJECT_CHECKOUT_HEADER]: checkout }),
  };
}

function transportFailure(err: unknown): ActionFailure {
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

/** Extract a failure message: the `{ error }` field, else any text body, else
 *  a bare status line. */
function errorMessage(raw: string, parsed: unknown, status: number): string {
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
  return bareStatus(status);
}

/** The message of a failure whose server sent no words of its own. */
function bareStatus(status: number): string {
  return `Request failed (${status})`;
}

/**
 * The one wording of a failed request for a person to read. The server's own
 * message stands when it sent one, since a route's `{ error }` already says
 * what went wrong; where it sent none — a bare status, or a request that
 * never reached it — `what` names the request, so the reader is not left with
 * "Request failed (500)" or "Failed to fetch". An abort reads as cancelled.
 */
export function describeFailure(failure: ActionFailure, what: string): string {
  if (failure.aborted) return failure.error;
  if (failure.status === undefined) return `${what} failed: ${failure.error}`;
  return failure.error === bareStatus(failure.status)
    ? `${what} failed (${failure.status})`
    : failure.error;
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
