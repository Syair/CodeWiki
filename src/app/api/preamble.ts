/**
 * The app routes' request preamble: which project a request acts on, and the
 * body fields every route names it and its Agent by (the Agent itself is
 * `requireProjectAgent`'s, the one resolver every transport shares). Kept
 * apart from `http-errors.ts` so a route that needs only errors imports no
 * project registry.
 */

import { z } from "zod";
import { PROJECT_CHECKOUT_HEADER, PROJECT_ID_HEADER } from "@/lib/http/project-header";
import { pinCheckout } from "@/lib/wiki/store/checkout-guard";
import { matchesReaderCheckout } from "@/lib/wiki/workspace/checkout-token";
import {
  effectiveWikiDir,
  getCurrentProject,
  type Project,
} from "@/lib/projects/registry";
import { parseProjectSegment } from "@/lib/wiki/placement/reader-url";
import { isValidSlug } from "@/lib/wiki/store/read";
import { appWikiTargetFor, type WikiTarget } from "@/lib/wiki/store/target";
import { resolveRegisteredProjectId } from "@/lib/wiki/workspace/project-checkouts";
import { HttpError } from "./http-errors";

/** A WikiTarget resolved against a *known* project. */
export type ProjectTarget = WikiTarget & { project: Project };

/**
 * The one way an app route resolves the project it acts on. Returns
 * `{ cwd, wikiDir, project }` with `wikiDir` and `project` guaranteed to
 * describe the *same* project (honouring the `outputPath` override via
 * {@link effectiveWikiDir}).
 *
 * The request says which project. One sent from a canonical reader URL
 * carries that URL's **Project id** (`PROJECT_ID_HEADER`, attached by the
 * client transport), and it acts on the one registered checkout the id
 * resolves to. Such a request never
 * falls back to the current project: an id that resolves to no checkout, or
 * to several, is refused, because a tab's read or write landing in another
 * project's wiki is the failure the id exists to prevent. A request with no
 * id comes from a legacy `/wiki/...` URL and acts on the registry's current
 * selection, 409 if there is none.
 *
 * No route takes a *path* off the wire: the target becomes a spawned Agent's
 * working directory *and* a wiki write root, so it is only ever a project the
 * user registered, named by an id that project's own wiki holds. Reader pages
 * render through `resolveReaderScope`, which may fall back to an in-repo
 * `.codewiki/` for a target the process resolved itself; no route does.
 */
export async function requireProjectTarget(req: Request): Promise<ProjectTarget> {
  const named = req.headers.get(PROJECT_ID_HEADER);
  const expected = req.headers.get(PROJECT_CHECKOUT_HEADER);
  if (expected === null) return resolveTarget(named);

  const checked = async () => {
    const target = await resolveTarget(named).catch((error) => {
      if (error instanceof HttpError && error.status !== 400) return null;
      throw error;
    });
    if (!target || !await matchesReaderCheckout(target, expected).catch(() => false)) {
      throw new HttpError(409, "The checkout or wiki changed. Reload and review the current checkout before continuing.");
    }
    return target;
  };
  const target = await checked();
  pinCheckout(async () => { await checked(); }, req.method === "GET");
  return target;
}

async function resolveTarget(named: string | null): Promise<ProjectTarget> {
  if (named !== null) return namedProjectTarget(named);
  const project = await getCurrentProject();
  if (!project) throw new HttpError(409, "No current project");
  return { cwd: project.path, wikiDir: effectiveWikiDir(project), project };
}

async function namedProjectTarget(named: string): Promise<ProjectTarget> {
  // Read as the reader route reads the same segment, so a URL the reader
  // serves is never one whose requests are refused.
  const projectId = parseProjectSegment(named);
  if (!projectId) throw new HttpError(400, `${PROJECT_ID_HEADER} is not a Project id`);
  const resolution = await resolveRegisteredProjectId(projectId);
  switch (resolution.kind) {
    case "resolved":
      return appWikiTargetFor(resolution.checkout.project) as ProjectTarget;
    case "unknown":
      throw new HttpError(404, `Project ${projectId} is not registered on this machine`);
    case "ambiguous":
      throw new HttpError(
        409,
        `Project ${projectId} is held by ${resolution.checkouts.length} registered checkouts; choose one first`,
      );
  }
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
