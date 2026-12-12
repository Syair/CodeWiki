/**
 * A **Workspace** member as its Feature map reads it, off the member's own
 * checkout on every ask: its **Project id**, its `feature-map.json` and the
 * source root its code is read from, or why it has none of them. Shared by
 * the reader that draws the map and the write that checks a **Connection**,
 * so both say the same of a member. App only, as everything that reads the
 * registry.
 */

import type { ResolvedMember } from "@/lib/projects/workspaces";
import { readFeatureMap, type FeatureMapLoad } from "@/lib/wiki/feature-map/load";
import { readWikiProjectId, type WikiProjectIdReading } from "@/lib/wiki/placement/policy";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import { featureMapUrl, featureUrl } from "@/lib/wiki/placement/reader-url";
import { readCheckoutToken } from "./checkout-token";
import { accessMember, memberName } from "./members";
import { projectIdOpenings, readProjectCheckouts } from "./project-checkouts";
import type { MapMember } from "./workspace-map";

export type MemberReading = MapMember & {
  gap: boolean;
  load: FeatureMapLoad | null;
  reading?: WikiProjectIdReading;
  wikiUrl: string | null;
  wikiNote: string | null;
};

/** Writers re-read the members directly under their own guards. A binding
 * grants no write authority and must not hide a duplicate from a writer. */
export async function readLocalMapMember(resolved: ResolvedMember): Promise<MemberReading> {
  const base = { identity: resolved.identity, name: memberName(resolved), wikiUrl: null, wikiNote: null };
  const access = await accessMember(resolved);
  if (!access.ok) {
    return {
      ...base, projectId: null, map: null, note: access.gap.message, cwd: null, wikiDir: null,
      gap: access.gap.kind !== "wiki-missing", load: null,
    };
  }
  const { cwd, wikiDir } = access.target;
  const [reading, loaded] = await Promise.all([readWikiProjectId(wikiDir), readFeatureMap(wikiDir)]);
  const projectId = reading.kind === "valid" ? reading.id : null;
  const map = loaded.load.status === "ok" ? loaded.load.map : null;
  const note =
    projectId === null
      ? "Its wiki has no Project id, so no hand-over can name its Features."
      : loaded.load.status === "missing"
        ? "It has no Feature map yet."
        : map === null
          ? "Its Feature map cannot be read."
          : null;
  return { ...base, projectId, map, note, cwd, wikiDir, revision: map ? loaded.revision : null, gap: false, reading, load: loaded.load };
}

/** Cards and both diagrams share the member reads and the binding snapshot. */
export async function readMapMembers(members: readonly ResolvedMember[]): Promise<MemberReading[]> {
  const [readings, checkouts] = await Promise.all([Promise.all(members.map(readLocalMapMember)), readProjectCheckouts()]);
  const openings = await projectIdOpenings(checkouts);
  const byPath = new Map(checkouts.map((checkout) => [checkout.project.path, checkout]));
  return Promise.all(readings.map(async (member): Promise<MemberReading> => {
    const { projectId, cwd, wikiDir } = member;
    if (!projectId || !cwd || !wikiDir) return member;
    const registered = byPath.get(cwd);
    const opening = registered?.wikiDir === wikiDir && registered.reading.kind === "valid" && registered.reading.id === projectId
      ? openings.get(cwd) : null;
    const checkout = opening?.kind === "self" ? await readCheckoutToken(projectId, { cwd, wikiDir }) : null;
    if (checkout) return { ...member, checkout, wikiUrl: featureMapUrl(projectId, checkout) };
    const wikiNote =
      opening?.kind === "elsewhere"
        ? `Links to its Project id open ${opening.path}, the checkout chosen to serve that id on this machine.`
        : opening?.kind === "ambiguous"
          ? "Several checkouts here hold its Project id. Opening a link to that id asks which one serves it."
          : "Its Project id does not lead to this checkout.";
    return { ...member, checkout: null, wikiNote };
  }));
}

export async function readMapMember(resolved: ResolvedMember): Promise<MapMember> {
  return (await readMapMembers([resolved]))[0]!;
}

export function memberFeatureUrl(member: MapMember, feature: Feature) {
  return member.projectId && member.checkout ? featureUrl(member.projectId, feature, member.checkout) : null;
}
