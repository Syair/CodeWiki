/**
 * A **Workspace** member as its Feature map reads it, off the member's own
 * checkout on every ask: its **Project id**, its `feature-map.json` and the
 * source root its code is read from, or why it has none of them. Shared by
 * the reader that draws the map and the write that checks a **Connection**,
 * so both say the same of a member. App only, as everything that reads the
 * registry.
 */

import type { ResolvedMember } from "@/lib/projects/workspaces";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import { readWikiProjectId } from "@/lib/wiki/placement/policy";
import { accessMember, memberName } from "./members";
import type { MapMember } from "./workspace-map";

export async function readMapMember(resolved: ResolvedMember): Promise<MapMember> {
  const name = memberName(resolved);
  const access = await accessMember(resolved);
  if (!access.ok) return { identity: resolved.identity, name, projectId: null, map: null, note: access.gap.message, cwd: null, wikiDir: null };
  const [id, loaded] = await Promise.all([readWikiProjectId(access.target.wikiDir), readFeatureMap(access.target.wikiDir)]);
  const projectId = id.kind === "valid" ? id.id : null;
  const map = loaded.load.status === "ok" ? loaded.load.map : null;
  const note =
    projectId === null
      ? "Its wiki has no Project id, so no hand-over can name its Features."
      : loaded.load.status === "missing"
        ? "It has no Feature map yet."
        : map === null
          ? "Its Feature map cannot be read."
          : null;
  return {
    identity: resolved.identity,
    name,
    projectId,
    map,
    note,
    cwd: access.target.cwd,
    wikiDir: access.target.wikiDir,
    revision: map === null ? null : loaded.revision,
  };
}
