/**
 * /api/workspaces/feature-map?id=<workspace id> — Feature map generation for
 * the members of a **Workspace** (COD-271).
 *
 * POST starts one run over the members the person picked, named by their
 * member identities and kept in the workspace's order; GET reads it; DELETE
 * cancels it, and the member run in flight with it. Like workspace search, it
 * names its targets by workspace id only: every member is resolved through
 * the registry, so a request cannot point a run at a directory the user did
 * not register. Each member's proposal waits in that member's own project,
 * where its review and approval are the ordinary ones.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { AgentSelectionFields } from "@/app/api/preamble";
import { readSelectedRun, requireRunId } from "@/app/api/run-route";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";
import { OperationError } from "@/lib/outcome";
import { readWorkspace, resolveWorkspaceMembers } from "@/lib/projects/workspaces";
import type { RunRead } from "@/lib/runs/run-model";
import {
  cancelWorkspaceMapRun,
  getWorkspaceMapRun,
  startWorkspaceMapRun,
  workspaceRunKey,
  type WorkspaceMapRunSnapshot,
} from "@/lib/wiki/map-generation/workspace-run";
import { requireProjectAgent } from "@/lib/wiki/operations/project-agent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CONTEXT = "api/workspaces/feature-map";

function workspaceId(req: Request): string {
  const id = new URL(req.url).searchParams.get("id") ?? "";
  if (id === "") throw new HttpError(400, "Name the workspace: ?id=<workspace id>");
  return id;
}

export async function POST(req: Request) {
  return handle(async () => {
    const { members: picked, ...selection } = await parseBody(
      req,
      z.object({ ...AgentSelectionFields, members: z.array(z.string().min(1)).min(1) }),
    );
    const workspace = await readWorkspace(workspaceId(req));
    const outside = picked.filter((identity) => !workspace.members.includes(identity));
    if (outside.length > 0) throw new HttpError(400, `Not a member of this workspace: ${outside.join(", ")}`);
    // The workspace's order, whatever order the request listed them in.
    const contextMembers = await resolveWorkspaceMembers(workspace);
    const selected = new Set(picked);
    const members = contextMembers.filter((member) => selected.has(member.identity));
    const first = members.find((member) => member.project !== null)?.project;
    if (!first) {
      throw new OperationError("conflict", "None of these members is a registered project any more.");
    }
    // Resolved once up front, so an Agent that cannot run is refused before
    // any member starts; each member's own calls are resolved for, and billed
    // to, that member.
    const agent = await requireProjectAgent({ cwd: first.path }, selection);
    const started = startWorkspaceMapRun({
      cwd: workspaceRunKey(workspace.id),
      agent,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      members,
      contextMembers,
      workspaceLocation: workspace.location,
      // Started by the person using the web app, for them.
      authority: "human",
      agentFor: (target) => requireProjectAgent(target, selection),
    });
    if (!started.ok) {
      throw new OperationError("busy", "A Feature map generation run is already in progress for this workspace");
    }
    return NextResponse.json(started.snapshot, { status: 202 });
  }, CONTEXT);
}

export async function GET(req: Request) {
  return handle(
    async () => NextResponse.json(readSelectedRun(req, getWorkspaceMapRun(workspaceId(req)))),
    CONTEXT,
  );
}

export async function DELETE(req: Request) {
  return handle(
    async () =>
      NextResponse.json({
        run: cancelWorkspaceMapRun(workspaceId(req), requireRunId(req)),
      } satisfies RunRead<WorkspaceMapRunSnapshot>),
    CONTEXT,
  );
}
