/**
 * Which registered checkout a **Project id** names on this machine.
 *
 * The mapping is derived on every ask and stored nowhere: the id lives in
 * each wiki's **Wiki policy**, so the registry only has to say where the
 * checkouts are. A stored copy would go stale the moment a wiki is cloned,
 * forked or re-registered from a new path, and would be a second place for
 * the id to disagree with itself.
 *
 * App only, like everything that reads the registry: the Live endpoint and
 * the CLI read their one wiki's id through `readWikiProjectId`.
 */

import { effectiveWikiDir, loadRegistry, type Project } from "@/lib/projects/registry";
import {
  readWikiProjectId,
  type ProjectId,
  type WikiProjectIdReading,
} from "@/lib/wiki/placement/policy";

/** One registered project and what its wiki dir says its Project id is. */
export type ProjectCheckout = {
  project: Project;
  wikiDir: string;
  reading: WikiProjectIdReading;
};

/**
 * Every registered project with its Project id reading, in registry order.
 * A project whose wiki is missing, uninitialised or unreadable is listed with
 * that reading, never dropped, so a caller can say which checkouts it could
 * not ask.
 */
export async function readProjectCheckouts(): Promise<ProjectCheckout[]> {
  const { projects } = await loadRegistry();
  return Promise.all(
    projects.map(async (project) => {
      const wikiDir = effectiveWikiDir(project);
      return { project, wikiDir, reading: await readWikiProjectId(wikiDir) };
    }),
  );
}

/**
 * Where a Project id leads. `ambiguous` is an answer, not a failure to be
 * papered over: a copy that kept its id is another checkout of the same
 * project, and only the user knows which one a link meant. It lists every
 * holder so the caller can ask, and it is the one place a stored choice may
 * later narrow to `resolved` (the explicit binding, M2).
 */
export type ProjectIdResolution =
  | { kind: "resolved"; checkout: ProjectCheckout }
  | { kind: "ambiguous"; checkouts: ProjectCheckout[] }
  | { kind: "unknown" };

/**
 * Resolve `id` among `checkouts`. Only a wiki that reads the id as valid
 * holds it. Neither the app's current project nor the list's order ever
 * breaks a tie.
 */
export function resolveProjectId(
  id: ProjectId,
  checkouts: readonly ProjectCheckout[],
): ProjectIdResolution {
  const holders = checkouts.filter(
    ({ reading }) => reading.kind === "valid" && reading.id === id,
  );
  const [only] = holders;
  if (only === undefined) return { kind: "unknown" };
  return holders.length === 1
    ? { kind: "resolved", checkout: only }
    : { kind: "ambiguous", checkouts: holders };
}

/** {@link resolveProjectId} over the registry as it is now. */
export async function resolveRegisteredProjectId(id: ProjectId): Promise<ProjectIdResolution> {
  return resolveProjectId(id, await readProjectCheckouts());
}
