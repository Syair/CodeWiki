import { NextResponse } from "next/server";
import { HttpError, parseJson, requireProjectTarget } from "@/app/api/http";
import { buildCompleteSnapshotPublication, loadPermittedAssets } from "@/lib/cloud/complete-snapshot";
import { getCloudPublicConfig } from "@/lib/cloud/config";
import { publishCompleteSnapshot } from "@/lib/cloud/rpc";
import { hostedPageUrl } from "@/lib/cloud/hosted-url";
import { systemGit } from "@/lib/git";
import { compilePage } from "@/lib/wiki/render";
import { loadOrBuildRoutingMap } from "@/lib/wiki/routing-map";
import { loadWikiPages } from "@/lib/wiki/wiki-pages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Stage =
  | "authenticate"
  | "read-local-wiki"
  | "validate-pages"
  | "collect-assets"
  | "build-manifest"
  | "persist-snapshot";

function bearerToken(request: Request): string {
  const value = request.headers.get("authorization");
  if (!value?.startsWith("Bearer ") || value.length <= 7) {
    throw new HttpError(401, "Cloud sign-in required");
  }
  return value.slice(7);
}

export async function POST(request: Request) {
  let stage: Stage = "authenticate";
  try {
    const config = getCloudPublicConfig();
    if (!config) throw new HttpError(503, "CodeWiki Cloud is not configured");
    const accessToken = bearerToken(request);
    const [{ cwd, wikiDir, project }] = await Promise.all([
      requireProjectTarget(),
      parseJson<Record<string, never>>(request),
    ]);
    if (!project.cloudProjectId) {
      throw new HttpError(409, "Bind this local project to a Cloud project first");
    }

    stage = "read-local-wiki";
    const [pages, routingMap, sourceCommitSha] = await Promise.all([
      loadWikiPages(wikiDir),
      loadOrBuildRoutingMap(wikiDir),
      systemGit.headSha(cwd),
    ]);
    if (!sourceCommitSha) {
      throw new HttpError(409, "A Git source revision is required to publish");
    }

    stage = "validate-pages";
    await Promise.all(pages.map((page) => compilePage(page.source)));
    stage = "collect-assets";
    const assets = await loadPermittedAssets(wikiDir, pages);
    stage = "build-manifest";
    const publication = buildCompleteSnapshotPublication({
      pages,
      routingMap,
      assets,
      sourceRef: "HEAD",
      sourceCommitSha,
    });

    stage = "persist-snapshot";
    const result = await publishCompleteSnapshot(
      config,
      accessToken,
      project.cloudProjectId,
      publication,
    );
    const firstPage = publication.pages[0];
    return NextResponse.json({
      ...result,
      cloudProjectId: project.cloudProjectId,
      sourceRevision: publication.sourceRevision,
      wikiRevision: publication.wikiRevision,
      pageCount: publication.pages.length,
      assetCount: publication.assets.length,
      hostedPath: hostedPageUrl(project.cloudProjectId, firstPage),
    });
  } catch (cause) {
    const status = cause instanceof HttpError ? cause.status : 500;
    const detail = cause instanceof Error ? cause.message : String(cause);
    return NextResponse.json(
      { error: `Publication failed during ${stage}: ${detail}`, stage },
      { status },
    );
  }
}
