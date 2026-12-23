/**
 * **Workspace linking**: one Agent run that links a Workspace's members by
 * what their code exposes and uses, for a person to review.
 *
 * Relationship discovery reads HTTP requests and routes off the source
 * without an Agent, and Workspace generation proposes each member's map with
 * the others as context; neither sees a queue, a shared database or a call
 * whose destination is configuration. Linking asks an Agent instead, in two
 * turns:
 *
 * 1. an *interface inventory* of each member, in that member's checkout:
 *    the routes it serves and calls, the topics it publishes and consumes,
 *    the tables it writes and reads and the packages it shares, each placed
 *    on the member's Features;
 * 2. a *join* that reads every inventory beside the Features and proposes
 *    the Externals and Connections that link them, citing inventory entries.
 *
 * What the join proposes is written to `workspace-map.json` marked
 * `unverified`, the mark every Agent-written entry carries until a person
 * approves it. Each Connection passes the app's own checks first (its ends in
 * the members' maps, its citations captured against their checkouts), so the
 * review lists only entries an approval can accept; one that fails is
 * skipped and named. Approving and rejecting are the Workspace map's existing
 * review: nothing here approves anything.
 */

import type { Agent } from "@/lib/agents/agent";
import { generateValidatedJson } from "@/lib/agents/agent-json";
import { meteredAgent } from "@/lib/agents/metered";
import { emptyBucket, recordCall, type TokenBucket } from "@/lib/agents/token-usage";
import { OperationError } from "@/lib/outcome";
import { resolveWorkspaceMembers, withWorkspaceLocation } from "@/lib/projects/workspaces";
import type { RunAgentRef, RunSnapshot } from "@/lib/runs/run-model";
import { createRunStore, type RunContext } from "@/lib/runs/run-store";
import { checkConnection, type CheckedConnection } from "@/lib/wiki/workspace/connection-check";
import { readLocalMapMember } from "@/lib/wiki/workspace/map-members";
import type { MapMember } from "@/lib/wiki/workspace/workspace-map";
import type { External, WorkspaceMapFile } from "@/lib/wiki/workspace/workspace-map-file";
import {
  addExternal,
  appLock,
  cleanExternal,
  placeConnection,
  reachesExternal,
  readWorkspaceMapFile,
  writeWorkspaceMapAt,
} from "@/lib/wiki/workspace/workspace-map-store";
import {
  anchorOf,
  buildInventoryPrompt,
  buildJoinPrompt,
  checkJoin,
  InventorySchema,
  inventoryErrors,
  JoinSchema,
  type IndexedInterface,
  type Inventory,
  type Join,
  type LinkingExisting,
  type LinkingMember,
  type ProposedLink,
} from "./linking-prompt";
import { publicText } from "./proposal";

/** How far one member got. A member with no Project id, Feature map or readable checkout is skipped and named. */
export type LinkingMemberProgress = {
  name: string;
  status: "waiting" | "reading" | "done" | "skipped" | "failed";
  /** Inventory entries found; 0 until read. */
  interfaces: number;
  reason: string | null;
};

/** What the run wrote for review, and what it proposed but could not write. */
export type LinkingResult = {
  externals: number;
  connections: number;
  /** Proposed by the join, before the checks. */
  proposed: number;
  skipped: { label: string; reason: string }[];
};

type Detail = {
  workspaceId: string;
  step: "inventory" | "joining" | "writing" | "finished";
  members: LinkingMemberProgress[];
  usage: TokenBucket;
  result: LinkingResult | null;
};

export type LinkingSnapshot = Omit<RunSnapshot<Detail>, "projectPath">;

/** A member the run can inventory: its Features, and the checkout its Agent turn runs in. */
export type LinkingSource = LinkingMember & { cwd: string };

/** One member as the run first reads it: a source, or the reason it has none. */
export type LinkingReading = { name: string } & ({ source: LinkingSource } | { source: null; reason: string });

export type LinkingDeps = {
  readMembers(): Promise<LinkingReading[]>;
  readExisting(): Promise<LinkingExisting>;
  write(proposal: { externals: Join["externals"]; links: ProposedLink[] }): Promise<Omit<LinkingResult, "proposed">>;
};

const SKIP_DUPLICATE = "Another member has the same Project id, so its Features cannot be told apart.";

const linkLabel = (link: ProposedLink, names: ReadonlyMap<string, string>) => {
  const end = (e: ProposedLink["from"]) =>
    e.kind === "external" ? e.key : `${names.get(`${e.projectId}:${e.featureId}`) ?? e.featureId}`;
  return `${end(link.from)} ${link.verb} ${end(link.to)}`;
};

/**
 * The run itself, over `deps`, so it can be driven without a registry. Each
 * member is inventoried in turn; one whose turn fails is named and the rest
 * go on. The join runs once there is something on two sides to link.
 */
export async function executeLinking(
  input: { agent: Agent; deps: LinkingDeps },
  ctx: Pick<RunContext<Detail>, "signal" | "update">,
): Promise<void> {
  const { deps } = input;
  const agent = meteredAgent(input.agent, (call) => ctx.update((snapshot) => recordCall(snapshot.usage, call)));
  const stopped = () => ctx.signal.aborted;
  const readings = await deps.readMembers();
  const counts = new Map<string, number>();
  for (const reading of readings) {
    if (reading.source) counts.set(reading.source.projectId, (counts.get(reading.source.projectId) ?? 0) + 1);
  }
  const progress: LinkingMemberProgress[] = readings.map((reading) => {
    if (!reading.source) return { name: reading.name, status: "skipped", interfaces: 0, reason: reading.reason };
    if (counts.get(reading.source.projectId)! > 1) return { name: reading.name, status: "skipped", interfaces: 0, reason: SKIP_DUPLICATE };
    return { name: reading.name, status: "waiting", interfaces: 0, reason: null };
  });
  const setMember = (index: number, change: Partial<LinkingMemberProgress>) =>
    ctx.update((snapshot) => void Object.assign(snapshot.members[index]!, change));
  ctx.update((snapshot) => void (snapshot.members = structuredClone(progress)));

  const sources: LinkingSource[] = [];
  const interfaces: IndexedInterface[] = [];
  for (const [index, reading] of readings.entries()) {
    if (stopped()) return;
    if (!reading.source || progress[index]!.status === "skipped") continue;
    const member = reading.source;
    setMember(index, { status: "reading" });
    const outcome = await generateValidatedJson<Inventory, Inventory>({
      agent,
      label: `Interface inventory of ${member.name}`,
      cwd: member.cwd,
      signal: ctx.signal,
      repositoryAccess: { mode: "full" },
      attribution: { stage: "other", unit: "workspace-linking" },
      maxAttempts: 2,
      buildPrompt: (validationErrors) => buildInventoryPrompt({ member, validationErrors }),
      requiredKey: "interfaces",
      schema: InventorySchema,
      transform: (inventory) => {
        const errors = inventoryErrors(inventory, member);
        return errors.length > 0 ? { errors } : { value: inventory };
      },
    });
    if (stopped()) return;
    if (!outcome.ok) {
      setMember(index, { status: "failed", reason: publicText(outcome.error, 300) });
      continue;
    }
    sources.push(member);
    outcome.value.interfaces.forEach((entry, at) => {
      interfaces.push({ ...entry, id: `m${index + 1}-${at + 1}`, projectId: member.projectId });
    });
    setMember(index, { status: "done", interfaces: outcome.value.interfaces.length });
  }

  const sides = new Set(interfaces.map((entry) => entry.projectId));
  if (sources.length < 2 || sides.size < 2) {
    ctx.update((snapshot) => {
      snapshot.step = "finished";
      snapshot.result = { externals: 0, connections: 0, proposed: 0, skipped: [] };
    });
    return;
  }

  ctx.update((snapshot) => void (snapshot.step = "joining"));
  const existing = await deps.readExisting();
  const joinContext = { members: sources, interfaces, existing };
  const joined = await generateValidatedJson<Join, { externals: Join["externals"]; links: ProposedLink[] }>({
    agent,
    label: "Workspace linking",
    // The join reads no code: everything it may cite is in the prompt.
    cwd: sources[0]!.cwd,
    signal: ctx.signal,
    repositoryAccess: { mode: "none" },
    attribution: { stage: "other", unit: "workspace-linking" },
    maxAttempts: 2,
    buildPrompt: (validationErrors) => buildJoinPrompt({ ...joinContext, validationErrors }),
    requiredKey: "connections",
    schema: JoinSchema,
    transform: (join) => checkJoin(join, joinContext),
  });
  if (stopped()) return;
  if (!joined.ok) throw new Error(publicText(joined.error, 360));

  ctx.update((snapshot) => void (snapshot.step = "writing"));
  const written = joined.value.links.length > 0 ? await deps.write(joined.value) : { externals: 0, connections: 0, skipped: [] };
  ctx.update((snapshot) => {
    snapshot.step = "finished";
    snapshot.result = { ...written, proposed: joined.value.links.length };
  });
}

/**
 * The Connection a proposed link becomes once the app's checks pass, trying
 * each citation at its most precise Reference first. Null, with the reason,
 * when the checks refuse it at every precision: an end its member's map does
 * not hold, or a citation of code that is not there.
 */
export async function checkLink(
  link: ProposedLink,
  context: { members: readonly MapMember[]; externals: readonly External[] },
  check: typeof checkConnection = checkConnection,
): Promise<{ ok: true; checked: CheckedConnection } | { ok: false; reason: string }> {
  let reason = "";
  for (const precision of [0, 1, 2] as const) {
    const evidence = link.citations.map((entry) => ({
      projectId: entry.projectId,
      reference: anchorOf(entry, precision) ?? anchorOf(entry, Math.min(precision + 1, 2) as 1 | 2) ?? anchorOf(entry, 2)!,
    }));
    try {
      const checked = await check(
        { from: link.from, to: link.to, verb: link.verb, note: link.note, evidence },
        { ...context, reach: "all", requireUniqueProjectIds: true },
      );
      return { ok: true, checked };
    } catch (error) {
      if (!(error instanceof OperationError)) throw error;
      reason = error.message;
    }
  }
  return { ok: false, reason: publicText(reason, 300) };
}

/**
 * `file` with the proposal added, each entry marked `unverified`: the
 * Externals first, since a Connection is checked against the file's
 * Externals, then each Connection that passes its checks. A proposed External
 * that no written Connection reaches is left out again, so the review never
 * holds a box with nothing joined to it. An External or Connection the file
 * already holds is kept as it is.
 */
export async function applyLinks(
  file: WorkspaceMapFile,
  proposal: { externals: Join["externals"]; links: ProposedLink[] },
  members: readonly MapMember[],
  check: typeof checkConnection = checkConnection,
): Promise<{ file: WorkspaceMapFile; result: Omit<LinkingResult, "proposed"> }> {
  const skipped: LinkingResult["skipped"] = [];
  const names = new Map<string, string>();
  for (const member of members) {
    for (const feature of member.map?.features ?? []) names.set(`${member.projectId}:${feature.featureId}`, `${feature.name} (${member.name})`);
  }
  let next = file;
  const added: string[] = [];
  for (const proposed of proposal.externals) {
    if (next.externals.some((external) => external.key === proposed.key)) continue;
    try {
      next = addExternal(next, { ...cleanExternal(proposed), unverified: true });
      added.push(proposed.key);
    } catch (error) {
      if (!(error instanceof OperationError)) throw error;
      skipped.push({ label: proposed.key, reason: error.message });
    }
  }
  let connections = 0;
  for (const link of proposal.links) {
    const label = linkLabel(link, names);
    const checked = await checkLink(link, { members, externals: next.externals }, check);
    if (!checked.ok) {
      skipped.push({ label, reason: checked.reason });
      continue;
    }
    try {
      next = placeConnection(next, -1, { ...checked.checked, unverified: true }).file;
      connections++;
    } catch (error) {
      if (!(error instanceof OperationError)) throw error;
      skipped.push({ label, reason: error.message });
    }
  }
  const unused = new Set(added.filter((key) => !next.connections.some((connection) => reachesExternal(connection, key))));
  next = { ...next, externals: next.externals.filter((external) => !unused.has(external.key)) };
  return { file: next, result: { externals: added.length - unused.size, connections, skipped } };
}

/** A member of the Workspace as linking reads it from the registry and its checkout. */
function readLinkingMember(member: Awaited<ReturnType<typeof readLocalMapMember>>): LinkingReading {
  const { name, projectId, map, cwd } = member;
  if (!projectId || !map || !cwd) return { name, source: null, reason: member.note ?? "Its checkout cannot be read." };
  if (map.features.length === 0) return { name, source: null, reason: "Its Feature map has no Features yet." };
  return { name, source: { projectId, name, cwd, features: map.features } };
}

/** The registry-backed deps of a run on the Workspace `workspaceId`. */
export function workspaceLinkingDeps(workspaceId: string): LinkingDeps {
  const members = async () => {
    const definition = await withWorkspaceLocation(workspaceId, async (_location, definition) => definition, { readOnly: true });
    return Promise.all((await resolveWorkspaceMembers(definition, { readOnly: true })).map(readLocalMapMember));
  };
  return {
    readMembers: async () => (await members()).map(readLinkingMember),
    readExisting: async () => {
      const location = await withWorkspaceLocation(workspaceId, async (location) => location, { readOnly: true });
      const load = await readWorkspaceMapFile(location);
      const file = load.status === "ok" ? load.file : null;
      return {
        externals: (file?.externals ?? []).map(({ key, kind, name }) => ({ key, kind, name })),
        connections: (file?.connections ?? []).map(({ from, to, verb }) => ({ from, to, verb })),
      };
    },
    write: async (proposal) => {
      let result: Omit<LinkingResult, "proposed"> = { externals: 0, connections: 0, skipped: [] };
      // Built on the file as it is under the lock: adding entries the file
      // does not hold yet commutes with any other write, and one it holds is skipped.
      await writeWorkspaceMapAt(appLock(workspaceId), null, async (file, definition) => {
        const current = await Promise.all((await resolveWorkspaceMembers(definition)).map(readLocalMapMember));
        const applied = await applyLinks(file, proposal, current);
        result = applied.result;
        return applied.file;
      });
      return result;
    },
  };
}

type Start = { cwd: string; agent: RunAgentRef; runner: Agent; workspaceId: string; deps: LinkingDeps };

const store = createRunStore<Detail, Start>({
  kind: "workspace-linking",
  initialDetail: ({ workspaceId }) => ({ workspaceId, step: "inventory", members: [], usage: emptyBucket(), result: null }),
  async execute(input, ctx) {
    await executeLinking({ agent: input.runner, deps: input.deps }, ctx);
  },
});

const runKey = (workspaceId: string) => `workspace-linking:${workspaceId}`;

function publicSnapshot(snapshot: RunSnapshot<Detail> | null): LinkingSnapshot | null {
  if (!snapshot) return null;
  // The run key is internal: it names no checkout a client may see.
  const { projectPath, ...rest } = snapshot;
  void projectPath;
  return rest;
}

/** Start linking the Workspace `workspaceId` with `agent`. Refused while a run of it is working. */
export function startLinkingRun(workspaceId: string, agent: Agent, deps: LinkingDeps = workspaceLinkingDeps(workspaceId)): LinkingSnapshot {
  const started = store.start({
    cwd: runKey(workspaceId),
    agent: { id: agent.id, model: agent.model, effort: agent.effort },
    runner: agent,
    workspaceId,
    deps,
  });
  if (!started.ok) throw new OperationError("busy", "A Workspace linking run is already working on this Workspace.");
  return publicSnapshot(started.snapshot)!;
}

export function readLinkingRun(workspaceId: string): LinkingSnapshot | null {
  return publicSnapshot(store.get(runKey(workspaceId)));
}

export function cancelLinkingRun(workspaceId: string, runId: string): LinkingSnapshot | null {
  const current = store.get(runKey(workspaceId));
  if (!current || current.id !== runId) throw new OperationError("not-found", "This Workspace linking run is no longer current.");
  return publicSnapshot(store.cancel(runKey(workspaceId), runId));
}

/** Tests only: forget every run. */
export function clearLinkingRuns(): void {
  store.clear();
}
