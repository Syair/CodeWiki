import { NextResponse } from "next/server";
import { HttpError, parseJson } from "@/app/api/http";
import { getCloudPublicConfig } from "@/lib/cloud/config";
import { localWikiRevision } from "@/lib/cloud/local-wiki-revision";
import { listProjectSnapshots } from "@/lib/cloud/rpc";
import { effectiveWikiDir, reconnectCloudProject } from "@/lib/projects/registry";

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
  try {
    const config = getCloudPublicConfig();
    if (!config) throw new HttpError(503, "CodeWiki Cloud is not configured");
    const accessToken = bearerToken(request);
    const body = await parseJson<{
      cloudProjectId?: string;
      sourceRoot?: string;
      wikiDir?: string;
      confirmMismatch?: boolean;
    }>(request);
    if (!body.cloudProjectId || !body.sourceRoot || !body.wikiDir) {
      throw new HttpError(400, "Cloud project, source root, and wiki dir are required");
    }

    // These run independently. Only the Cloud project id crosses the network;
    // absolute machine paths stay within local filesystem calls.
    const [local, snapshots] = await Promise.all([
      localWikiRevision(body.wikiDir),
      listProjectSnapshots(config, accessToken, body.cloudProjectId),
    ]);
    const currentDefault = snapshots.find((snapshot) => snapshot.isCurrent && snapshot.isDefaultRef);
    const mismatch = currentDefault !== undefined && currentDefault.wikiRevision !== local.wikiRevision;
    if (mismatch && !body.confirmMismatch) {
      return NextResponse.json({
        error: "The selected wiki does not match the Cloud project's current default snapshot. Confirm the mismatch before replacing an existing binding.",
        mismatch: true,
        localWikiRevision: local.wikiRevision,
        cloudWikiRevision: currentDefault.wikiRevision,
      }, { status: 409 });
    }

    const project = await reconnectCloudProject({
      cloudProjectId: body.cloudProjectId,
      sourceRoot: body.sourceRoot,
      wikiDir: body.wikiDir,
    });
    return NextResponse.json({
      cloudProjectId: project.cloudProjectId,
      sourceRoot: project.path,
      wikiDir: effectiveWikiDir(project),
      localWikiRevision: local.wikiRevision,
      matchedCurrentSnapshot: !mismatch,
      pageCount: local.pageCount,
      assetCount: local.assetCount,
    });
  } catch (cause) {
    const status = cause instanceof HttpError ? cause.status : 400;
    return NextResponse.json({
      error: cause instanceof Error ? cause.message : String(cause),
    }, { status });
  }
}
