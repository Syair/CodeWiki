import { NextResponse } from "next/server";
import { z } from "zod";
import { effectiveWikiDir, getProjectByPath } from "@/lib/projects/registry";
import { OperationError } from "@/lib/outcome";
import { establishProjectId } from "@/lib/wiki/publication/project-id";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Give a registered project's wiki its Project id: the app's form of
 * `codewiki project-id --init`, asked for by a person. It never replaces an
 * id the wiki already holds, and it names its project by path because the
 * project has no id to be named by yet.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const { path } = await parseBody(req, z.object({ path: z.string().min(1) }));
    const project = await getProjectByPath(path);
    if (!project) throw new HttpError(404, `Project not registered: ${path}`);
    const result = await establishProjectId(effectiveWikiDir(project), {
      authority: "human",
      request: { kind: "init" },
    });
    switch (result.status) {
      case "minted":
      case "kept":
        return NextResponse.json({ projectId: result.id, minted: result.status === "minted" });
      case "busy":
        throw new OperationError("busy", "Another write holds this wiki. Try again when it finishes.");
      case "no-wiki":
        throw new OperationError(
          "conflict",
          "This project has no wiki yet. A Project id is stored in the wiki, so generate a Page first.",
        );
      case "invalid":
        throw new OperationError(
          "conflict",
          `policy.json holds a Project id that is not one (${JSON.stringify(result.raw)}). Correct or remove it by hand; nothing was written.`,
        );
      case "corrupt":
      case "unreadable":
      case "unwritable":
        throw new OperationError("conflict", `${result.problem} Nothing was written.`);
      // `init` never forks, and the app's authority may always ask.
      case "forked":
      case "fork-mismatch":
      case "forbidden":
        throw new Error(`unexpected Project id outcome: ${result.status}`);
    }
  }, "api/projects/id");
}
