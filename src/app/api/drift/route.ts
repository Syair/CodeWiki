/**
 * On-demand drift check for one page (ADR-0002 "check all" / re-check
 * surface). The reader computes drift server-side on navigation; this route
 * exists for explicit re-checks without a full page reload, and for
 * inspecting drift from the command line.
 */

import { NextResponse } from "next/server";
import { readPage } from "@/lib/wiki/read";
import { getTargetCwd } from "@/lib/wiki/target";
import { splitPage } from "@/lib/drift/frontmatter";
import { checkPageDrift } from "@/lib/drift";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const slug = new URL(req.url).searchParams.get("slug");
  if (!slug) return new Response("Missing slug", { status: 400 });

  const cwd = await getTargetCwd();
  const raw = await readPage(slug, cwd);
  if (!raw) return new Response("Page not found", { status: 404 });

  const page = splitPage(raw.source);
  if (!page) {
    return NextResponse.json({
      slug,
      state: "unknown",
      refs: [],
      error: "Page frontmatter could not be parsed.",
    });
  }

  const report = await checkPageDrift(page.frontmatter, cwd);
  return NextResponse.json({
    slug,
    generated_at_sha: page.frontmatter.generated_at_sha,
    ...report,
  });
}
