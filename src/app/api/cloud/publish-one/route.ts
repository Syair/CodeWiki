import { NextResponse } from "next/server";
import { handle, HttpError, parseJson, requireProjectTarget } from "@/app/api/http";
import { getCloudPublicConfig } from "@/lib/cloud/config";
import { buildOnePagePublication } from "@/lib/cloud/revision";
import { publishOnePage } from "@/lib/cloud/rpc";
import { hostedPageUrl } from "@/lib/cloud/hosted-url";
import { systemGit } from "@/lib/git";
import { compilePage } from "@/lib/wiki/render";
import { readPage } from "@/lib/wiki/read";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function bearerToken(request: Request): string {
  const value = request.headers.get("authorization");
  if (!value?.startsWith("Bearer ") || value.length <= 7) {
    throw new HttpError(401, "Cloud sign-in required");
  }
  return value.slice(7);
}

export async function POST(request: Request) {
  return handle(async () => {
    const config = getCloudPublicConfig();
    if (!config) throw new HttpError(503, "CodeWiki Cloud is not configured");
    const accessToken = bearerToken(request);
    const [{ cwd, wikiDir, project }, body] = await Promise.all([
      requireProjectTarget(),
      parseJson<{ slug?: string }>(request),
    ]);
    if (!project.cloudProjectId) {
      throw new HttpError(409, "Bind this local project to a Cloud project first");
    }
    if (!body.slug || typeof body.slug !== "string") {
      throw new HttpError(400, "Page slug required");
    }

    const [page, sourceCommitSha] = await Promise.all([
      readPage(body.slug, wikiDir),
      systemGit.headSha(cwd),
    ]);
    if (!page) throw new HttpError(404, "Page not found in the configured wiki dir");
    if (!sourceCommitSha) {
      throw new HttpError(409, "A Git source revision is required to publish");
    }

    // Exercise the existing full MDX/frontmatter compiler before network I/O.
    // The hosted tracer displays escaped source; COD-78 adds the rich safe renderer.
    await compilePage(page.source);
    const publication = buildOnePagePublication({
      slug: page.slug,
      mdx: page.source,
      sourceRef: "HEAD",
      sourceCommitSha,
    });
    const result = await publishOnePage(
      config,
      accessToken,
      project.cloudProjectId,
      publication,
    );

    return NextResponse.json({
      ...result,
      cloudProjectId: project.cloudProjectId,
      slug: page.slug,
      sourceRevision: publication.sourceRevision,
      wikiRevision: publication.wikiRevision,
      hostedPath: hostedPageUrl(project.cloudProjectId, publication.page),
    });
  });
}
