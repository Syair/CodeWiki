/**
 * The address of a place on a **Workspace**'s Feature map: the Workspace, and
 * the member, Feature domain and Feature it opens. Project-relative like
 * every reader URL, so the link layer keeps it in the tab's project: the
 * Workspace map reads the registry, not the project that serves it.
 *
 * A member is named by its **Project id**, the one name a Feature of another
 * project has (a hand-over stores it), so a link here keeps working when the
 * member's checkout moves. Free of Node imports: client components build these.
 */

import { hasMintedIdFormat } from "@/lib/wiki/page/id-format";
import { withSearchParams, type PageSearchParams } from "@/lib/wiki/page/page-url";
import type { FeatureDomainId, FeatureId } from "@/lib/wiki/feature-map/id";
import { NO_DOMAIN, type DomainKey } from "@/lib/wiki/feature-map/layers";
import type { ProjectId } from "@/lib/wiki/placement/policy";

export const WORKSPACE_MAP_PATH = "/wiki/workspace/map";

/** Where the reader stands: the first level when `member` is null, a Feature domain, or one Feature selected. */
export type WorkspaceMapPlace = {
  member: ProjectId | null;
  domain: DomainKey | null;
  feature: FeatureId | null;
};

const PARAMS = { workspace: "w", member: "m", domain: "d", feature: "f" } as const;

/**
 * A place on `workspace`'s map. A selected Feature's URL carries no Feature
 * domain: the Feature decides which one is open, so every link to it is the
 * same URL.
 */
export function workspaceMapWikiUrl(workspace: string, place: Partial<WorkspaceMapPlace> = {}): string {
  const { member = null, domain = null, feature = null } = place;
  return withSearchParams(WORKSPACE_MAP_PATH, {
    [PARAMS.workspace]: workspace,
    [PARAMS.member]: member ?? undefined,
    [PARAMS.domain]: member && !feature ? (domain ?? undefined) : undefined,
    [PARAMS.feature]: member ? (feature ?? undefined) : undefined,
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
 * and a Feature domain or a Feature without its member names nothing: the
 * view then opens the level above, never an error.
 */
export function readWorkspaceMapPlace(params: PageSearchParams | URLSearchParams): {
  workspace: string | null;
  place: WorkspaceMapPlace;
} {
  const member = minted<ProjectId>(param(params, PARAMS.member));
  const rawDomain = param(params, PARAMS.domain);
  const domain = rawDomain === NO_DOMAIN ? NO_DOMAIN : minted<FeatureDomainId>(rawDomain);
  return {
    workspace: param(params, PARAMS.workspace),
    place: {
      member,
      domain: member ? domain : null,
      feature: member ? minted<FeatureId>(param(params, PARAMS.feature)) : null,
    },
  };
}
