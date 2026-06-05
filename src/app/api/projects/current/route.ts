import { NextResponse } from "next/server";
import { setCurrentProject } from "@/lib/projects/registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  let body: { path?: string };
  try {
    body = (await req.json()) as { path?: string };
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  if (!body.path) return new Response("Missing path", { status: 400 });
  try {
    const project = await setCurrentProject(body.path);
    return NextResponse.json(project);
  } catch (err) {
    return new Response(
      err instanceof Error ? err.message : "Failed to switch project",
      { status: 400 },
    );
  }
}
