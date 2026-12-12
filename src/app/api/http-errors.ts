/**
 * The app routes' failure boundary: the one place a refusal or a thrown error
 * becomes an HTTP response, so a route handler can be just its business
 * logic. Pure HTTP: nothing here resolves a project or an Agent (that is
 * `preamble.ts`), so a route that only needs errors imports no Agent runtime.
 *
 *   - one failure shape: JSON `{ error: string }` + a status (`jsonError`),
 *     plus the `{ error, issues }` variant a schema rejection carries;
 *   - one place a thrown value becomes a response (`handle`): an `HttpError`
 *     keeps its status, an operation's refusal (`@/lib/outcome`) takes
 *     {@link HTTP_STATUS}'s, and anything else is a logged, redacted 500;
 *   - one place a returned write result does (`outcomeResponse`), by the
 *     outcome class its operation gives it;
 *   - one body parse (`parseBody`), so a malformed body is a 400 the same way
 *     on every route.
 */

import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import type { z } from "zod";
import { PROJECT_CHECKOUT_HEADER, PROJECT_ID_HEADER } from "@/lib/http/project-header";
import { withCheckoutGuard } from "@/lib/wiki/store/checkout-guard";
import { classifyError, type FailureOutcome, type Outcome } from "@/lib/outcome";
import type { CheckoutRemedyRefusal, RefusalCarrier } from "@/lib/wiki/placement/checkout-refusal";
import { BoundedTextError, readBoundedText } from "@/lib/util/bounded-text";

/**
 * A semantic failure the route seam maps to an HTTP status + JSON `{ error }`
 * body. Throw it from anywhere inside a `handle(...)` body; the wrapper turns it
 * into the response. Anything else thrown that is not an operation's refusal
 * becomes a logged, redacted 500.
 *
 * That split is also the disclosure rule: an HttpError message, like a
 * refusal's, is *authored* for the caller and is returned verbatim, so
 * anything a client should be told has to travel one of those two ways. A
 * bare `throw` is a bug, and its message stays server-side (see
 * {@link internalError}).
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/** Each refusal class as an HTTP status: the one table every route answers by. */
export const HTTP_STATUS: Record<FailureOutcome, number> = {
  "bad-request": 400,
  "not-found": 404,
  conflict: 409,
  forbidden: 403,
  busy: 409,
};

/**
 * A write's result as a response, by the outcome class its operation gave it
 * (`refreshOutcome`, `crossLinkRepairOutcome`, …), so no route keeps its own
 * table of which result means which status. `ok` answers 200 with `okBody`
 * (the result itself unless named); a refusal answers {@link HTTP_STATUS}'s
 * status with the operation's wording as `error` and the result's own fields
 * beside it. A Checkout refusal also travels under `refusal`, the
 * one key every answer carries one by (`RefusalCarrier`), so whichever write
 * the checkout refused, one client decoder reads it without parsing words.
 */
export function outcomeResponse(
  result: object,
  { outcome, message, refusal }: { outcome: Outcome; message: string; refusal?: CheckoutRemedyRefusal },
  okBody: unknown = result,
): Response {
  if (outcome === "ok") return NextResponse.json(okBody);
  return NextResponse.json(
    { ...result, error: message, ...(refusal ? { refusal } satisfies RefusalCarrier : {}) },
    { status: HTTP_STATUS[outcome] },
  );
}

/** The single failure shape: `{ error: string }` with a status. */
export function jsonError(message: string, status: number): Response {
  return NextResponse.json({ error: message }, { status });
}

/**
 * What a client is told about an unexpected server failure. Deliberately says
 * nothing about the failure itself: an unknown 500 here is a filesystem error,
 * an Agent CLI invocation, or a git call, and those messages routinely carry
 * absolute paths, usernames, and environment detail. CodeWiki binds to
 * localhost, but "the browser tab that reached this endpoint" is not the same
 * trust boundary as "the terminal running the server" — any page the user has
 * open can read a response body, and none of them need the server's filesystem
 * layout. The detail goes to the terminal instead, where the person running
 * CodeWiki can actually act on it.
 */
const INTERNAL_ERROR = "Internal server error";

/**
 * Log an unexpected failure in full and answer with {@link INTERNAL_ERROR} plus
 * a short correlation ref, so a bug report ("it failed with ref 3f9c1a08") maps
 * to one line in the terminal without the response having carried the detail.
 * `context` is the log prefix — the failing surface, and whatever identifies
 * the work (a slug, an id).
 */
export function internalError(context: string, err: unknown): Response {
  const ref = randomBytes(4).toString("hex");
  console.error(`[${context}] unhandled error (ref ${ref}):`, err);
  // The ref rides along in `error` too, so the client's existing generic
  // failure banner shows the user the one string they need to grep the terminal
  // for — no surface has to learn about a new field to be useful.
  return NextResponse.json(
    { error: `${INTERNAL_ERROR} (ref ${ref})`, ref },
    { status: 500 },
  );
}

/**
 * Map a thrown value to a response: an HttpError keeps its status; an
 * operation's refusal (a Publication refused after judging it, an Agent that
 * cannot be resolved, a schema rejection) takes its class's status and its
 * authored message, since nothing was done and the message says what to do;
 * anything unexpected is a logged, redacted 500 (a bug, not a caller error).
 */
function toResponse(err: unknown, context = "api"): Response {
  if (err instanceof HttpError) return jsonError(err.message, err.status);
  const refusal = classifyError(err);
  if (refusal?.issues) {
    return NextResponse.json(
      { error: "Invalid request body", issues: refusal.issues },
      { status: HTTP_STATUS[refusal.outcome] },
    );
  }
  if (refusal) return jsonError(refusal.message, HTTP_STATUS[refusal.outcome]);
  return internalError(context, err);
}

/** Run a route body, mapping thrown HttpErrors (and stray errors) to responses.
 *  Lets a handler read as a straight sequence that throws on the bad paths.
 *  `context` names the surface in the log line of an unexpected failure. */
export function handle(fn: () => Promise<Response>, context?: string): Promise<Response> {
  return withCheckoutGuard(fn).catch((err: unknown) => toResponse(err, context));
}

/**
 * Who holds the validator of an ETagged answer.
 *
 * - `revalidate`: the browser's HTTP cache. The answer is stored but
 *   revalidated on every use (`private, no-cache`), so refetching an unchanged
 *   one costs a 304, not the bytes. Callers must fetch with
 *   `cache: "no-cache"`, not `no-store`, or the browser never sends
 *   If-None-Match.
 * - `client-validator`: the caller itself. Nothing is stored (`no-store`): a
 *   poller keeps the last ETag beside the value it decoded and sends it back
 *   itself, so a stored copy could only answer a request it never makes.
 */
type EtagCache = "revalidate" | "client-validator";

const CACHE_CONTROL: Record<EtagCache, string> = {
  revalidate: "private, no-cache",
  "client-validator": "no-store",
};

/** If-None-Match per RFC 9110: a list of validators, or `*` for any. */
function matchesEtag(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((candidate) => {
    const value = candidate.trim();
    return value === etag || value === "*";
  });
}

/**
 * A route's JSON answer behind a strong ETag. Generic over the answer, so the
 * route checks what it sends against its declared answer type (`satisfies`)
 * as every other route does. `variant` joins the hash domain, for a route
 * serving several representations at one URL: byte-identical answers to
 * different request shapes still carry different validators.
 */
export function etagJson<T>(
  req: Request,
  answer: T,
  options: { cache?: EtagCache; variant?: string } = {},
): Response {
  const body = JSON.stringify(answer);
  const hash = createHash("sha256");
  if (options.variant !== undefined) hash.update(options.variant).update("\0");
  const etag = `"${hash.update(body).digest("base64url")}"`;
  const headers = {
    ETag: etag,
    "Cache-Control": CACHE_CONTROL[options.cache ?? "revalidate"],
    // One URL answers for whichever project the header names, so a stored
    // answer is one project's: two tabs on two projects must not share it.
    Vary: `${PROJECT_ID_HEADER}, ${PROJECT_CHECKOUT_HEADER}`,
  };
  if (matchesEtag(req.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, {
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
  });
}

/**
 * A JSON request body checked against `schema`, the one way a route reads
 * one: a body that is not JSON is a 400 "Invalid JSON body", one the schema
 * rejects a 400 naming each issue.
 */
export async function parseBody<S extends z.ZodType>(
  req: Request, schema: S, bounds?: { bytes: number; timeMs: number },
): Promise<z.output<S>> {
  if (bounds) return schema.parse(await readBoundedJson(req, bounds));
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
  return schema.parse(raw);
}

async function readBoundedJson(req: Request, { bytes, timeMs }: { bytes: number; timeMs: number }): Promise<unknown> {
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(timeMs)]);
  const body = req.body;
  if (!body) throw new HttpError(400, "Invalid JSON body");
  if (Number(req.headers.get("content-length")) > bytes) {
    void body.cancel().catch(() => {});
    throw new HttpError(413, "Request body exceeds the byte limit");
  }
  try {
    const text = await readBoundedText(body, bytes, signal);
    return JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
  } catch (error) {
    if (signal.aborted) throw new HttpError(408, "Request body cancelled or timed out");
    if (error instanceof BoundedTextError && error.reason === "size") {
      throw new HttpError(413, "Request body exceeds the byte limit");
    }
    throw new HttpError(400, "Invalid JSON body");
  }
}
