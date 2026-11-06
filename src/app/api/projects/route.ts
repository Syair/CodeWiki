import { readdir } from "node:fs/promises";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
  addProject,
  effectiveWikiDir,
  loadRegistry,
  removeProject,
  setOutputPath,
  type EnrichedRegistry,
} from "@/lib/projects/registry";
import { migrateOutput } from "@/lib/wiki/store/wiki-dir-migration";
import { handle, parseBody } from "@/app/api/http-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A project's registered path: the registry's own key. */
const ProjectPath = z.string().min(1);

/**
 * The registry, with each project enriched (ADR-0023) by its resolved wiki
 * directory and whether that directory currently holds anything — the switcher
 * uses `wikiHasContent` to disable "Migrate now" when there is nothing to move.
 */
export async function GET() {
  return handle(async () => {
    const reg = await loadRegistry();
    const projects = await Promise.all(
      reg.projects.map(async (p) => {
        const dir = effectiveWikiDir(p);
        return { ...p, effectiveWikiDir: dir, wikiHasContent: await hasContent(dir) };
      }),
    );
    return NextResponse.json({ projects, currentPath: reg.currentPath } satisfies EnrichedRegistry);
  }, "api/projects");
}

/** Whether `dir` holds anything; a dir not created yet holds nothing to migrate. */
async function hasContent(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).length > 0;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(
      req,
      z.object({ path: ProjectPath, name: z.string().optional(), outputPath: z.string().optional() }),
    );
    return NextResponse.json(await addProject(body));
  });
}

/**
 * Change a project's wiki output location (ADR-0023).
 *   - op:"edit"    → setOutputPath: repoint registry only, no file movement.
 *   - op:"migrate" → migrateOutput: move the existing wiki, then repoint.
 * `outputPath: null`/"" clears the override (back to the in-repo default);
 * for migrate that moves the wiki back in-repo. Guard violations are the
 * registry's and the migration's own refusals, each with its outcome class: a
 * relative or forbidden path is a 400, an unregistered project a 404, a
 * collision, non-empty destination or nothing to migrate a 409, a generation
 * in progress busy. Anything else is an internal fault, never the caller's.
 */
export async function PATCH(req: Request) {
  return handle(async () => {
    const body = await parseBody(
      req,
      z.object({
        path: ProjectPath,
        outputPath: z.string().nullable().optional(),
        op: z.enum(["edit", "migrate"]).optional(),
      }),
    );
    const outputPath = body.outputPath ?? null;
    const project =
      body.op === "migrate"
        ? await migrateOutput(body.path, outputPath)
        : await setOutputPath(body.path, outputPath);
    return NextResponse.json(project);
  });
}

export async function DELETE(req: Request) {
  return handle(async () => {
    const { path } = await parseBody(req, z.object({ path: ProjectPath }));
    await removeProject(path);
    return new Response(null, { status: 204 });
  });
}
