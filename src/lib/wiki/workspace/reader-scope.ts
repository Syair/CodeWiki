/**
 * Which project a reader request is about (CONTEXT.md, **Project id**).
 *
 * A canonical URL names its project, and that name is resolved to a checkout
 * with no fallback: the app's current project is never an answer to "which
 * project is `/p/<id>`". A legacy `/wiki/...` URL names none, so it is the
 * one request that reads the current project, and when that project has a
 * Project id the answer is the canonical URL to go to instead.
 *
 * App only, like everything that reads the registry.
 */

import { parseProjectSegment } from "@/lib/wiki/placement/reader-url";
import { readWikiProjectId, type ProjectId } from "@/lib/wiki/placement/policy";
import { appWikiTargetFor, resolveAppWikiTarget, type WikiTarget } from "@/lib/wiki/store/target";
import { resolveRegisteredProjectId, type ProjectCheckout } from "./project-checkouts";

/**
 * - `served`: read this target. `projectId` is the id the URL named, or null
 *   for a legacy URL of a project that has none, whose links stay `/wiki/...`;
 * - `moved`: a legacy URL of a project that has a Project id. Its canonical
 *   URL is under `projectId`;
 * - `unknown`: no checkout registered on this machine holds the id;
 * - `ambiguous`: several do, and the user has bound none of them;
 * - `malformed`: the project segment is not a Project id at all.
 */
export type ReaderScope =
  | { kind: "served"; target: WikiTarget; projectId: ProjectId | null }
  | { kind: "moved"; projectId: ProjectId }
  | { kind: "unknown"; projectId: ProjectId }
  | { kind: "ambiguous"; projectId: ProjectId; checkouts: ProjectCheckout[] }
  | { kind: "malformed" };

/**
 * Resolve the `[projectId]` segment of a reader route; `undefined` for the
 * legacy tree, which has none.
 */
export async function resolveReaderScope(projectSegment: string | undefined): Promise<ReaderScope> {
  if (projectSegment === undefined) {
    const target = await resolveAppWikiTarget();
    // An id that is absent, invalid or unreadable serves the legacy tree: a
    // read never mints one, and a wiki nobody initialised must stay readable.
    const reading = await readWikiProjectId(target.wikiDir);
    return reading.kind === "valid"
      ? { kind: "moved", projectId: reading.id }
      : { kind: "served", target, projectId: null };
  }

  const projectId = parseProjectSegment(projectSegment);
  if (!projectId) return { kind: "malformed" };
  const resolution = await resolveRegisteredProjectId(projectId);
  switch (resolution.kind) {
    case "resolved":
      return { kind: "served", target: appWikiTargetFor(resolution.checkout.project), projectId };
    case "ambiguous":
      return { kind: "ambiguous", projectId, checkouts: resolution.checkouts };
    case "unknown":
      return { kind: "unknown", projectId };
  }
}
