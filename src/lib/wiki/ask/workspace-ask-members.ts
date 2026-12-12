/**
 * Workspace Ask's members as its surfaces offer them before a turn (COD-305):
 * which ones a member subset can name, and why each other one cannot be
 * searched. Read on every request from the registry and each checkout's wiki
 * policy, and stored nowhere. A turn reads membership again for itself
 * (`readAskMembers`), so this only shapes the controls.
 */

import { resolveWorkspaceMembers, type Workspace } from "@/lib/projects/workspaces";
import { memberName } from "@/lib/wiki/workspace/members";
import { projectIdOpenings, readProjectCheckouts } from "@/lib/wiki/workspace/project-checkouts";
import type { WorkspaceAskCitation } from "@/lib/wiki/workspace/workspace-url";
import { parseReaderUrl } from "@/lib/wiki/placement/reader-url";
import type { WorkspaceAskGap, WorkspaceAskMemberOption } from "./workspace-contract";
import { askMemberId, readAskScope } from "./workspace-scope";
import { ASK_CHECKOUT_PARAM, checkoutToken } from "@/lib/wiki/workspace/checkout-token";
import { withSearchParams } from "@/lib/wiki/page/page-url";

/** How long the shell and a followed citation may spend reading the members' checkouts. */
const SCOPE_READ_MS = 15_000;

/** Why a member is not searched, in the reader's words, from the first gap a turn's read found. */
function gapNote(gaps: readonly WorkspaceAskGap[]): string {
  switch (gaps[0]) {
    case "not-registered":
      return "Not registered on this machine, so its wiki cannot be searched.";
    case "project-id-unavailable":
      return "Its wiki has no usable Project id, so its Pages cannot be cited.";
    case "opens-elsewhere":
      return "Links to its Project id open another checkout, so it is not searched.";
    case "ambiguous-checkout":
      return "Several checkouts here hold its Project id, so a citation could open the wrong one. It is not searched.";
    case "canonical-checkout-unverified":
      return "Where its Project id opens could not be checked here, so it is not searched.";
    case "wiki-missing":
      return "It has no wiki yet, so there is nothing of it to search.";
    default:
      return "Its checkout or wiki cannot be read safely here, so it is not searched.";
  }
}

/**
 * The members the shell offers and the `authority` it freezes with them
 * (COD-305), both from one read of the membership and every checkout, the
 * read a turn makes: a rebinding during it cannot pair one checkout's label
 * with another's authority. Each member is offered by the Project id it is
 * searched under, or named with why it is not. When that read fails the
 * members are listed from the registry and the authority is null, so nothing
 * can be asked until the Workspace is read again.
 */
export async function readWorkspaceAskRoster(
  workspace: Pick<Workspace, "id" | "members">,
): Promise<{ members: WorkspaceAskMemberOption[]; authority: string | null }> {
  let read: Awaited<ReturnType<typeof readAskScope>>;
  try {
    read = await readAskScope({ kind: "workspace", workspaceId: workspace.id }, AbortSignal.timeout(SCOPE_READ_MS));
  } catch {
    return { members: await readWorkspaceAskMembers(workspace), authority: null };
  }
  // In the Workspace's own order, as every other screen lists its members.
  const order = new Map(workspace.members.map((identity, index) => [identity, index]));
  const members = [...read.members]
    .sort((a, b) => (order.get(a.identity) ?? Infinity) - (order.get(b.identity) ?? Infinity))
    .map(({ info, wiki }): WorkspaceAskMemberOption => ({
      memberId: info.memberId,
      name: info.name,
      projectId: wiki ? wiki.projectId : null,
      note: wiki ? null : gapNote(info.gaps),
    }));
  return { members, authority: read.authority };
}

/**
 * Where a cited Page opens now (COD-305): its own canonical address, read
 * again at the moment it is followed, only while its Project id opens the
 * checkout of the member that supplied it, as strictly as a turn reads it.
 * The address carries that checkout's token (`ASK_CHECKOUT_PARAM`), so the
 * request that serves the Page refuses it if the id was rebound in between.
 * Otherwise why not, so a citation never opens another checkout that holds,
 * or was rebound to, its id.
 */
export async function resolveWorkspaceAskCitation(
  workspaceId: string,
  citation: WorkspaceAskCitation,
): Promise<{ kind: "open"; url: string } | { kind: "refused"; reason: string }> {
  const target = parseReaderUrl(citation.url);
  // A Page, or a Feature of the member's map (the impact view's targets, COD-309).
  if (target.kind !== "canonical" || target.projectId !== citation.projectId ||
      (target.target.kind !== "page" && target.target.kind !== "feature")) {
    return { kind: "refused", reason: "This is not the address of a Page or Feature under the cited project." };
  }
  const refused = await workspaceCheckoutRefusal(workspaceId, citation);
  if (refused) return refused;
  return { kind: "open", url: withSearchParams(citation.url, { [ASK_CHECKOUT_PARAM]: citation.checkout }) };
}

/** The same live membership and checkout guard for Ask, Impact and Search.
 * Each caller validates its own permitted target kinds before redirecting. */
export async function workspaceCheckoutRefusal(
  workspaceId: string,
  citation: Omit<WorkspaceAskCitation, "url">,
): Promise<{ kind: "refused"; reason: string } | null> {
  let members: Awaited<ReturnType<typeof readAskScope>>["members"];
  try {
    members = (await readAskScope({ kind: "workspace", workspaceId }, AbortSignal.timeout(SCOPE_READ_MS), { recheck: true })).members;
  } catch {
    return { kind: "refused", reason: "This Workspace's projects could not be checked, so the Page is not opened." };
  }
  const member = members.find(({ info }) => info.memberId === citation.memberId);
  if (!member) return { kind: "refused", reason: "The project that supplied this Page is no longer in this Workspace." };
  if (!member.wiki || member.wiki.projectId !== citation.projectId) {
    return {
      kind: "refused",
      reason: `${member.info.name}'s Project id no longer opens the checkout this answer read, so the Page is not opened: its address would open another checkout.`,
    };
  }
  // The member is named by its path: a checkout put in its place there, or a
  // wiki it was pointed at since, is another checkout than the answer read.
  if (checkoutToken(member.wiki.projectId, member.wiki.source, member.wiki.wiki) !== citation.checkout) {
    return {
      kind: "refused",
      reason: `${member.info.name} is now another checkout or wiki than the one this answer read, so the Page is not opened: it would show that checkout's Page.`,
    };
  }
  return null;
}

export async function readWorkspaceAskMembers(
  workspace: Pick<Workspace, "id" | "members">,
): Promise<WorkspaceAskMemberOption[]> {
  const [members, checkouts] = await Promise.all([
    resolveWorkspaceMembers(workspace, { readOnly: true }),
    readProjectCheckouts(),
  ]);
  const openings = await projectIdOpenings(checkouts);
  return members.map((member): WorkspaceAskMemberOption => {
    const base = { memberId: askMemberId(workspace.id, member.identity), name: memberName(member) };
    const checkout = member.project && checkouts.find(({ project }) => project.path === member.project!.path);
    if (!checkout) {
      return { ...base, projectId: null, note: "Not registered on this machine, so its wiki cannot be searched." };
    }
    if (checkout.reading.kind !== "valid") {
      return { ...base, projectId: null, note: "Its wiki has no usable Project id, so its Pages cannot be cited." };
    }
    const opening = openings.get(checkout.project.path);
    if (opening?.kind === "self") return { ...base, projectId: checkout.reading.id, note: null };
    return {
      ...base,
      projectId: null,
      note:
        opening?.kind === "ambiguous"
          ? "Several checkouts here hold its Project id, so a citation could open the wrong one. It is not searched."
          : "Links to its Project id open another checkout, so it is not searched.",
    };
  });
}
