import { NextResponse } from "next/server";
import {
  addProject,
  loadRegistry,
  removeProject,
} from "@/lib/projects/registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const reg = await loadRegistry();
  return NextResponse.json(reg);
}

export async function POST(req: Request) {
  let body: { path?: string; name?: string };
  try {
    body = (await req.json()) as { path?: string; name?: string };
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  if (!body.path || typeof body.path !== "string") {
    return new Response("Missing path", { status: 400 });
  }
  try {
    const project = await addProject({ path: body.path, name: body.name });
    return NextResponse.json(project);
  } catch (err) {
    return new Response(
      err instanceof Error ? err.message : "Failed to add project",
      { status: 400 },
    );
  }
}

export async function DELETE(req: Request) {
  let body: { path?: string };
  try {
    body = (await req.json()) as { path?: string };
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  if (!body.path) return new Response("Missing path", { status: 400 });
  await removeProject(body.path);
  return new Response(null, { status: 204 });
}
