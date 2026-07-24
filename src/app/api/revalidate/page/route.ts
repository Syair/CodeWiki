import { NextResponse } from "next/server";
import { handle, HttpError, parseJson } from "@/app/api/http";
import { isValidSlug } from "@/lib/wiki/read";
import { revalidatePage } from "@/lib/wiki/page-refresh";
import { resolveAppWikiTarget } from "@/lib/wiki/target";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  slug: string;
  cwd?: string;
};

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (!body.slug || !isValidSlug(body.slug)) {
      throw new HttpError(400, "A valid Page slug is required");
    }
    const { cwd, wikiDir } = await resolveAppWikiTarget({ cwd: body.cwd });
    const result = await revalidatePage({
      slug: body.slug,
      authority: "human",
      cwd,
      wikiDir,
    });
    return NextResponse.json(result);
  });
}
