import { NextResponse } from "next/server";
import { z } from "zod";
import { HTTP_STATUS, handle, jsonError, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import type { FailureOutcome } from "@/lib/outcome";
import { retryBinding, type BindingRefusalCode } from "@/lib/wiki/map-integrator/binding";
import { readFailedBindings } from "@/lib/wiki/map-integrator/binding-store";
import { settleRowBinding } from "@/lib/wiki/planning/outline-batch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({ id: z.string().min(1) });

const STATUS: Partial<Record<BindingRefusalCode, FailureOutcome>> = {
  forbidden: "forbidden",
  busy: "busy",
  "page-missing": "not-found",
  "feature-missing": "not-found",
};

/**
 * GET /api/feature-map/bind
 *
 * The bindings of this project that were refused and can be retried.
 */
export async function GET(req: Request) {
  return handle(async () => {
    const { wikiDir } = await requireProjectTarget(req);
    return NextResponse.json({ failed: await readFailedBindings(wikiDir) });
  }, "api/feature-map/bind");
}

/**
 * POST /api/feature-map/bind
 *
 * Retry one recorded binding by itself. The body names the record, never a
 * Feature, a Page or a link: what is bound is what a publication made and
 * CodeWiki recorded. No Page is generated and no Agent is called.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const { id } = await parseBody(req, Body);
    const { cwd, wikiDir } = await requireProjectTarget(req);
    const failed = (await readFailedBindings(wikiDir)).find((entry) => entry.id === id);
    if (!failed) {
      return jsonError("That binding is no longer waiting for a retry.", HTTP_STATUS["not-found"]);
    }
    const outcome = await retryBinding({
      cwd,
      wikiDir,
      // The person who asked for the retry in the web app.
      authority: "human",
      failed,
    });
    if (outcome.state === "refused") {
      return jsonError(outcome.message, HTTP_STATUS[STATUS[outcome.code] ?? "conflict"]);
    }
    settleRowBinding(cwd, id);
    return NextResponse.json({ state: outcome.state });
  }, "api/feature-map/bind");
}
