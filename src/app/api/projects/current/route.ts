import { NextResponse } from "next/server";
import { z } from "zod";
import { setCurrentProject } from "@/lib/projects/registry";
import { handle, parseBody } from "@/app/api/http-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    const { path } = await parseBody(req, z.object({ path: z.string().min(1) }));
    return NextResponse.json(await setCurrentProject(path));
  });
}
