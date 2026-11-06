/**
 * GET /api/source — the HTTP adapter over the Source window operation
 * (`getSourceOp`, the one the Live endpoint binds). The window itself
 * (containment, allowlist, caps, symbol anchoring) and its `citedBy` live
 * behind that seam; this route owns only what is HTTP-and-reader-specific:
 * query decoding, Shiki per-line HTML, and the editor link.
 */

import { NextResponse } from "next/server";
import { resolve } from "node:path";
import { getSourceOp } from "@/lib/wiki/operations/operations";
import {
  parseLineRange,
  sourceWindowOutcome,
} from "@/lib/source/window";
import { highlightLines } from "@/lib/source/highlight";
import type { SourceWireResponse } from "@/lib/source/wire";
import { vscodeFileUri } from "@/lib/source/editor-uri";
import { handle, HTTP_STATUS, jsonError } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handle(async () => {
    const url = new URL(req.url);
    const path = url.searchParams.get("path");
    if (!path) return jsonError("Missing path", 400);

    const target = await requireProjectTarget();
    const result = await getSourceOp(
      target,
      {
        path,
        symbol: url.searchParams.get("symbol") ?? undefined,
        lines: parseLineRange(url.searchParams.get("lines")),
      },
      { excludeSlug: url.searchParams.get("from") },
    );
    if (!result.ok) {
      return jsonError(result.message, HTTP_STATUS[sourceWindowOutcome(result.code)]);
    }

    const w = result.window;
    const body: SourceWireResponse = {
      ...w,
      editorUri: vscodeFileUri(resolve(target.cwd, w.path), w.symbolLine),
      linesHtml: await highlightLines(w.body, w.path),
      citedBy: result.citedBy,
    };
    return NextResponse.json(body);
  }, `api/source`);
}
