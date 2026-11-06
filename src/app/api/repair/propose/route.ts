/**
 * Repair proposals for a page's Broken references (the [Investigate]
 * surface's data source). Read-only: searching the tree proposes anchors but
 * changes nothing; the user accepts one via POST /api/repair/apply.
 */

import { NextResponse } from "next/server";
import { proposeRepairsForPage } from "@/lib/drift/repair";
import { handle, jsonError } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handle(async () => {
    const url = new URL(req.url);
    const slug = url.searchParams.get("slug");
    if (!slug) return jsonError("Missing slug", 400);

    const target = await requireProjectTarget({ cwd: url.searchParams.get("cwd") ?? undefined });
    const result = await proposeRepairsForPage(slug, target);
    if (!result) {
      return jsonError("Page not found or has no parseable frontmatter", 404);
    }
    return NextResponse.json(result);
  }, "api/repair/propose");
}
