/**
 * The address of a place on a **Workspace**'s Feature map: the Workspace, and
 * the Feature it selects, named by its member and its Feature id.
 * Project-relative like every reader URL, so the link layer keeps it in the
 * tab's project: the Workspace map reads the registry, not the project that
 * serves it.
 *
 * A member is named by its **Project id**, the one name a Feature of another
 * project has (a hand-over stores it), so a link here keeps working when the
 * member's checkout moves. Free of Node imports: client components build these.
 */

import { hasMintedIdFormat } from "@/lib/wiki/page/id-format";
import { withSearchParams, type PageSearchParams } from "@/lib/wiki/page/page-url";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import type { ProjectId } from "@/lib/wiki/placement/policy";

export const WORKSPACE_MAP_PATH = "/wiki/workspace/map";

/** The Feature the reader selected, by its member's Project id and its id; both null for none. */
export type WorkspaceMapPlace = { member: ProjectId | null; feature: FeatureId | null };

const PARAMS = { workspace: "w", member: "m", feature: "f" } as const;

/** `workspace`'s map, with `place`'s Feature selected when it names one. */
export function workspaceMapWikiUrl(workspace: string, place: Partial<WorkspaceMapPlace> = {}): string {
  const { member = null, feature = null } = place;
  const selects = member !== null && feature !== null;
  return withSearchParams(WORKSPACE_MAP_PATH, {
    [PARAMS.workspace]: workspace,
    [PARAMS.member]: selects ? member : undefined,
    [PARAMS.feature]: selects ? feature : undefined,
  });
}

function param(params: PageSearchParams | URLSearchParams, key: string): string | null {
  if (params instanceof URLSearchParams) return params.get(key);
  const value = params[key];
  return (Array.isArray(value) ? value[0] : value) ?? null;
}

/** `raw` as a minted id, ASCII case folded as reader-url.ts reads one, or null. */
function minted<Id extends string>(raw: string | null): Id | null {
  if (raw === null) return null;
  const id = raw.replace(/[a-z]+/g, (letters) => letters.toUpperCase());
  return hasMintedIdFormat(id) ? (id as Id) : null;
}

/**
 * The Workspace and the place a query names. What is not an id is dropped,
 * and a member or a Feature without the other selects nothing: the view then
 * shows the map with nothing selected, never an error.
 */
export function readWorkspaceMapPlace(params: PageSearchParams | URLSearchParams): {
  workspace: string | null;
  place: WorkspaceMapPlace;
} {
  const member = minted<ProjectId>(param(params, PARAMS.member));
  const feature = minted<FeatureId>(param(params, PARAMS.feature));
  return {
    workspace: param(params, PARAMS.workspace),
    place: member && feature ? { member, feature } : { member: null, feature: null },
  };
}
