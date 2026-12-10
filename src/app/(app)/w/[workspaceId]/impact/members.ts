import { resolveWorkspaceMembers, type Workspace } from "@/lib/projects/workspaces";
import { readAskScope } from "@/lib/wiki/ask/workspace-scope";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import type { ImpactMemberOption } from "@/lib/wiki/workspace-impact/request-form";
import { workspaceImpactMemberId } from "@/lib/wiki/workspace-impact/scope";
import { checkoutToken } from "@/lib/wiki/workspace/checkout-token";
import { memberName } from "@/lib/wiki/workspace/members";

const READ_MS = 15_000;

/**
 * The members the impact view offers (COD-309), in the Workspace's order:
 * each one's impact id, its Features, and the exact checkout a link to its
 * targets names, all from the one strict read Workspace Ask makes of the
 * membership and every checkout. A member whose Project id does not open its
 * own checkout here is still analysed, by its impact id; its targets are named
 * without links. When that read fails, every member is offered without links.
 */
export async function readImpactMembers(workspace: Pick<Workspace, "id" | "members">): Promise<ImpactMemberOption[]> {
  const order = new Map(workspace.members.map((identity, index) => [identity, index]));
  let read: Awaited<ReturnType<typeof readAskScope>>["members"];
  try {
    read = (await readAskScope({ kind: "workspace", workspaceId: workspace.id }, AbortSignal.timeout(READ_MS))).members;
  } catch {
    return (await resolveWorkspaceMembers(workspace, { readOnly: true })).map((member) => ({
      id: workspaceImpactMemberId(workspace.id, member.identity),
      name: memberName(member),
      features: [],
      link: null,
      note: "Its checkout could not be checked, so its targets are named without links.",
    }));
  }
  const members = await Promise.all(
    read.map(async ({ identity, info, wiki }): Promise<ImpactMemberOption & { order: number }> => {
      const base = { id: workspaceImpactMemberId(workspace.id, identity), name: info.name, order: order.get(identity) ?? Infinity };
      if (!wiki) {
        return {
          ...base,
          features: [],
          link: null,
          note: "Its Project id does not open this checkout here, so its targets are named without links.",
        };
      }
      const { load } = await readFeatureMap(wiki.target.wikiDir);
      return {
        ...base,
        features: load.status === "ok" ? load.map.features.map(({ featureId, name }) => ({ featureId, name })) : [],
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
