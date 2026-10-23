/**
 * The app routes' shared request boundary — the one place HTTP concerns live so
 * a route handler can be just its business logic.
 *
 * Three things every mutating route used to hand-roll now live here:
 *   - one error convention: failures are JSON `{ error: string }` + a status
 *     (`jsonError`), so the client reads errors one way regardless of endpoint
 *     — plus the `{ error, issues }` variant a zod parse failure carries;
 *   - one place a thrown error becomes a response (`handle` + `HttpError`), so
 *     handlers `throw` instead of threading `NextResponse` through every branch;
 *   - one request-boundary preamble (`requireProjectTarget`): resolve the
 *     WikiTarget for the current project, or 409 if none is selected.
 *
 * Read-only routes that never fail past a 400 can still return responses
 * directly; this exists for the surfaces the client's mutation hook drives.
 */

import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { ZodError } from "zod";
import {
  effectiveWikiDir,
  getCurrentProject,
  getProjectByPath,
  type Project,
} from "@/lib/projects/registry";
import { resolveAgent, type ResolveAgentInput } from "@/lib/agents/resolve";
import { type Agent } from "@/lib/agents/agent";
import { PageRevisionConflict, StructuralRefusal } from "@/lib/wiki/publish/publication-errors";
import { resolveAppWikiTarget, type WikiTarget } from "@/lib/wiki/runtime/target";

/**
 * A semantic failure the route seam maps to an HTTP status + JSON `{ error }`
 * body. Throw it from anywhere inside a `handle(...)` body; the wrapper turns it
 * into the response. Anything else thrown becomes a logged, redacted 500.
 *
 * That split is also the disclosure rule: an HttpError message is *authored* for
 * the caller and is returned verbatim, so anything a client should be told has
 * to travel this way. A bare `throw` is a bug, and its message stays server-side
 * (see {@link internalError}).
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

/** The single failure shape: `{ error: string }` with a status. */
export function jsonError(message: string, status: number): Response {
  return NextResponse.json({ error: message }, { status });
}

/**
 * The richer failure shape a schema rejection carries: the usual `{ error }`
 * plus a per-field `issues` list — the same body `/api/outline/edit` returns
 * from its `safeParse` branch. `readActionResponse` folds `issues` into the
 * message, so the caller reads "Invalid request body: reason: …" instead of a
 * raw `ZodError` dump.
 */
function zodError(err: ZodError): Response {
  return NextResponse.json(
    {
      error: "Invalid request body",
      issues: err.issues.map(
        (issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`,
      ),
    },
    { status: 400 },
  );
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

/** Map a thrown value to a response: an HttpError keeps its status; a schema
 *  rejection is the *caller's* 400, not our 500 (routes may use zod's throwing
 *  `.parse` inside `handle` and get the same answer a `safeParse` branch gives);
 *  a write Publication refused after judging it (the Page moved under it, or a
 *  structural pass was refused, ADR-0059) is a 409 with its authored message,
 *  since nothing was written and the message says what to do; anything
 *  unexpected is a logged, redacted 500 (a bug, not a caller error). */
export function toResponse(err: unknown): Response {
  if (err instanceof HttpError) return jsonError(err.message, err.status);
  if (err instanceof ZodError) return zodError(err);
  if (err instanceof PageRevisionConflict || err instanceof StructuralRefusal) {
    return jsonError(err.message, 409);
  }
  return internalError("api", err);
}

/** Run a route body, mapping thrown HttpErrors (and stray errors) to responses.
 *  Lets a handler read as a straight sequence that throws on the bad paths. */
export function handle(fn: () => Promise<Response>): Promise<Response> {
  return fn().catch(toResponse);
}

/** Parse a JSON request body, or throw a 400 — the try/catch every POST copied. */
export async function parseJson<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

/**
 * Resolve the generation Agent (requested id, else first available) with an
 * optional `--model` selection, or throw the shared reason→status mapping the
 * agent-facing routes each hand-rolled: an unknown id is a 404 (not-found), a
 * bad model choice is a 400 (bad request), anything else — unavailable /
 * nothing on PATH — is a 409 (conflict). One home for the policy `resolveAgent`
 * leaves to its callers (see `@/lib/agents`).
 *
 * The capacity key is the resolved project, so a route-driven Agent (expand,
 * categorize, the consolidation judge, Page refresh, fresh generation) queues
 * behind the same global cap as a planning run instead of adding load on top
 * of one (COD-172). No telemetry sink: these operations are not part of a
 * planning run and have never reported into its cost log.
 */
export async function requireAgent(
  agentId?: string,
  model?: string,
  effort?: string,
  options: Pick<ResolveAgentInput, "runtimePolicy"> = {},
): Promise<Agent> {
  const { cwd } = await resolveAppWikiTarget();
  const resolved = await resolveAgent({
    agentId: agentId || undefined,
    model: model || undefined,
    effort: effort || undefined,
    policy: { capacityKey: cwd },
    ...(options.runtimePolicy ? { runtimePolicy: options.runtimePolicy } : {}),
  });
  if (!resolved.ok) {
    const status =
      resolved.reason === "unknown"
        ? 404
        : resolved.reason === "unknown-model" ||
            resolved.reason === "unknown-effort"
          ? 400
          : 409;
    throw new HttpError(status, resolved.message);
  }
  return resolved.agent;
}

/** A WikiTarget resolved against a *known* current project. */
export type ProjectTarget = WikiTarget & { project: Project };

/**
 * The request-boundary preamble the mutating routes shared by hand: resolve the
 * project this request acts on — `opts.cwd`'s project, else the registry's
 * current selection — and its {@link WikiTarget}, throwing 409 if none. Returns
 * `{ cwd, wikiDir, project }` from a single registry read, with `wikiDir` and
 * `project` guaranteed to describe the *same* project (honouring the ADR-0023
 * `outputPath` override via {@link effectiveWikiDir}).
 *
 * This — not `resolveAppWikiTarget` — is what a route must call when the `cwd`
 * came off the wire. A caller-supplied `cwd` becomes a spawned agent's working
 * directory *and* a wiki write root, so it has to name a project the user
 * registered; the registry lookup is that check, and 409 is the answer for a
 * path CodeWiki was never pointed at. `resolveAppWikiTarget` deliberately does
 * no such validation (it falls back to an in-repo `.codewiki/`), which is right
 * for a target the process resolved itself and wrong for one a request named.
 */
export async function requireProjectTarget(
  opts: { cwd?: string } = {},
): Promise<ProjectTarget> {
  const project = opts.cwd
    ? await getProjectByPath(opts.cwd)
    : await getCurrentProject();
  if (!project) throw new HttpError(409, "No current project");
  return { cwd: project.path, wikiDir: effectiveWikiDir(project), project };
}
