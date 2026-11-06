/**
 * The app routes' request preamble: which project a request acts on, and the
 * Agent it runs. Kept apart from `http-errors.ts` so a route that needs
 * neither imports no project registry or Agent runtime.
 */

import type { Agent } from "@/lib/agents/agent";
import {
  effectiveWikiDir,
  getCurrentProject,
  getProjectByPath,
  type Project,
} from "@/lib/projects/registry";
import type { NativeRuntimePolicy } from "@/lib/agents/runtime/policy";
import { requireProjectAgent } from "@/lib/wiki/operations/project-agent";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { HttpError } from "./http-errors";

/** A WikiTarget resolved against a *known* project. */
type ProjectTarget = WikiTarget & { project: Project };

/**
 * The one way an app route resolves the project it acts on: `opts.cwd`'s
 * project, else the registry's current selection, and its {@link WikiTarget},
 * throwing 409 if none. Returns `{ cwd, wikiDir, project }` from a single
 * registry read, with `wikiDir` and `project` guaranteed to describe the
 * *same* project (honouring the ADR-0023 `outputPath` override via
 * {@link effectiveWikiDir}).
 *
 * One rule, whether or not the `cwd` came off the wire: it names a project
 * the user registered, or the request is a 409. A caller-supplied `cwd`
 * becomes a spawned agent's working directory *and* a wiki write root, so it
 * has to name a project the user registered; the registry lookup is that
 * check. Reader pages render through `resolveAppWikiTarget`, which falls back
 * to an in-repo `.codewiki/` for a target the process resolved itself; no
 * route does, so every step of one workflow (a plan started for a project,
 * then approved, retried or cancelled) acts on the same project.
 */
export async function requireProjectTarget(
  opts: { cwd?: string } = {},
): Promise<ProjectTarget> {
  const project = opts.cwd
    ? await getProjectByPath(opts.cwd)
    : await getCurrentProject();
  if (!project) throw new HttpError(409, "No current project");
  return { cwd: project.path, wikiDir: effectiveWikiDir(project), project };
}

/**
 * The Agent a request runs on `target` (requested id, else first available,
 * with an optional model and effort), drawing on that project's capacity
 * pool and reporting into its telemetry (COD-172). A refusal is thrown as the
 * resolver's outcome class, which `handle` answers with its status. An empty
 * string on the wire means the default, as an absent field does.
 */
export function requireAgent(
  target: WikiTarget,
  selection: { agentId?: string; model?: string; effort?: string },
  options: { runtimePolicy?: Partial<NativeRuntimePolicy> } = {},
): Promise<Agent> {
  return requireProjectAgent(
    target,
    {
      agentId: selection.agentId || undefined,
      model: selection.model || undefined,
      effort: selection.effort || undefined,
    },
    options,
  );
}
