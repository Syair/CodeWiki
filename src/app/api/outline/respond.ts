import { NextResponse } from "next/server";
import type { OpResult, OpErrorCode } from "@/lib/wiki/outline-ops";

const STATUS: Record<OpErrorCode, number> = {
  "bad-request": 400,
  "not-found": 404,
  conflict: 409,
  internal: 500,
};

/**
 * Map an outline-op result to an HTTP response — the one place the ops' semantic
 * error codes become status codes. Success → the JSON snapshot the PlanShell
 * re-reads; failure → a plain-text message + status, because the client surfaces
 * errors via `res.text()` (PlanShell / ReviewView).
 */
export function opResponse(result: OpResult): Response {
  if (result.ok) return NextResponse.json(result.snapshot);
  return new Response(result.error.message, {
    status: STATUS[result.error.code],
  });
}
