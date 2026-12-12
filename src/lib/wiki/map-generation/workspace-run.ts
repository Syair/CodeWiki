/**
 * Feature map generation for the members of a **Workspace**, in one run
 * (COD-271). Each member keeps its own Feature map: this run starts that
 * member's own generation run ({@link startMapRun}), with budgeted evidence
 * from the Workspace, and waits for it to rest before the next member
 * starts. Nothing here writes a map. Each member's proposal waits in its own
 * project, where a person reviews and approves it against that map's
 * revision, as for a run started from the member's own page.
 *
 * Members run one after another, never in parallel, so the run spends one
 * member's Agent budget at a time. A member that cannot be generated for is a
 * named gap and never stops the others: one no longer registered, one whose
 * source root or wiki is gone, one with no Project id (the person is offered
 * `codewiki project-id --init`, and nothing here mints one), one whose own
 * run is busy or whose proposal still waits for review, and one whose map
 * cannot be read.
 *
 * App only, like everything that reads a Workspace. The Agent is resolved per
 * member by the caller, since resolution belongs to a layer above this one.
 */

import type { Agent } from "@/lib/agents/agent";
import { settledMembers } from "./workspace-run-status";
import { workspaceCheckoutNotice } from "./workspace-checkout-notice";
import { emptyBucket, type TokenBucket } from "@/lib/agents/token-usage";
import type { GitPort } from "@/lib/git";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { createRunStore, type RunContext } from "@/lib/runs/run-store";
import { isRunInFlight, type RunSnapshot } from "@/lib/runs/run-model";
import { awaitWithAbort } from "@/lib/util/async";
import { readWikiProjectId, type ProjectId } from "@/lib/wiki/placement/policy";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import { listSlugs } from "@/lib/wiki/store/read";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { readCheckoutToken } from "@/lib/wiki/workspace/checkout-token";
import { handOversStoredElsewhere } from "@/lib/wiki/workspace/hand-overs";
import { accessMember, memberName } from "@/lib/wiki/workspace/members";
import type { RelationshipBudget } from "@/lib/wiki/workspace/relationship-candidates";
import { collectWorkspaceRelationshipEvidence, type ServiceBinding } from "@/lib/wiki/workspace/relationship-evidence";
import {
  cancelMapRun,
  checkMapRunStart,
  getMapRun,
  startMapRun,
  type MapRunInput,
  type MapRunStep,
} from "./map-run";
import type { MapRunTrigger } from "./prompt";
import { buildWorkspaceBrief, indexWorkspaceEvidence } from "./workspace-brief";

/** Why a member got no run. */
export type WorkspaceMemberSkip = {
  kind:
    | "not-registered"
    | "source-missing"
    | "wiki-missing"
    | "no-project-id"
    | "busy"
    | "proposal-waiting"
    | "refused"
    | "agent-unavailable";
  /** Authored for the reader. */
  message: string;
};

/**
 * One member's part of the run:
 *
 * - `queued`: not reached yet;
 * - `running`: its own run is collecting, proposing or checking;
 * - `review`: its proposal waits in its own project for a person;
 * - `failed`: its own run failed, at `failedStep`;
 * - `cancelled`: the Workspace run was cancelled before or during it;
 * - `skipped`: it got no run, for `skip`.
 */
export type WorkspaceMemberRun = {
  identity: string;
  name: string;
  path: string;
  /** Null when the member has none, or its wiki could not be read. */
  projectId: ProjectId | null;
  checkout?: string | null;
  status: "queued" | "unstarted" | "running" | "review" | "failed" | "cancelled" | "skipped";
  trigger: MapRunTrigger | null;
  step: MapRunStep | null;
  failedStep: MapRunStep | null;
  /** The member's own run, whose proposal its project shows. */
  runId: string | null;
  /** Features the proposal adds; null before a proposal exists. */
  addedFeatures: number | null;
  skip: WorkspaceMemberSkip | null;
  error: string | null;
  /** The member's own Agent calls and tokens. */
  usage: TokenBucket;
};

type WorkspaceMapRunDetail = {
  workspaceId: string;
  workspaceName: string;
  /** Kept with the run even if the Planning Agent changes. */
  checkoutNotice?: string;
  members: WorkspaceMemberRun[];
  /** Agent calls and tokens of every member together. */
  usage: TokenBucket;
};

export type WorkspaceMapRunSnapshot = RunSnapshot<WorkspaceMapRunDetail>;

export type WorkspaceMapRunInput = {
  /** The run store's key: {@link workspaceRunKey} of the workspace. */
  cwd: string;
  /** The Agent the run names; each member's calls go through `agentFor`. */
  agent: Agent;
  workspaceId: string;
  workspaceName: string;
  /** The members picked, in the workspace's order. */
  members: ResolvedMember[];
  /** The complete resolved Workspace, including members the run will not generate for. */
  contextMembers: readonly ResolvedMember[];
  workspaceLocation: string | null;
  contextBudget?: Partial<RelationshipBudget>;
  serviceBindings?: readonly ServiceBinding[];
  authority: CallerAuthority;
  /** The Agent for one member, billed to that member's project. Throws when none can run. */
  agentFor: (target: WikiTarget) => Promise<Agent>;
  /** The git of one member's checkout; the system's when omitted. */
  gitFor?: (target: WikiTarget) => GitPort;
  /** How long to wait between two reads of a member's run. */
  pollMs?: number;
  /** Injected so a test does not sit out a member run's transient-failure pause. */
  sleep?: (ms: number) => Promise<void>;
};

/** The run store keys runs by project path; a Workspace run has its own key space. */
export function workspaceRunKey(workspaceId: string): string {
  return `workspace:${workspaceId}`;
}

const MEMBER_POLL_MS = 500;

function queued(member: ResolvedMember): WorkspaceMemberRun {
  return {
    identity: member.identity,
    name: memberName(member),
    path: member.project?.path ?? member.identity,
    projectId: null,
    status: "queued",
    trigger: null,
    step: null,
    failedStep: null,
    runId: null,
    addedFeatures: null,
    skip: null,
    error: null,
    usage: emptyBucket(),
  };
}

function sumUsage(members: readonly WorkspaceMemberRun[]): TokenBucket {
  const total = emptyBucket();
  for (const { usage } of members) {
    total.calls += usage.calls;
    total.promptTokens += usage.promptTokens;
    total.outputTokens += usage.outputTokens;
    total.measuredCalls = (total.measuredCalls ?? 0) + (usage.measuredCalls ?? 0);
  }
  return total;
}

type Prepared =
  | { ok: true; target: WikiTarget; projectId: ProjectId; trigger: MapRunTrigger }
  | { ok: false; projectId: ProjectId | null; skip: WorkspaceMemberSkip };

/** Whether a member can be generated for now, and on which path. Reads only. */
async function prepareMember(member: ResolvedMember, authority: CallerAuthority, signal: AbortSignal): Promise<Prepared> {
  const access = await awaitWithAbort(accessMember(member), signal);
  signal.throwIfAborted();
  if (!access.ok) return { ok: false, projectId: null, skip: access.gap };
  const { target } = access;
  const id = await awaitWithAbort(readWikiProjectId(target.wikiDir), signal);
  signal.throwIfAborted();
  if (id.kind !== "valid") {
    return {
      ok: false,
      projectId: null,
      skip: {
        kind: "no-project-id",
        message:
          id.kind === "absent"
            ? "This wiki has no Project id, so its proposal could not be opened for review. Create one, then generate for this member."
            : id.kind === "invalid"
              ? "policy.json holds a Project id that is not one. Correct or remove it by hand, then generate for this member."
              : id.problem,
      },
    };
  }
  const projectId = id.id;
  const own = getMapRun(target.cwd);
  if (own && isRunInFlight(own.phase)) {
    return {
      ok: false,
      projectId,
      skip: { kind: "busy", message: "A Feature map generation run is already in progress for this project." },
    };
  }
  if (own && own.phase === "complete" && own.proposal) {
    return {
      ok: false,
      projectId,
      skip: {
        kind: "proposal-waiting",
        message: "A Feature map proposal already waits for review in this project. Approve or discard it first.",
      },
    };
  }
  const trigger: MapRunTrigger = (await awaitWithAbort(listSlugs(target.wikiDir), signal)).length > 0 ? "discovery" : "bootstrap";
  signal.throwIfAborted();
  const allowed = await awaitWithAbort(checkMapRunStart({ wikiDir: target.wikiDir, authority, trigger }), signal);
  if (!allowed.ok) return { ok: false, projectId, skip: { kind: "refused", message: allowed.message } };
  return { ok: true, target, projectId, trigger };
}

async function executeWorkspaceRun(
  input: WorkspaceMapRunInput,
  ctx: RunContext<WorkspaceMapRunDetail>,
): Promise<void> {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollMs = input.pollMs ?? MEMBER_POLL_MS;
  const set = (index: number, change: Partial<WorkspaceMemberRun>) =>
    ctx.update((snapshot) => {
      Object.assign(snapshot.members[index]!, change);
      snapshot.usage = sumUsage(snapshot.members);
    });
  const { signal } = ctx;
  signal.throwIfAborted();
  const elsewhereHandOvers = await awaitWithAbort(handOversStoredElsewhere(input.workspaceId, signal), signal);
  signal.throwIfAborted();
  const evidence = await awaitWithAbort(collectWorkspaceRelationshipEvidence({
    workspaceId: input.workspaceId,
    members: input.contextMembers,
    location: input.workspaceLocation,
    elsewhereHandOvers,
    serviceBindings: input.serviceBindings,
    signal,
  }), signal);
  signal.throwIfAborted();
  const evidenceIndex = await indexWorkspaceEvidence(evidence, signal);

  for (const [index, member] of input.members.entries()) {
    signal.throwIfAborted();
    const prepared = await prepareMember(member, input.authority, signal);
    signal.throwIfAborted();
    if (!prepared.ok) {
      set(index, { status: "skipped", projectId: prepared.projectId, skip: prepared.skip });
      continue;
    }
    const { target, projectId, trigger } = prepared;
    const checkout = await awaitWithAbort(readCheckoutToken(projectId, target), signal);
    let agent: Agent;
    try {
      agent = await awaitWithAbort(input.agentFor(target), signal);
    } catch (err) {
      signal.throwIfAborted();
      const message = err instanceof Error ? err.message : String(err);
      set(index, { status: "skipped", projectId, skip: { kind: "agent-unavailable", message } });
      continue;
    }
    signal.throwIfAborted();
    const memberInput: MapRunInput = {
      cwd: target.cwd,
      wikiDir: target.wikiDir,
      agent,
      authority: input.authority,
      trigger,
      workspace: buildWorkspaceBrief(input.workspaceName, evidenceIndex, member.identity, input.contextBudget),
      workspaceId: input.workspaceId,
      ...(input.gitFor ? { git: input.gitFor(target) } : {}),
      ...(input.sleep ? { sleep: input.sleep } : {}),
    };
    const started = startMapRun(memberInput);
    if (!started.ok) {
      // Another start won the slot between the check and here.
      set(index, {
        status: "skipped",
        projectId,
        skip: { kind: "busy", message: "A Feature map generation run is already in progress for this project." },
      });
      continue;
    }
    const runId = started.snapshot.id;
    set(index, { status: "running", projectId, checkout, trigger, runId, step: started.snapshot.step });

    // A cancel reaches the member's run the moment it lands, not at the next
    // poll: by then the run may have finished, and its proposal would rest.
    const cancelMember = () => cancelMapRun(target.cwd, runId);
    if (signal.aborted) cancelMember();
    else signal.addEventListener("abort", cancelMember, { once: true });

    // Wait for the member's run to rest before the next member starts.
    let own = started.snapshot;
    try {
      while (isRunInFlight(own.phase)) {
        await awaitWithAbort(sleep(pollMs), signal);
        const read = getMapRun(target.cwd);
        // Released or replaced: no longer this run's to report.
        if (!read || read.id !== runId) break;
        own = read;
        set(index, { step: own.step, usage: own.usage });
      }
    } catch (error) {
      if (!signal.aborted) throw error;
      // A member may already be in review when the cancel interrupts its poll.
      const read = getMapRun(target.cwd);
      if (read?.id === runId) own = read;
    } finally {
      signal.removeEventListener("abort", cancelMember);
    }
    set(index, {
      step: own.step,
      usage: own.usage,
      ...(own.phase === "complete" && own.proposal
        ? { status: "review" as const, addedFeatures: own.proposal.addedFeatures.length }
        : own.phase === "cancelled" || signal.aborted
          ? { status: "cancelled" as const }
          : { status: "failed" as const, failedStep: own.failedStep ?? own.step, error: own.error ?? null }),
    });
  }
}

const store = createRunStore<WorkspaceMapRunDetail, WorkspaceMapRunInput>({
  kind: "workspace-feature-map-generation",
  initialDetail: (input) => {
    const members = input.members.map(queued);
    return {
      workspaceId: input.workspaceId,
      workspaceName: input.workspaceName,
      checkoutNotice: workspaceCheckoutNotice(input.agent.id),
      members,
      usage: emptyBucket(),
    };
  },
  execute: executeWorkspaceRun,
  onTerminal: (snapshot) => {
    snapshot.members = settledMembers(snapshot);
  },
});

export function startWorkspaceMapRun(
  input: WorkspaceMapRunInput,
  deps?: Parameters<typeof store.start>[1],
): { ok: boolean; snapshot: WorkspaceMapRunSnapshot } {
  return store.start(input, deps);
}

export function getWorkspaceMapRun(workspaceId: string): WorkspaceMapRunSnapshot | null {
  return store.get(workspaceRunKey(workspaceId));
}

/** Stop the run, and the member run in flight with it. No member's map changes. */
export function cancelWorkspaceMapRun(workspaceId: string, runId?: string): WorkspaceMapRunSnapshot | null {
  return store.cancel(workspaceRunKey(workspaceId), runId);
}

/** Test-only cleanup for the process-global store. */
export function clearWorkspaceMapRuns(workspaceId?: string): void {
  store.clear(workspaceId === undefined ? undefined : workspaceRunKey(workspaceId));
}
