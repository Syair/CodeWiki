import { readdir } from "node:fs/promises";
import { NextResponse } from "next/server";
import {
  addProject,
  effectiveWikiDir,
  loadRegistry,
  migrateOutput,
  removeProject,
  setOutputPath,
} from "@/lib/projects/registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The registry, with each project enriched (ADR-0023) by its resolved wiki
 * directory and whether that directory currently holds anything — the switcher
 * uses `wikiHasContent` to disable "Migrate now" when there is nothing to move.
 */
export async function GET() {
  const reg = await loadRegistry();
  const projects = await Promise.all(
    reg.projects.map(async (p) => {
      const dir = effectiveWikiDir(p);
      let wikiHasContent = false;
      try {
        wikiHasContent = (await readdir(dir)).length > 0;
      } catch {
        // dir doesn't exist yet — nothing to migrate
      }
      return { ...p, effectiveWikiDir: dir, wikiHasContent };
    }),
  );
  return NextResponse.json({ projects, currentPath: reg.currentPath });
}

export async function POST(req: Request) {
  let body: { path?: string; name?: string; outputPath?: string };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  if (!body.path || typeof body.path !== "string") {
    return new Response("Missing path", { status: 400 });
  }
  try {
    const project = await addProject({
      path: body.path,
      name: body.name,
      outputPath: body.outputPath,
    });
    return NextResponse.json(project);
  } catch (err) {
    return new Response(
      err instanceof Error ? err.message : "Failed to add project",
      { status: 400 },
    );
  }
}

/**
 * Change a project's wiki output location (ADR-0023).
 *   - op:"edit"    → setOutputPath: repoint registry only, no file movement.
 *   - op:"migrate" → migrateOutput: move the existing wiki, then repoint.
 * `outputPath: null`/"" clears the override (back to the in-repo default);
 * for migrate that moves the wiki back in-repo. Guard violations (relative
 * path, cross-project collision, non-empty destination, generation in
 * progress, nothing to migrate) come back as 400 with the message.
 */
export async function PATCH(req: Request) {
  let body: { path?: string; outputPath?: string | null; op?: "edit" | "migrate" };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  if (!body.path || typeof body.path !== "string") {
    return new Response("Missing path", { status: 400 });
  }
  const outputPath = body.outputPath ?? null;
  try {
    const project =
      body.op === "migrate"
        ? await migrateOutput(body.path, outputPath)
        : await setOutputPath(body.path, outputPath);
    return NextResponse.json(project);
  } catch (err) {
    return new Response(
      err instanceof Error ? err.message : "Failed to update output location",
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
