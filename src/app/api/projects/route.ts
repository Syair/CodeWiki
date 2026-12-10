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
import { readWikiProjectId } from "@/lib/wiki/placement/policy";
import { projectIdOpenings } from "@/lib/wiki/workspace/project-checkouts";
import { migrateOutput, wikiDirMigratable } from "@/lib/wiki/store/wiki-dir-migration";
import { handle, parseBody } from "@/app/api/http-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A project's registered path: the registry's own key. */
const ProjectPath = z.string().min(1);

/**
 * The registry, with each project enriched by its resolved wiki
 * directory, whether the migration would move it — the switcher uses
 * `wikiMigratable` to disable "Migrate now" when the move would be refused —
 * and its Project id, which is how the switcher tells which project a
 * canonical URL shows.
 */
export async function GET() {
  return handle(async () => {
    const reg = await loadRegistry();
    const checkouts = await Promise.all(
      reg.projects.map(async (p) => {
        const dir = effectiveWikiDir(p);
        const [wikiMigratable, reading] = await Promise.all([
          wikiDirMigratable(dir),
          readWikiProjectId(dir),
        ]);
        return { project: p, wikiDir: dir, reading, wikiMigratable };
      }),
    );
    const openings = await projectIdOpenings(checkouts);
    const projects = checkouts.map(({ project, wikiDir, reading, wikiMigratable }) => ({
      ...project,
      effectiveWikiDir: wikiDir,
      wikiMigratable,
      projectId: reading.kind === "valid" ? reading.id : null,
      projectIdOpens: openings.get(project.path) ?? null,
    }));
    return NextResponse.json({ projects, currentPath: reg.currentPath } satisfies EnrichedRegistry);
  }, "api/projects");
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
 * Change a project's wiki output location.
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
