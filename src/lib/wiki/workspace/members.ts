/**
 * What a **Workspace** member is right now: whether its wiki can
 * be read, and where its checkout sits against its own **Trunk**.
 *
 * Every member is its own **WikiTarget**, read on its own. Nothing here
 * compares two members or folds them into one figure, and nothing is stored:
 * the status is read per request, like every other freshness fact. A member
 * that cannot be read is a named gap in the list, never a thrown error, so
 * one moved directory cannot take the view down for the others.
 */

import { stat } from "node:fs/promises";
import { basename } from "node:path";
import type { GitPort } from "@/lib/git";
import { effectiveWikiDir, type Project } from "@/lib/projects/registry";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { openEvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { LABEL_SHA_LENGTH } from "@/lib/wiki/placement/placement-summary";
import { loadOrBuildRoutingMapReadOnly } from "@/lib/wiki/store/routing-map";
import type { WikiTarget } from "@/lib/wiki/store/target";

/** Only a registered checkout can be either end of a derived cross-member arrow. */
export function hasRegisteredPair(members: readonly ResolvedMember[]): boolean {
  return members.filter(member => member.project !== null).length >= 2;
}

/** Why a member's wiki cannot be read. */
export type MemberGap = {
  kind: "not-registered" | "source-missing" | "wiki-missing";
  /** Authored for the reader: names the path that is missing. */
  message: string;
};

/** A member the workspace can read, or the gap it is instead. */
export type MemberAccess =
  | { ok: true; project: Project; target: WikiTarget }
  | { ok: false; project: Project | null; gap: MemberGap };

export type WorkspaceMemberStatus = {
  identity: string;
  name: string;
  /** The source root; the stored identity once the project is no longer registered. */
  path: string;
  gap: MemberGap | null;
  /** Pages in the member's wiki; null when it cannot be read. */
  pages: number | null;
  /** The member's **Trunk basis** label (`origin/main@<sha>`); null with {@link basisFailure}. */
  trunkBasis: string | null;
  /** Why the member has no Trunk basis; null when it has one, or under a gap that reads no git. */
  basisFailure: string | null;
  /** HEAD, shortened like the basis label; null when unborn or unreadable. */
  head: string | null;
  /**
   * True when HEAD is on neither trunk first-parent line: the wiki this
   * member shows is its branch's, not the trunk's. Null when git could not
   * say, or the member has no trunk to be off.
   */
  offTrunk: boolean | null;
};

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** The name a member is listed by: its project's, or its directory's once unregistered. */
export function memberName(member: ResolvedMember): string {
  return member.project?.name ?? (basename(member.identity) || member.identity);
}

/** A member's source may still be readable before its wiki has been generated. */
export async function accessMemberSource(member: ResolvedMember): Promise<MemberAccess> {
  const { project } = member;
  if (!project) {
    return {
      ok: false,
      project: null,
      gap: {
        kind: "not-registered",
        message: `No longer a registered project: ${member.identity}`,
      },
    };
  }
  if (!(await isDirectory(project.path))) {
    return {
      ok: false,
      project,
      gap: { kind: "source-missing", message: `Source root not found: ${project.path}` },
    };
  }
  return { ok: true, project, target: { cwd: project.path, wikiDir: effectiveWikiDir(project) } };
}

/**
 * Whether a member's wiki can be read, checked in the order a reader would
 * fix it: register the project, restore its source root, generate its wiki.
 */
export async function accessMember(member: ResolvedMember, signal?: AbortSignal): Promise<MemberAccess> {
  signal?.throwIfAborted();
  const access = await accessMemberSource(member);
  signal?.throwIfAborted();
  if (!access.ok) return access;
  const { project, target: { wikiDir } } = access;
  if (!(await isDirectory(wikiDir))) {
    return {
      ok: false,
      project,
      gap: { kind: "wiki-missing", message: `No wiki generated yet at ${wikiDir}` },
    };
  }
  return access;
}

type CheckoutReading = Pick<
  WorkspaceMemberStatus,
  "trunkBasis" | "basisFailure" | "head" | "offTrunk"
>;

const NO_CHECKOUT: CheckoutReading = {
  trunkBasis: null,
  basisFailure: null,
  head: null,
  offTrunk: null,
};

/**
 * Where the member's checkout sits against its own trunk, from one
 * **Evidence placement** so the basis label and HEAD name one moment. Reads
 * only; nothing is fetched.
 */
async function readCheckout(target: WikiTarget, git?: GitPort): Promise<CheckoutReading> {
  try {
    const placement = await openEvidencePlacement(target, git ? { git } : {});
    const { facts } = placement;
    const head = facts.head?.slice(0, LABEL_SHA_LENGTH) ?? null;
    if (!facts.basis) {
      const basisFailure =
        facts.identityError ??
        (facts.configError && !facts.trunkNotFound ? facts.configError : null) ??
        (facts.commonDir === null ? "Not a git repository" : "No trunk found");
      return { trunkBasis: null, basisFailure, head, offTrunk: null };
    }
    let offTrunk: boolean | null = null;
    if (facts.head) {
      const on = await placement.membership(facts.head);
      if (on.ok) offTrunk = !(on.value.tracking || on.value.local);
    }
    return { trunkBasis: facts.basis.label, basisFailure: facts.identityError, head, offTrunk };
  } catch (error) {
    // Placement is written never to throw; this keeps a fault in one member's
    // clone from failing the view for the others if it ever does.
    console.warn(`codewiki: could not read the checkout at ${target.cwd}:`, error);
    return { ...NO_CHECKOUT, basisFailure: "git could not be read" };
  }
}

async function pageCount(wikiDir: string): Promise<number | null> {
  try {
    return (await loadOrBuildRoutingMapReadOnly(wikiDir)).pages.length;
  } catch {
    return null;
  }
}

/** One member's status. Never throws. */
export async function readMemberStatus(
  member: ResolvedMember,
  opts: { git?: GitPort } = {},
): Promise<WorkspaceMemberStatus> {
  const access = await accessMember(member);
  const base = {
    identity: member.identity,
    name: memberName(member),
    path: access.project?.path ?? member.identity,
  };
  if (access.ok) {
    const [checkout, pages] = await Promise.all([
      readCheckout(access.target, opts.git),
      pageCount(access.target.wikiDir),
    ]);
    return { ...base, gap: null, pages, ...checkout };
  }
  // A source root that is still there has a checkout worth showing even with
  // no wiki yet; one that is gone has nothing to read.
  const checkout =
    access.gap.kind === "wiki-missing" && access.project
      ? await readCheckout(
          { cwd: access.project.path, wikiDir: effectiveWikiDir(access.project) },
          opts.git,
        )
      : NO_CHECKOUT;
  return { ...base, gap: access.gap, pages: null, ...checkout };
}

/** Every member's status, in the workspace's order. */
export function readMemberStatuses(
  members: readonly ResolvedMember[],
  opts: { git?: GitPort } = {},
): Promise<WorkspaceMemberStatus[]> {
  return Promise.all(members.map((member) => readMemberStatus(member, opts)));
}
