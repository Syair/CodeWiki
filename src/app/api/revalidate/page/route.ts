import { NextResponse } from "next/server";
import { parseConfirmation } from "@/app/api/confirmation";
import { handle, HttpError, parseJson } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { isValidSlug } from "@/lib/wiki/store/read";
import { revalidatePage } from "@/lib/wiki/refresh/page-refresh";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  slug: string;
  /** Target codebase. Must name a *registered* project (409 otherwise). */
  cwd?: string;
  /**
   * A human's Missing-evidence confirmation (ADR-0059), re-sent exactly as
   * an `evidence-missing` refusal gave its values and `readAt`.
   */
  confirmation?: unknown;
};

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (!body.slug || !isValidSlug(body.slug)) {
      throw new HttpError(400, "A valid Page slug is required");
    }
    const confirmation = parseConfirmation(body.confirmation);
    const { cwd, wikiDir } = await requireProjectTarget({ cwd: body.cwd });
    const result = await revalidatePage({
      slug: body.slug,
      // The web app acts for the person using it (ADR-0059), the only
      // authority a Missing-evidence confirmation may come from.
      authority: "human",
      cwd,
      wikiDir,
      ...(confirmation ? { confirmation } : {}),
    });
    return NextResponse.json(result);
  });
}
