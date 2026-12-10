import { effectiveWikiDir } from "@/lib/projects/registry";
import { resolveWorkspaceMembers, type ResolvedMember, type Workspace } from "@/lib/projects/workspaces";
import { readAskScope } from "@/lib/wiki/ask/workspace-scope";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import type { ImpactMemberOption } from "@/lib/wiki/workspace-impact/request-form";
import { workspaceImpactMemberId } from "@/lib/wiki/workspace-impact/scope";
import { checkoutToken } from "@/lib/wiki/workspace/checkout-token";
import { memberName } from "@/lib/wiki/workspace/members";

const READ_MS = 15_000;

/** A member's own Features, read from its registered checkout's map; none when it has no readable map. */
async function featuresOf(member: ResolvedMember | undefined): Promise<ImpactMemberOption["features"]> {
  if (!member?.project) return [];
  const { load } = await readFeatureMap(effectiveWikiDir(member.project));
  return load.status === "ok" ? load.map.features.map(({ featureId, name }) => ({ featureId, name })) : [];
}

/**
 * The members the impact view offers (COD-309), in the Workspace's order:
 * each one's impact id, its Features, and the exact checkout a link to its
 * targets names. The Features are the member's own, read from its registered
 * checkout whatever its Project id opens: analysis names the member by its
 * impact id, so a shared id opening another checkout costs it its links, not
 * its Features. Whether a link is drawn comes from the one strict read
 * Workspace Ask makes of the membership and every checkout. When that read
 * fails, every member is offered without links.
 */
export async function readImpactMembers(workspace: Pick<Workspace, "id" | "members">): Promise<ImpactMemberOption[]> {
  const order = new Map(workspace.members.map((identity, index) => [identity, index]));
  const resolved = await resolveWorkspaceMembers(workspace, { readOnly: true });
  const byIdentity = new Map(resolved.map((member) => [member.identity, member]));
  let read: Awaited<ReturnType<typeof readAskScope>>["members"];
  try {
    read = (await readAskScope({ kind: "workspace", workspaceId: workspace.id }, AbortSignal.timeout(READ_MS))).members;
  } catch {
    return Promise.all(
      resolved.map(async (member) => ({
        id: workspaceImpactMemberId(workspace.id, member.identity),
        name: memberName(member),
        features: await featuresOf(member),
        link: null,
        note: "Its checkout could not be checked, so its targets are named without links.",
      })),
    );
  }
  const members = await Promise.all(
    read.map(async ({ identity, info, wiki }): Promise<ImpactMemberOption & { order: number }> => {
      const base = {
        id: workspaceImpactMemberId(workspace.id, identity),
        name: info.name,
        order: order.get(identity) ?? Infinity,
        features: await featuresOf(byIdentity.get(identity)),
      };
      if (!wiki) {
        return {
          ...base,
          link: null,
          note: "Its Project id does not open this checkout here, so its targets are named without links.",
        };
      }
      return {
        ...base,
        link: {
          memberId: info.memberId,
          projectId: wiki.projectId,
          checkout: checkoutToken(wiki.projectId, wiki.source, wiki.wiki),
        },
        note: null,
      };
    }),
  );
  members.sort((a, b) => a.order - b.order);
  return members.map(({ id, name, features, link, note }) => ({ id, name, features, link, note }));
}
