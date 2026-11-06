/**
 * The app routes' request preamble: which project a request acts on, and the
 * body fields every route names it and its Agent by (the Agent itself is
 * `requireProjectAgent`'s, the one resolver every transport shares). Kept
 * apart from `http-errors.ts` so a route that needs only errors imports no
 * project registry.
 */

import { z } from "zod";
import {
  effectiveWikiDir,
  getCurrentProject,
  type Project,
} from "@/lib/projects/registry";
import { isValidSlug } from "@/lib/wiki/store/read";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { HttpError } from "./http-errors";

/** A WikiTarget resolved against a *known* project. */
export type ProjectTarget = WikiTarget & { project: Project };

/**
 * The one way an app route resolves the project it acts on: the registry's
 * current selection and its {@link WikiTarget}, throwing 409 if none.
 * Returns `{ cwd, wikiDir, project }` from a single registry read, with
 * `wikiDir` and `project` guaranteed to describe the *same* project
 * (honouring the ADR-0023 `outputPath` override via {@link effectiveWikiDir}).
 *
 * No route takes a project off the wire: the target becomes a spawned
 * Agent's working directory *and* a wiki write root, so it is only ever a
 * project the user registered and selected. Reader pages render through
 * `resolveAppWikiTarget`, which falls back to an in-repo `.codewiki/` for a
 * target the process resolved itself; no route does.
 */
export async function requireProjectTarget(): Promise<ProjectTarget> {
  const project = await getCurrentProject();
  if (!project) throw new HttpError(409, "No current project");
  return { cwd: project.path, wikiDir: effectiveWikiDir(project), project };
}

/** A Page slug in a request body: one `readPage` could name, or a 400. */
export const PageSlugSchema = z.string().refine(isValidSlug, "not a Page slug");

/**
 * One Agent choice on the wire. Absent means the Agent's own default, and
 * absence is the only spelling of it the client sends (`agentSelectionBody`),
 * so an empty string is refused on every route rather than read as a default
 * on some and a choice on others.
 */
const AgentChoice = z.string().min(1).optional();

/**
 * The Agent fields of a request body, for a route that runs a chosen Agent:
 * spread into its body schema, so every route reads them by one rule.
 */
export const AgentSelectionFields = {
  agentId: z.string().min(1),
  model: AgentChoice,
  effort: AgentChoice,
};

/** The Agent fields for a route that may run the first available Agent (Ask, a consolidation review). */
export const DefaultAgentSelectionFields = { ...AgentSelectionFields, agentId: AgentChoice };
