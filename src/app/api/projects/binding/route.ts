import { NextResponse } from "next/server";
import { z } from "zod";
import { parseProjectId } from "@/lib/wiki/placement/policy";
import { bindProjectCheckout } from "@/lib/wiki/workspace/project-checkouts";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Bind a Project id to one of the registered checkouts that hold it. The
 * request names both, since it is itself the answer to "which project": it
 * carries no project of its own to resolve.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(
      req,
      z.object({
        projectId: z.string().min(1),
        path: z.string().min(1),
        expectedPath: z.string().min(1).nullable().optional(),
      }),
    );
    const projectId = parseProjectId(body.projectId);
    if (!projectId) throw new HttpError(400, "projectId is not a Project id");
    const { project } = await bindProjectCheckout(projectId, body.path, body.expectedPath);
    return NextResponse.json({ projectId, path: project.path });
  }, "api/projects/binding");
}
