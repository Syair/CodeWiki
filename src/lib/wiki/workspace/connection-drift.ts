/**
 * **Drift** on the evidence of a Workspace's **Connection**s: each citation
 * judged against the checkout of the member it names, by the rule **Map
 * evidence** is judged by (`drift/map-verdict.ts`), so a changed symbol reads
 * **Stale** and a removed file or symbol **Broken** exactly as on a Feature.
 *
 * Citations are grouped by member before anything is read: one checkout is
 * placed once, and each cited file read and parsed once, however many
 * Connections cite it. A citation whose member no Workspace member answers
 * for on this machine, or whose checkout cannot be read, is a gap named by
 * its reason and never Drift: this machine says nothing of code it cannot
 * see. Nothing is written and no **Agent** is asked; a person re-verifies a
 * Connection through the write that edits it.
 */

import type { FileCache } from "@/lib/drift/check";
import { judgeEvidence } from "@/lib/drift/map-verdict";
import type { GitPort } from "@/lib/git";
import { awaitWithAbort, mapBounded } from "@/lib/util/async";
import { openEvidencePlacement, type EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { connectionEvidenceState, type CitationVerdict, type ConnectionVerdicts } from "./connection-drift-model";
import { AMBIGUOUS_MEMBER, projectOwner } from "./member-ownership";
import type { MapMember } from "./workspace-map";
import type { Connection, ConnectionEvidence } from "./workspace-map-file";

export type ConnectionDriftDeps = {
  /** Opens one member's placement; injected so a test can count the checkouts read. */
  openPlacement?: (target: WikiTarget, signal?: AbortSignal) => Promise<EvidencePlacement>;
  git?: GitPort;
  signal?: AbortSignal;
  /**
   * The cache each checkout's cited files are read through, by source root,
   * so a caller can read the very text a verdict was judged on.
   */
  files?: (cwd: string) => FileCache;
};

/** Where one citation sits: its Connection's index and its own. */
type Slot = { connection: number; citation: number };

/** The citations of one member, with where each verdict goes back to. */
type Group = { projectId: string; entries: ConnectionEvidence[]; slots: Slot[] };

const unreachable = (projectId: string) =>
  `No member of this Workspace with the Project id ${projectId} can be read on this machine now: it may not be registered here, or its checkout cannot be read. The citation is not checked.`;

/** The member a Project id names, as the write that captured the citation found it: the first one that has it. */

async function judgeGroup(
  group: Group,
  members: readonly MapMember[],
  open: NonNullable<ConnectionDriftDeps["openPlacement"]>,
  signal?: AbortSignal,
  files?: ConnectionDriftDeps["files"],
): Promise<Omit<CitationVerdict, "projectId">[]> {
  signal?.throwIfAborted();
  const gap = (reason: string) => group.entries.map(({ reference }) => ({ reference, status: "gap" as const, reason }));
  const member = projectOwner(members, group.projectId);
  if (!member) return gap(members.some((m) => m.projectId === group.projectId) ? AMBIGUOUS_MEMBER : unreachable(group.projectId));
  if (!member.cwd || !member.wikiDir) {
    return gap(`${member.name}'s checkout cannot be read${member.note ? `: ${member.note}` : "."} The citation is not checked.`);
  }
  try {
    const target = { cwd: member.cwd, wikiDir: member.wikiDir };
    const placement = await awaitWithAbort(signal ? open(target, signal) : open(target), signal);
    return await judgeEvidence(group.entries, { cwd: member.cwd, placement, signal, ...(files && { files: files(member.cwd) }) });
  } catch (err) {
    signal?.throwIfAborted();
    return gap(`${member.name}'s checkout cannot be read (${(err as Error).message}). The citation is not checked.`);
  }
}

/**
 * The verdict on every Connection's evidence, by Connection id, against the
 * checkouts of `members` as the map read them for this request.
 */
export async function judgeConnections(
  connections: readonly Connection[],
  members: readonly MapMember[],
  deps: ConnectionDriftDeps = {},
): Promise<ConnectionVerdicts> {
  const { signal } = deps;
  signal?.throwIfAborted();
  const groups = new Map<string, Group>();
  connections.forEach((connection, at) => {
    connection.evidence.forEach((entry, index) => {
      let group = groups.get(entry.projectId);
      if (!group) {
        group = { projectId: entry.projectId, entries: [], slots: [] };
        groups.set(entry.projectId, group);
      }
      group.entries.push(entry);
      group.slots.push({ connection: at, citation: index });
    });
  });

  const open = deps.openPlacement ?? ((target: WikiTarget, signal?: AbortSignal) =>
    openEvidencePlacement(target, { signal, git: deps.git }));
  const evidence = connections.map((connection) => new Array<CitationVerdict>(connection.evidence.length));
  await mapBounded([...groups.values()], signal ? 1 : groups.size, async (group) => {
    const judged = await judgeGroup(group, members, open, signal, deps.files);
    judged.forEach((verdict, index) => {
      const slot = group.slots[index]!;
      evidence[slot.connection]![slot.citation] = { ...verdict, projectId: group.entries[index]!.projectId };
    });
  }, { signal });
  signal?.throwIfAborted();
  return Object.fromEntries(
    connections.map((connection, at) => [
      connection.connectionId,
      { state: connectionEvidenceState(evidence[at]!), evidence: evidence[at]! },
    ]),
  ) as ConnectionVerdicts;
}
