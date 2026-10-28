/**
 * GET /api/source — the HTTP adapter over the Source window seam
 * (`@/lib/source/window`). The window itself (containment, allowlist, caps,
 * symbol anchoring) lives behind that seam; this route owns only what is
 * HTTP-and-reader-specific: query decoding, the status map, Shiki per-line
 * HTML, and the reverse-index `citedBy` composition.
 */

import { NextResponse } from "next/server";
import { resolve } from "node:path";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { citingPagesFor } from "@/lib/wiki/routing-map";
import {
  openSourceWindow,
  parseLineRange,
  type SourceWindowErrorCode,
} from "@/lib/source/window";
import type { SourceWireResponse } from "@/lib/source/wire";
import { vscodeFileUri } from "@/lib/source/editor-uri";
import { highlightLines } from "@/lib/source/highlight";
import { jsonError } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HTTP_STATUS: Record<SourceWindowErrorCode, number> = {
  "not-found": 404,
  "is-directory": 400,
  "not-readable": 403,
  "extension-not-allowed": 400,
  "escapes-root": 400,
};

export async function GET(req: Request) {
  const url = new URL(req.url);
  const path = url.searchParams.get("path");
  if (!path) return jsonError("Missing path", 400);

  const { cwd, wikiDir } = await resolveAppWikiTarget();

  let result;
  try {
    result = await openSourceWindow(
      {
        path,
        symbol: url.searchParams.get("symbol") ?? undefined,
        lines: parseLineRange(url.searchParams.get("lines")),
      },
      { cwd },
    );
  } catch (err) {
    console.error(`[api/source] Failed to read ${path}:`, err);
    return jsonError("Failed to read file", 500);
  }
  if (!result.ok) {
    return jsonError(result.message, HTTP_STATUS[result.code]);
  }

  const w = result.window;
  const [linesHtml, citers] = await Promise.all([
    highlightLines(w.body, w.ext),
    citingPagesFor(wikiDir, w.path, url.searchParams.get("from")),
  ]);

  const body: SourceWireResponse = {
    ...w,
    editorUri: vscodeFileUri(resolve(cwd, w.path), w.symbolLine),
    linesHtml,
    citedBy: citers,
  };
  return NextResponse.json(body);
}
