import { NextResponse } from "next/server";
import { jsonError } from "@/app/api/http";
import type { PlanningResult, PlanningErrorCode } from "@/lib/wiki/planning/planning-ops";

const STATUS: Record<PlanningErrorCode, number> = {
  "bad-request": 400,
  "not-found": 404,
  conflict: 409,
  internal: 500,
};

/**
 * Map an outline-op result to an HTTP response — the one place the ops' semantic
 * error codes become status codes. Success → the JSON snapshot the PlanShell
 * re-reads; failure → the shared `{ error }` body (`jsonError`) so the client
 * decodes every endpoint's errors the same way.
 */
export function opResponse(result: PlanningResult): Response {
  if (result.ok) return NextResponse.json(result.snapshot);
  return jsonError(result.error.message, STATUS[result.error.code]);
}
