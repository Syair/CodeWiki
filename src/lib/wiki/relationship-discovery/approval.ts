import { readSourceSnapshot, type SourceSnapshotRead } from "@/lib/drift/map-evidence";
import { OperationError } from "@/lib/outcome";
import type { WorkspaceDefinition } from "@/lib/projects/workspace-location";
import { resolveWorkspaceMembers } from "@/lib/projects/workspaces";
import { referenceUnitKey } from "@/lib/wiki/page/schema";
import { uncleanSource } from "@/lib/wiki/placement/source-cleanliness";
import { checkConnection, type ConnectionInput } from "@/lib/wiki/workspace/connection-check";
import { memberName } from "@/lib/wiki/workspace/members";
import {
  readWorkspaceMemberState, workspaceDefinitionFingerprint, type WorkspaceBasis, type WorkspaceMemberBasis,
} from "@/lib/wiki/workspace/workspace-basis";
import { MAX_CONNECTIONS, type ConnectionId, type WorkspaceMapRevision } from "@/lib/wiki/workspace/workspace-map-file";
import { appLock, placeConnection, writeWorkspaceMapAt } from "@/lib/wiki/workspace/workspace-map-store";
import { publicText, type DiscoveryProposal, type EvidenceDependency } from "./proposal";
import { withDiscoveryDecision } from "./run";
import { createSourceSealer } from "./sealed-source";

type Approval = {
  runId: string;
  seenWorkspaceRevision: WorkspaceMapRevision;
  candidateIds: readonly string[];
};

type MemberBasis = Extract<WorkspaceMemberBasis, { status: "ok" }>;
type ApprovalInput = Omit<ConnectionInput, "evidence"> & { evidence: Pick<EvidenceDependency, "projectId" | "reference">[] };

const invalidSelection = () => new OperationError("bad-request", "Every selected candidate must be committable in this proposal.");
const changed = (what: string) => new OperationError("conflict", `${what} changed since review. Discard this proposal and run discovery again.`);

function planApproval(proposal: DiscoveryProposal, { seenWorkspaceRevision, candidateIds }: Approval) {
  if (seenWorkspaceRevision !== proposal.basis.workspaceMapRevision) throw changed("The reviewed Workspace map revision");
  const ids = new Set(candidateIds);
  if (ids.size === 0 || ids.size !== candidateIds.length) {
    throw new OperationError("bad-request", "Select one or more distinct candidate ids.");
  }
  const members = new Map<string, MemberBasis>();
  const fingerprints = new Map<string, Map<string, string>>();
  const inputs: ApprovalInput[] = [];
  // The persisted order follows the proposal even when the caller selects the
  // same rows in a different order.
  for (const row of proposal.rows) {
    if (!ids.delete(row.candidateId)) continue;
    const dependencies = proposal.dependencies.get(row.candidateId);
    if (!row.committable || !dependencies?.committableEvidenceIds.length) throw invalidSelection();
    for (const member of dependencies.members) members.set(member.projectId, member);
    const eligible = new Set(dependencies.committableEvidenceIds);
    const citations = new Map<string, ApprovalInput["evidence"][number]>();
    // Validate every cited file, even where only some pairs qualify as
    // persisted Connection evidence. Two pairs can cite the same Reference.
    const cited = row.evidence.filter(({ id }) => row.evidenceIds.includes(id));
    if (cited.length !== row.evidenceIds.length) throw invalidSelection();
    for (const { id } of cited) {
      const pair = dependencies.pairs.get(id);
      if (!pair) throw invalidSelection();
      for (const { projectId, reference, excerptReference, fingerprint } of [pair.caller, pair.route]) {
        if (!members.has(projectId) || !fingerprint) throw invalidSelection();
        if (excerptReference && excerptReference.path !== reference.path) throw invalidSelection();
        const paths = fingerprints.get(projectId) ?? new Map<string, string>();
        const seen = paths.get(reference.path);
        if (seen !== undefined && seen !== fingerprint) throw changed("The cited source");
        paths.set(reference.path, fingerprint);
        fingerprints.set(projectId, paths);
        if (eligible.has(id)) {
          // The reviewed declaration can sit outside the handler symbol, as
          // with a FastAPI decorator. Drift needs both References in that case.
          const anchors = excerptReference ? [reference, excerptReference] : [reference];
          for (const anchor of anchors) {
            citations.set(JSON.stringify([projectId, referenceUnitKey(anchor)]), { projectId, reference: anchor });
          }
        }
      }
    }
    if (citations.size === 0) throw invalidSelection();
    const end = ({ projectId, featureId }: typeof row.from) => ({ kind: "feature", projectId, featureId });
    inputs.push({
      from: end(row.from), to: end(row.to), verb: row.verb,
      note: row.justification ?? "",
      evidence: [...citations.values()],
    });
  }
  if (ids.size) throw invalidSelection();
  return { members, fingerprints, inputs };
}

function requireDefinition(definition: WorkspaceDefinition, basis: WorkspaceBasis): void {
  if (workspaceDefinitionFingerprint(definition) !== basis.definitionFingerprint) throw changed("The Workspace definition");
}

async function readMembers(
  definition: WorkspaceDefinition,
  basis: WorkspaceBasis,
  selected: ReadonlyMap<string, MemberBasis>,
) {
  const previous = new Map(basis.members.map((member) => [member.identity, member]));
  const resolved = await resolveWorkspaceMembers(definition, { readOnly: true });
  return Promise.all(resolved.map(async (member) => {
    const { basis: current, map } = await readWorkspaceMemberState(member);
    const recorded = previous.get(member.identity);
    const name = publicText(memberName(member), 100);
    if (!recorded || current.cwd !== recorded.cwd || current.wikiDir !== recorded.wikiDir) {
      throw changed(`The registry pairing for ${name}`);
    }
    const dependency = recorded.projectId && selected.get(recorded.projectId);
    if (current.projectId !== recorded.projectId) {
      // Let the uniqueness check name an ambiguity involving a selected
      // Project id, even when the other member has no readable Feature map.
      if (dependency || !current.projectId || !selected.has(current.projectId)) throw changed(`The Project id for ${name}`);
    }
    if (dependency && (current.status !== "ok" || map === null || current.featureMapRevision !== dependency.featureMapRevision)) {
      throw changed(`The Feature map for ${name}`);
    }
    return {
      identity: member.identity, name, projectId: current.projectId, map,
      cwd: current.cwd, wikiDir: current.wikiDir, note: null,
    };
  }));
}

async function verifySources(
  plan: ReturnType<typeof planApproval>,
  readings?: ReadonlyMap<string, Promise<SourceSnapshotRead>>,
): Promise<void> {
  const source = createSourceSealer(new AbortController().signal);
  for (const [projectId, paths] of plan.fingerprints) {
    const { cwd } = plan.members.get(projectId)!;
    const earlier = await readings?.get(cwd);
    if (earlier?.ok) {
      const current = await readSourceSnapshot(cwd);
      if (!current.ok || current.reading.head !== earlier.reading.head) throw changed(`The capture commit for Project id ${projectId}`);
      for (const path of paths.keys()) {
        const wasClean = uncleanSource([path], earlier.reading.cleanliness) === null;
        const isClean = uncleanSource([path], current.reading.cleanliness) === null;
        if (wasClean !== isClean) throw changed(`The capture cleanliness for Project id ${projectId}`);
      }
    }
    for (const [path, fingerprint] of paths) {
      if (!await source.verify(cwd, path, fingerprint)) throw changed(`Cited source ${publicText(path, 220)}`);
    }
  }
}

export async function approveDiscoveryRun(workspaceId: string, approval: Approval) {
  return withDiscoveryDecision(workspaceId, approval.runId, async (proposal) => {
    const plan = planApproval(proposal, approval);
    const { basis } = proposal;
    const readings = new Map<string, Promise<SourceSnapshotRead>>();
    const connectionIds: ConnectionId[] = [];
    try {
      const written = await writeWorkspaceMapAt(appLock(workspaceId, { readOnly: true }), basis.workspaceMapRevision, async (file, definition) => {
        requireDefinition(definition, basis);
        if (file.connections.length + plan.inputs.length > MAX_CONNECTIONS) {
          throw new OperationError("bad-request", `A Workspace holds at most ${MAX_CONNECTIONS} Connections.`);
        }
        const members = await readMembers(definition, basis, plan.members);
        await verifySources(plan);
        const now = new Date();
        let next = file;
        for (const input of plan.inputs) {
          const checked = await checkConnection(input, {
            members, externals: next.externals, reach: "all", requireUniqueProjectIds: true,
            expectedFingerprints: plan.fingerprints, sourceReadings: readings, now,
          });
          // The shared capture can normalize an alias. Discovery reviewed
          // exact paths, including when the alias target is also in this batch.
          if (checked.evidence.some(({ reference }, index) => reference.path !== input.evidence[index]?.reference.path)) {
            throw changed("A cited source path");
          }
          const placed = placeConnection(next, -1, checked);
          next = placed.file;
          connectionIds.push(placed.connectionId);
        }
        return next;
      }, {
        async beforeReplace(rereadDefinition) {
          const definition = await rereadDefinition();
          requireDefinition(definition, basis);
          const members = await readMembers(definition, basis, plan.members);
          for (const id of plan.members.keys()) {
            if (members.filter((member) => member.projectId === id).length !== 1) {
              throw changed(`The Workspace member for Project id ${id}`);
            }
          }
          await verifySources(plan, readings);
          // Keep the definition and save-location lease check close to the
          // rename. Other files are read independently and may still change in
          // between. Detected changes fail closed. Later Drift reads judge the
          // persisted captures and report missing or retired ends as gaps.
          requireDefinition(await rereadDefinition(), basis);
        },
      });
      return { approved: true as const, revision: written.revision, connectionIds };
    } catch (error) {
      if (error instanceof OperationError) throw new OperationError(error.outcome, publicText(error.message, 360));
      throw error;
    }
  });
}
