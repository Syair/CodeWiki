import type { MapMember } from "./workspace-map";

/** A citation can name a lone member without a drawable map or reader URL.
 * Several copies need one positive checkout match, regardless of map health. */
export function projectOwner(members: readonly MapMember[], projectId: string): MapMember | null {
  const candidates = members.filter((member) => member.projectId === projectId);
  if (candidates.length < 2) return candidates[0] ?? null;
  const bound = candidates.filter((member) => member.checkout);
  return bound.length === 1 ? bound[0]! : null;
}

export const AMBIGUOUS_MEMBER = "Several members share this Project id. Choose the checkout for links to identify its Features.";

/** Prefer the identified checkout when explaining a missing map. */
export function namedMember(members: readonly MapMember[], projectId: string) {
  return projectOwner(members, projectId) ?? members.find((member) => member.projectId === projectId);
}
