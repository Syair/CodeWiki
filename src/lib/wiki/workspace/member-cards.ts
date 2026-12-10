/**
 * What a **Workspace**'s Projects screen says of each member (COD-302): its
 * status ({@link WorkspaceMemberStatus}), whether its **Feature map** can be
 * read and how many Features it holds, and the address of its own wiki.
 *
 * The address is the member's canonical reader URL, offered only where a link
 * to its **Project id** opens this very checkout: another checkout may hold
 * the same id and have been chosen to serve it (`projectIdOpenings`). Every
 * other case is said in words, and nothing here writes a Project id or
 * changes the app's current project. Read on every request and stored nowhere.
 */

import type { ResolvedMember } from "@/lib/projects/workspaces";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import { parseProjectSegment, inProject } from "@/lib/wiki/placement/reader-url";
import { accessMember, readMemberStatuses, type WorkspaceMemberStatus } from "./members";
import { projectIdOpenings, readProjectCheckouts } from "./project-checkouts";

/** Whether a member's Feature map can be read: `none` before one is generated. */
export type MemberMapState = "ok" | "none" | "unreadable";

export type MemberCard = WorkspaceMemberStatus & {
  /** The member's own wiki at its canonical URL; null when no link can name this checkout. */
  wikiUrl: string | null;
  /** Why there is no wiki link, in the reader's words; null when there is one, or the member is a gap. */
  wikiNote: string | null;
  /** Its Feature map's state; null for a member that cannot be read at all. */
  map: MemberMapState | null;
  /** Features its map holds; null unless the map can be read. */
  features: number | null;
};

const NO_ID_NOTE =
  "Its wiki has no Project id, so it has no address of its own yet. Set one from its own wiki: switch to it with the project switcher, then choose Create Project id.";

/** Every member as the Projects screen shows it, in the workspace's order. */
export async function readMemberCards(members: readonly ResolvedMember[]): Promise<MemberCard[]> {
  const [statuses, checkouts] = await Promise.all([readMemberStatuses(members), readProjectCheckouts()]);
  const openings = await projectIdOpenings(checkouts);
  return Promise.all(
    members.map(async (member, index): Promise<MemberCard> => {
      const status = statuses[index]!;
      const access = await accessMember(member);
      if (!access.ok) return { ...status, wikiUrl: null, wikiNote: null, map: null, features: null };

      const loaded = await readFeatureMap(access.target.wikiDir);
      const map: MemberMapState =
        loaded.load.status === "ok" ? "ok" : loaded.load.status === "missing" ? "none" : "unreadable";
      const features = loaded.load.status === "ok" ? loaded.load.map.features.length : null;

      const checkout = checkouts.find(({ project }) => project.path === access.project.path);
      const reading = checkout?.reading;
      const opening = openings.get(access.project.path) ?? null;
      const projectId = reading?.kind === "valid" ? parseProjectSegment(reading.id) : null;
      if (projectId && opening?.kind === "self") {
        return { ...status, wikiUrl: inProject(projectId, "/wiki/features"), wikiNote: null, map, features };
      }
      const wikiNote =
        opening?.kind === "elsewhere"
          ? `Links to its Project id open ${opening.path}, the checkout chosen to serve that id on this machine.`
          : opening?.kind === "ambiguous"
            ? "Several checkouts here hold its Project id. Opening a link to that id asks which one serves it."
            : reading?.kind === "valid"
              ? "Its Project id does not lead to this checkout."
              : NO_ID_NOTE;
      return { ...status, wikiUrl: null, wikiNote, map, features };
    }),
  );
}
