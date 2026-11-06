import { createHash } from "node:crypto";
import { publicSnapshot } from "@/lib/wiki/planning/outline-state";
import { handle } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = "no-store";

function stateResponse(
  req: Request,
  payload: unknown,
  representation: "full" | "phase",
): Response {
  const body = JSON.stringify(payload);
  // Include the representation in the hash domain even when both payloads are
  // byte-identical (for example, an idle full snapshot currently containing
  // only `phase`). This keeps validators scoped to the exact request shape.
  const etag = `"${createHash("sha256")
    .update(representation)
    .update("\0")
    .update(body)
    .digest("base64url")}"`;
  const headers = {
    "Cache-Control": NO_STORE,
    ETag: etag,
    "Content-Type": "application/json; charset=utf-8",
  };
  const incoming = req.headers.get("if-none-match");
  if (
    incoming
      ?.split(",")
      .some((candidate) => candidate.trim() === etag || candidate.trim() === "*")
  ) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { headers });
}

/**
 * GET /api/outline/state
 *
 * Returns the full snapshot for the current project. Cheap; the PlanShell
 * polls this every ~1s while in a non-terminal phase.
 */
export async function GET(req: Request) {
  return handle(async () => {
    const url = new URL(req.url);
    const { cwd } = await requireProjectTarget();
    const snapshot = publicSnapshot(cwd);
    const phaseOnly = url.searchParams.get("fields") === "phase";
    return stateResponse(
      req,
      phaseOnly ? { phase: snapshot.phase } : snapshot,
      phaseOnly ? "phase" : "full",
    );
  });
}
