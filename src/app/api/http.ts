/**
 * The app routes' shared request boundary — the one place HTTP concerns live so
 * a route handler can be just its business logic.
 *
 * Three things every mutating route used to hand-roll now live here:
 *   - one error convention: failures are JSON `{ error: string }` + a status
 *     (`jsonError`), so the client reads errors one way regardless of endpoint;
 *   - one place a thrown error becomes a response (`handle` + `HttpError`), so
 *     handlers `throw` instead of threading `NextResponse` through every branch;
 *   - one request-boundary preamble (`requireProjectTarget`): resolve the
 *     WikiTarget for the current project, or 409 if none is selected.
 *
 * Read-only routes that never fail past a 400 can still return responses
 * directly; this exists for the surfaces the client's mutation hook drives.
 */

import { NextResponse } from "next/server";
import {
  effectiveWikiDir,
  getCurrentProject,
  getProjectByPath,
  type Project,
} from "@/lib/projects/registry";
import { resolveAgent, type Agent } from "@/lib/agents";
import type { WikiTarget } from "@/lib/wiki/target";

/**
 * A semantic failure the route seam maps to an HTTP status + JSON `{ error }`
 * body. Throw it from anywhere inside a `handle(...)` body; the wrapper turns it
 * into the response. Anything else thrown becomes a logged 500.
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

/** Map a thrown value to a response: an HttpError keeps its status; anything
 *  unexpected is a logged 500 (a bug, not a caller error). */
export function toResponse(err: unknown): Response {
  if (err instanceof HttpError) return jsonError(err.message, err.status);
  console.error("[api] unhandled error:", err);
  const message = err instanceof Error ? err.message : String(err);
  return jsonError(message, 500);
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
 */
export function requireAgent(agentId?: string, model?: string): Agent {
  const resolved = resolveAgent(agentId || undefined, model || undefined);
  if (!resolved.ok) {
    const status =
      resolved.reason === "unknown"
        ? 404
        : resolved.reason === "unknown-model"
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
