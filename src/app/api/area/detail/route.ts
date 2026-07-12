/**
 * POST /api/area/detail — Round-2 area deepening (ADR-0022, COD-39/COD-40).
 *
 * A thin HTTP adapter over `deepenArea` (lib): the whole "given an overview slug,
 * propose + generate its detail pages" sequence lives in the domain layer, so
 * this route only decodes the request, resolves the Agent, and maps the result
 * onto status codes.
 */

import { NextResponse } from "next/server";
import { resolveAgent } from "@/lib/agents";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { deepenArea } from "@/lib/wiki/deepen-area";
import { handle, HttpError, jsonError, parseJson } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  /** Slug of the Area overview page to deepen. */
  slug?: string;
  /** Agent to generate with; defaults to the first available on PATH. */
  agentId?: string;
  /** Optional `--model` selection for the agent CLI (validated server-side). */
  model?: string;
  /** If true, return proposals without generating any pages. */
  proposeOnly?: boolean;
  /** Target codebase. Defaults to the registry's current. */
  cwd?: string;
};

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);

    const slug = body.slug?.trim();
    if (!slug) throw new HttpError(400, "Missing slug");

    const { cwd, wikiDir } = await resolveAppWikiTarget({ cwd: body.cwd });

    const result = await deepenArea({
      cwd,
      wikiDir,
      slug,
      proposeOnly: body.proposeOnly,
      // Requested agent, else first available. Resolved lazily inside deepenArea,
      // only after the page validates.
      resolveAgent: () => resolveAgent(body.agentId || undefined, body.model || undefined),
    });

    switch (result.status) {
      case "not-found":
        return jsonError(`No page "${slug}"`, 404);
      case "unparseable":
        return jsonError("Page frontmatter did not parse", 422);
      case "not-overview":
        return jsonError("Round-2 detail planning is only for Area overview pages", 400);
      case "no-files":
        return jsonError("Overview cites no files — nothing to scope detail pages to", 400);
      case "agent-unavailable":
        // Unknown id → not-found; bad model → bad-request; unavailable /
        // nothing-on-PATH → conflict.
        return jsonError(
          result.error,
          result.reason === "unknown"
            ? 404
            : result.reason === "unknown-model"
              ? 400
              : 409,
        );
      case "propose-failed":
        return jsonError(result.error, 502);
      case "ok":
        return NextResponse.json(
          body.proposeOnly
            ? { areaTitle: result.areaTitle, files: result.files, proposed: result.proposed }
            : {
                areaTitle: result.areaTitle,
                files: result.files,
                proposed: result.proposed,
                created: result.created,
              },
        );
    }
  });
}
