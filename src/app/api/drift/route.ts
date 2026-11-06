/**
 * GET /api/drift?all=1 — the wiki-wide "check all" rollup (ADR-0002) that
 * feeds the sidebar freshness dots and the graph's drift overlay: every
 * Page's drift state keyed by slug. One Page's freshness is read through the
 * one verdict every other surface serves (ADR-0041): the reader page, MCP
 * `get_page`, and `codewiki status`.
 */

import { OperationError } from "@/lib/outcome";
import type { DriftRollupAnswer } from "@/lib/drift/check";
import { sweepDrift } from "@/lib/wiki/freshness/sweep";
import { etagJson, handle, jsonError } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handle(async () => {
    if (new URL(req.url).searchParams.get("all") !== "1") return jsonError("Expected ?all=1", 400);
    const target = await requireProjectTarget();
    // The cached sweep is what makes the repeat case cheap on the *compute*
    // side: the full tree-sitter sweep re-runs only when the repo or a page
    // actually changed, and concurrent callers (sidebar + drift page on a hard
    // load) share one run. The ETag saves the response bytes: the rollup grows
    // with the wiki and both callers refetch it, while the answer only moves
    // when a page or the code under it changes (AUD-014).
    const sweep = await sweepDrift({ target, selection: { kind: "all" }, cached: true });
    // A sweep that could not run is a refusal with its reason, never an empty
    // rollup that reads as "no Page has a state".
    if (!sweep.ok) throw new OperationError("conflict", sweep.message);
    const pages = sweep.pages.map(({ slug, state }) => ({ slug, state }));
    return etagJson(req, { pages } satisfies DriftRollupAnswer);
  }, "api/drift");
}
