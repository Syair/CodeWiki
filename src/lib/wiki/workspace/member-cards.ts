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
import { readFeatureMap, type FeatureMapLoad } from "@/lib/wiki/feature-map/load";
import type { WikiProjectIdReading } from "@/lib/wiki/placement/policy";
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
  /** Why its Feature map cannot be read, for its repair; null unless `map` is `unreadable`. */
  mapProblem: string | null;
};

const NO_ID_NOTE =
  "Its wiki has no Project id, so it has no address of its own yet. Set one from its own wiki: switch to it with the project switcher, then choose Create Project id.";

/** Longest stretch of an invalid string id quoted back to the reader. */
const PREVIEW_CHARS = 40;

/**
 * What an invalid `project.id` holds, in a few words. It comes off disk and
 * may be anything: a string is quoted up to a bounded preview, and an array
 * or object is named by its type and never walked, so a deeply nested value
 * cannot make describing it throw and take the other members down with it.
 */
function describeRaw(raw: unknown): string {
  if (typeof raw === "string") {
    const preview = raw.length > PREVIEW_CHARS ? `${raw.slice(0, PREVIEW_CHARS)}…` : raw;
    return `"${preview}"`;
  }
  if (Array.isArray(raw)) return "an array";
  if (raw === null) return "null";
  if (typeof raw === "object") return "an object";
  return typeof raw === "number" || typeof raw === "boolean" ? String(raw) : `a ${typeof raw}`;
}

/**
 * Why a wiki has no Project id to link by. Only an absent one is created from
 * the project's own wiki; one that is there but cannot be used is never minted
 * over, so it is repaired in its `policy.json` instead.
 */
function noIdNote(reading: WikiProjectIdReading | undefined): string {
  switch (reading?.kind) {
    case "invalid":
      return `Its wiki's policy.json holds a Project id that is not one (${describeRaw(reading.raw)}), so it has no address of its own. Repair project.id in that policy.json: a new Project id is not created over it.`;
    case "corrupt":
      return `Its wiki's policy.json cannot be used (${reading.problem}), so it has no address of its own. Repair that file: a Project id is not created over it.`;
    case "unreadable":
      return `Its wiki's policy.json cannot be read (${reading.problem}), so it has no address of its own. Make the file readable again.`;
    default:
      return NO_ID_NOTE;
  }
}

/** What is wrong with a Feature map that cannot be read, in the reader's words; null when it can, or there is none. */
function mapProblemOf(load: FeatureMapLoad): string | null {
  switch (load.status) {
    case "corrupt":
      return `Its feature-map.json is not a Feature map: ${load.problems.slice(0, 3).join("; ")}. Repair it in its own wiki; generation does not write over it.`;
    case "unsupported-version":
      return `Its feature-map.json was written by a newer CodeWiki (schemaVersion ${load.found}; this one reads ${load.supported}).`;
    case "unreadable":
      return `Its feature-map.json cannot be read: ${load.reason}`;
    default:
      return null;
  }
}

/** Every member as the Projects screen shows it, in the workspace's order. */
export async function readMemberCards(members: readonly ResolvedMember[]): Promise<MemberCard[]> {
  const [statuses, checkouts] = await Promise.all([readMemberStatuses(members), readProjectCheckouts()]);
  const openings = await projectIdOpenings(checkouts);
  return Promise.all(
    members.map(async (member, index): Promise<MemberCard> => {
      const status = statuses[index]!;
      const access = await accessMember(member);
      if (!access.ok) return { ...status, wikiUrl: null, wikiNote: null, map: null, features: null, mapProblem: null };

      const loaded = await readFeatureMap(access.target.wikiDir);
      const map: MemberMapState =
        loaded.load.status === "ok" ? "ok" : loaded.load.status === "missing" ? "none" : "unreadable";
      const features = loaded.load.status === "ok" ? loaded.load.map.features.length : null;
      const mapProblem = mapProblemOf(loaded.load);

      const checkout = checkouts.find(({ project }) => project.path === access.project.path);
      const reading = checkout?.reading;
      const opening = openings.get(access.project.path) ?? null;
      const projectId = reading?.kind === "valid" ? parseProjectSegment(reading.id) : null;
      if (projectId && opening?.kind === "self") {
        return { ...status, wikiUrl: inProject(projectId, "/wiki/features"), wikiNote: null, map, features, mapProblem };
      }
      const wikiNote =
        opening?.kind === "elsewhere"
          ? `Links to its Project id open ${opening.path}, the checkout chosen to serve that id on this machine.`
          : opening?.kind === "ambiguous"
            ? "Several checkouts here hold its Project id. Opening a link to that id asks which one serves it."
            : reading?.kind === "valid"
              ? "Its Project id does not lead to this checkout."
              : noIdNote(reading);
      return { ...status, wikiUrl: null, wikiNote, map, features, mapProblem };
    }),
  );
}
