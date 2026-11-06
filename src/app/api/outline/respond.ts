import { NextResponse } from "next/server";
import { HTTP_STATUS, jsonError } from "@/app/api/http-errors";
import type { PlanningErrorCode, PlanningResult } from "@/lib/wiki/planning/planning-ops";

/** A Planning error code as a status: a refusal class's, or 500 for `internal`. */
export function planningStatus(code: PlanningErrorCode): number {
  return code === "internal" ? 500 : HTTP_STATUS[code];
}

/**
 * Map an outline-op result to an HTTP response — the one place the ops' semantic
 * error codes become status codes. Success → the JSON snapshot the PlanShell
 * re-reads; failure → the shared `{ error }` body (`jsonError`) so the client
 * decodes every endpoint's errors the same way.
 */
export function opResponse(result: PlanningResult): Response {
  if (result.ok) return NextResponse.json(result.snapshot);
  return jsonError(result.error.message, planningStatus(result.error.code));
}
