/**
 * `workspace-map.json` as the **Live endpoint** and the CLI read and write it
 * (COD-289). Neither reads the registry, so neither knows a Workspace by its
 * id: each is pointed at one **Workspace save location** by its exact path
 * (`CODEWIKI_WORKSPACE_DIR`, or the CLI's `--workspace`), and reaches that
 * folder's `workspace-map.json` alone. `workspace.json` is read only to tell
 * a save location from any other folder, so a wrong path is refused before a
 * file lands in it; its members are never read.
 *
 * Every write goes through the app's guarded write (`writeWorkspaceMapAt`):
 * the save location's lock, which the app's writes take too, the revision the
 * change was built on, and a file this version cannot write left as it is.
 * CodeWiki mints a Connection's id, never the caller.
 *
 * Everything written here is marked `unverified`. The writer cannot read the
 * other members' maps or checkouts, so it checks what the file alone can
 * show (the schema, that an External key exists, the rule between the ends,
 * duplicates) and what its own project can: a Feature end of its own project
 * is looked up in its own Feature map, and a citation of its own code is
 * captured against its own checkout. A Feature end or a citation of another
 * member is kept as given, the citation uncaptured. A person approves an
 * entry in the app, which runs every check an app write runs and drops the
 * mark, or rejects it, which removes it.
 *
 * An Agent removes only what is still unverified. An entry a person approved
 * is the person's to remove, in the app; an Agent may still edit it, which
 * marks it unverified again, so the person reviews the change.
 */

import { basename, isAbsolute, resolve } from "node:path";
import type { GitPort } from "@/lib/git";
import { OperationError } from "@/lib/outcome";
import { readSaveLocation, withLocationLocks } from "@/lib/projects/workspace-location";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import { readWikiProjectId } from "@/lib/wiki/placement/policy";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { checkConnection, type ConnectionInput } from "./connection-check";
import type { MapMember } from "./workspace-map";
import type { Connection, ConnectionId, External, WorkspaceMapFile } from "./workspace-map-file";
import {
  addExternal,
  cleanExternal,
  connectionInputOf,
  placeConnection,
  reachesExternal,
  removeExternal,
  requireConnection,
  requireExternal,
  writeWorkspaceMapAt,
  type LocationLock,
  type WorkspaceMapWritten,
} from "./workspace-map-store";
import type { WorkspaceMapRevision } from "./workspace-map-file";

/** The variable that points the Live endpoint and the CLI at a save location. */
export const WORKSPACE_DIR_VARIABLE = "CODEWIKI_WORKSPACE_DIR";

/**
 * No save location is configured, or the one named is not a save location.
 * A domain condition, as a missing wiki is: a `not-found` refusal the Live
 * endpoint reports as an error result and the CLI as a configuration error.
 */
export class WorkspaceNotConfiguredError extends OperationError {
  constructor(message: string) {
    super("not-found", message);
    this.name = "WorkspaceNotConfiguredError";
  }
}

/**
 * The save location `CODEWIKI_WORKSPACE_DIR` names, or `configured.dir` in
 * its place (the CLI's `--workspace`, already resolved against the shell's
 * cwd), checked to hold a `workspace.json` this version reads. An absolute
 * path only, as `CODEWIKI_WIKI_DIR` is: a relative one would name wherever
 * the process happens to run. `configured.name` is what the refusal calls it.
 */
export async function resolveAgentWorkspaceDir(configured: { dir?: string; name?: string } = {}): Promise<string> {
  const name = configured.name ?? WORKSPACE_DIR_VARIABLE;
  const raw = (configured.dir ?? process.env[WORKSPACE_DIR_VARIABLE] ?? "").trim();
  if (raw === "") {
    throw new WorkspaceNotConfiguredError(
      `No Workspace is configured. Set ${name} to the exact path of the Workspace's save location ` +
        "(the folder that holds its workspace.json, as the app's Workspace view shows it).",
    );
  }
  if (!isAbsolute(raw)) {
    throw new WorkspaceNotConfiguredError(`${name} must be the absolute path of a Workspace save location: ${raw}`);
  }
  const location = resolve(raw);
  const read = await readSaveLocation(location);
  if (!read.ok) {
    throw new WorkspaceNotConfiguredError(`${name} does not name a Workspace save location. ${read.gap.message}`);
  }
  return location;
}

/** The guarded write's lock for a folder named by path: the app's lock on it, the folder re-checked under it. */
function lockAt(location: string): LocationLock {
  return (work) =>
    withLocationLocks([location], async () => {
      const read = await readSaveLocation(location);
      if (!read.ok) throw new OperationError("conflict", `${read.gap.message} Nothing was written.`);
      return work(location, read.definition);
    });
}

/**
 * The writer's own project as a Connection check reaches it: its Project id,
 * its Feature map and its checkout. With no Project id it names no member,
 * and nothing it writes is checked beyond the file's rules.
 */
export async function ownMember(target: WikiTarget): Promise<MapMember> {
  const [id, loaded] = await Promise.all([readWikiProjectId(target.wikiDir), readFeatureMap(target.wikiDir)]);
  const projectId = id.kind === "valid" ? id.id : null;
  const map = loaded.load.status === "ok" ? loaded.load.map : null;
  const note = map === null ? (loaded.load.status === "missing" ? "It has no Feature map yet." : "Its Feature map cannot be read.") : null;
  return { identity: target.cwd, name: basename(target.cwd), projectId, map, note, cwd: target.cwd, wikiDir: target.wikiDir };
}

/** One change an Agent makes to the Externals. An edit gives only the fields that change; the key is never edited. */
export type AgentExternalChange =
  | { op: "add"; key: string; kind: string; name: string; note?: string }
  | { op: "edit"; key: string; kind?: string; name?: string; note?: string }
  | { op: "remove"; key: string };

/** One change an Agent makes to the Connections. An edit gives only the fields that change. */
export type AgentConnectionChange =
  | { op: "add"; connection: ConnectionInput }
  | { op: "edit"; connectionId: string; connection: Partial<ConnectionInput> }
  | { op: "remove"; connectionId: string };

/** What an Agent's write leaves, and what it names: the key or the id written, and what a removal took along. */
export type AgentWorkspaceMapWritten = WorkspaceMapWritten & {
  key?: string;
  connectionId?: ConnectionId;
  /** The Connections a removed External took with it. */
  removedConnections?: ConnectionId[];
};

export type AgentWriteContext = {
  /** The writer's own project ({@link ownMember}); null when it has no WikiTarget to read. */
  own: MapMember | null;
  git?: GitPort;
  now?: Date;
};

const mark = <T extends External | Connection>(entry: T): T => ({ ...entry, unverified: true });

const APPROVED_REMOVAL =
  "A person approved it, so a person removes it, in the app's Workspace Feature map. An Agent removes only what is still unverified; edit it instead to put a change up for review.";

/** Refuse an Agent's removal of an entry a person approved. */
function requireUnverified(entry: External | Connection, what: string): void {
  if (!entry.unverified) throw new OperationError("forbidden", `${what} is not an Agent's to remove. ${APPROVED_REMOVAL}`);
}

function applyExternal(file: WorkspaceMapFile, change: AgentExternalChange, out: Partial<AgentWorkspaceMapWritten>): WorkspaceMapFile {
  out.key = change.key;
  if (change.op === "add") return addExternal(file, mark(cleanExternal(change)));
  if (change.op === "remove") {
    const external = file.externals[requireExternal(file, change.key)]!;
    requireUnverified(external, `The External ${external.key}`);
    const going = file.connections.filter((each) => reachesExternal(each, change.key));
    // An unverified External can still carry an approved Connection: one approved before an Agent edited the External.
    const approved = going.filter((each) => !each.unverified).map((each) => each.connectionId);
    if (approved.length > 0) {
      throw new OperationError(
        "forbidden",
        `Removing the External ${external.key} would remove ${approved.length === 1 ? "the Connection" : "the Connections"} ${approved.join(", ")} with it. ${APPROVED_REMOVAL}`,
      );
    }
    out.removedConnections = going.map((each) => each.connectionId);
    return removeExternal(file, change.key);
  }
  const index = requireExternal(file, change.key);
  const { kind, name, note } = change;
  if (kind === undefined && name === undefined && note === undefined) {
    throw new OperationError("bad-request", "An edit of an External gives at least one of kind, name and note.");
  }
  const current = file.externals[index]!;
  const externals = [...file.externals];
  externals[index] = mark(
    cleanExternal({ key: current.key, kind: kind ?? current.kind, name: name ?? current.name, note: note ?? current.note }),
  );
  return { ...file, externals };
}

/** Apply one Agent change to the Externals of the save location `location`, built on the file at `baseRevision`. */
export async function agentChangeExternals(
  location: string,
  baseRevision: WorkspaceMapRevision,
  change: AgentExternalChange,
): Promise<AgentWorkspaceMapWritten> {
  const out: Partial<AgentWorkspaceMapWritten> = {};
  const written = await writeWorkspaceMapAt(lockAt(location), baseRevision, (file) => applyExternal(file, change, out));
  return { ...written, ...out };
}

/** Apply one Agent change to the Connections of the save location `location`, built on the file at `baseRevision`. */
export async function agentChangeConnections(
  location: string,
  baseRevision: WorkspaceMapRevision,
  change: AgentConnectionChange,
  context: AgentWriteContext,
): Promise<AgentWorkspaceMapWritten> {
  const out: Partial<AgentWorkspaceMapWritten> = {};
  const written = await writeWorkspaceMapAt(lockAt(location), baseRevision, async (file) => {
    if (change.op === "remove") {
      const connections = [...file.connections];
      const index = requireConnection(file, change.connectionId);
      requireUnverified(connections[index]!, `The Connection ${change.connectionId}`);
      out.connectionId = connections.splice(index, 1)[0]!.connectionId;
      return { ...file, connections };
    }
    const index = change.op === "add" ? -1 : requireConnection(file, change.connectionId);
    const input: ConnectionInput =
      change.op === "add" ? change.connection : { ...connectionInputOf(file.connections[index]!), ...definedFields(change.connection) };
    const checked = await checkConnection(input, {
      members: context.own?.projectId ? [context.own] : [],
      externals: file.externals,
      reach: "own",
      ...(context.git && { git: context.git }),
      ...(context.now && { now: context.now }),
    });
    const placed = placeConnection(file, index, { ...checked, unverified: true });
    out.connectionId = placed.connectionId;
    return placed.file;
  });
  return { ...written, ...out };
}

/** The fields an edit gives, so one left out keeps the stored value rather than clearing it. */
function definedFields(fields: Partial<ConnectionInput>): Partial<ConnectionInput> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Partial<ConnectionInput>;
}
