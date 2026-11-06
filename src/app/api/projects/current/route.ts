import { NextResponse } from "next/server";
import { setCurrentProject } from "@/lib/projects/registry";
import { handle, jsonError, parseJson } from "@/app/api/http-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<{ path?: string }>(req);
    if (!body.path) return jsonError("Missing path", 400);
    const project = await setCurrentProject(body.path);
    return NextResponse.json(project);
  });
}
