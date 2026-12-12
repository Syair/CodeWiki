/**
 * The store of `workspace-map.json`, the file in a **Workspace save location**
 * that holds the Workspace's **External**s, **Connection**s and cross-member
 * **Hand-over**s (`workspace-map-file.ts` is its format). The app reaches the file through
 * the Workspace's stored path; the Live endpoint and the CLI, which read no
 * registry, reach it by the folder's own path (`workspace-map-agent.ts`)
 * through the same guarded write.
 *
 * Reading never writes. A missing file is "nothing crosses members yet"; a
 * corrupt one, one of a version this build does not read and one that cannot
 * be read are each reported with its path, and no write lands on them. A
 * write holds the Workspace's save-location lock, re-reads the file under it,
 * refuses when its bytes are not the revision the change was built on (as the
 * Map integrator's revision guard does), and replaces the file atomically. A
 * file of an older version is rewritten in this one by its first write.
 *
 * Adding cross-member Hand-overs is the one write built on no revision: an
 * addition commutes with every other change, and is a no-op for one the
 * file already holds, so it is applied to the file as it is under the lock.
 * That is what lets a Feature map write store the Hand-overs it adds right
 * after the member's map is written, with no revision read beforehand.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicReplace } from "@/lib/fs/atomic-file";
import type { GitPort } from "@/lib/git";
import { OperationError } from "@/lib/outcome";
import { WORKSPACE_MAP_FILE, type WorkspaceDefinition } from "@/lib/projects/workspace-location";
import { resolveWorkspaceMembers, withWorkspaceLocation, type WorkspaceLocationGuard } from "@/lib/projects/workspaces";
import { mapBounded } from "@/lib/util/async";
import { newUlid } from "@/lib/wiki/page/id";
import { checkConnection, type ConnectionInput } from "./connection-check";
import { distinctHandOvers, handOverProblems } from "./cross-member-hand-overs";
import { readLocalMapMember } from "./map-members";
import type { MapMember } from "./workspace-map";
import {
  EMPTY_WORKSPACE_MAP,
  ExternalSchema,
  handOverKey,
  MAX_CONNECTIONS,
  MAX_EXTERNALS,
  MAX_HAND_OVERS,
  NO_WORKSPACE_MAP,
  parseWorkspaceMap,
  sameEnd,
  serializeWorkspaceMap,
  type Connection,
  type ConnectionId,
  type CrossMemberHandOver,
  type External,
  type HandOverEnd,
  type WorkspaceMapFile,
  type WorkspaceMapParse,
  type WorkspaceMapRevision,
} from "./workspace-map-file";

/** {@link WorkspaceMapParse}, plus what only a disk read has: no file, or one that cannot be read. */
export type WorkspaceMapLoad = { path: string } & (
  | (WorkspaceMapParse & { status: "ok"; revision: WorkspaceMapRevision })
  | Exclude<WorkspaceMapParse, { status: "ok" }>
  | { status: "missing" }
  | { status: "unreadable"; reason: string }
);

/** What crosses members as the reader shows it, or why there is nothing to show. */
export type WorkspaceMapState =
  | {
      status: "ok";
      externals: External[];
      connections: Connection[];
      handOvers: CrossMemberHandOver[];
      revision: WorkspaceMapRevision;
    }
  /** A Workspace from before save locations: it has no folder to hold the file yet. */
  | { status: "no-location"; message: string }
  /** The file is there and cannot be used; it is kept as it is. */
  | { status: "unavailable"; path: string; message: string };

/** What a write leaves: the file's lists, and the revision of its new bytes. */
export type WorkspaceMapWritten = {
  externals: External[];
  connections: Connection[];
  handOvers: CrossMemberHandOver[];
  revision: WorkspaceMapRevision;
};

/**
 * One change a person makes to the Externals, built on the revision they
 * read. Every one but a removal leaves the External checked, with no
 * `unverified` mark: an approval is an edit that changes nothing else.
 */
export type ExternalChange =
  | { op: "add"; external: { key: string; kind: string; name: string; note?: string } }
  /** The key is never edited: a Connection names the External by it. */
  | { op: "edit"; key: string; kind: string; name: string; note?: string }
  /** Takes every Connection to and from it along, which the person is shown before they confirm. Also how one is rejected. */
  | { op: "remove"; key: string }
  | { op: "approve"; key: string };

/**
 * One change a person makes to the Connections, built on the revision they
 * read. An approval checks the Connection as it stands, as an edit giving
 * every field again would; a rejection is a removal.
 */
export type ConnectionChange =
  | { op: "add"; connection: ConnectionInput }
  /** Everything but the id is given again, and checked and captured again. */
  | { op: "edit"; connectionId: string; connection: ConnectionInput }
  /**
   * The edit that changes nothing a person wrote: the stored ends, verb, note
   * and citations are checked and captured again, so evidence that drifted
   * reads Fresh against the code as it is now. A citation that no longer
   * resolves is refused by name, as on any edit. It is also how a person
   * approves a Connection an Agent wrote unverified (COD-289): the same
   * checks, the same write, the mark dropped.
   */
  | { op: "reverify"; connectionId: string }
  | { op: "remove"; connectionId: string };

/**
 * A person's change to one cross-member Hand-over the file holds, named by
 * its ends. An approval looks both ends up in the members' maps now and
 * drops the `unverified` mark; a removal is also how one is rejected.
 */
export type HandOverChange = { op: "approve" | "remove"; from: HandOverEnd; to: HandOverEnd };

/** What a Connection write reads besides the file: the members as the map reads them, and the git and clock it captures with. */
export type ConnectionWriteDeps = {
  members?: (definition: WorkspaceDefinition) => Promise<MapMember[]>;
  git?: GitPort;
  now?: Date;
};

export const workspaceMapPath = (location: string): string => join(location, WORKSPACE_MAP_FILE);

/** The revision of the stored bytes, or of the UTF-8 a text write will store. */
export function workspaceMapRevision(source: string | Uint8Array): WorkspaceMapRevision {
  return `sha256:${createHash("sha256").update(source).digest("hex").slice(0, 32)}`;
}

// Let the parser handle the BOM so it accepts exactly the same valid file shape.
const workspaceDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export async function readWorkspaceMapFile(location: string): Promise<WorkspaceMapLoad> {
  const path = workspaceMapPath(location);
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { path, status: "missing" };
    return { path, status: "unreadable", reason: code ?? (err as Error).message };
  }
  let text: string;
  try {
    text = workspaceDecoder.decode(bytes);
  } catch {
    return { path, status: "corrupt", problems: ["invalid UTF-8"] };
  }
  const parsed = parseWorkspaceMap(text);
  return parsed.status === "ok" ? { path, ...parsed, revision: workspaceMapRevision(bytes) } : { path, ...parsed };
}

/** What is wrong with a file that cannot be used, for the reader; null when it can be. */
export function workspaceMapProblem(load: WorkspaceMapLoad): string | null {
  switch (load.status) {
    case "ok":
    case "missing":
      return null;
    case "corrupt":
      return `${load.path} is not a workspace-map.json this version reads (${load.problems.slice(0, 3).join("; ")}). It is kept as it is; repair or replace it.`;
    case "unsupported-version":
      return `${load.path} was written by a newer CodeWiki (schemaVersion ${load.found}; this one reads ${load.supported}). It is kept as it is.`;
    case "unreadable":
      return `${load.path} cannot be read (${load.reason}). It is kept as it is.`;
  }
}

/**
 * The cross-member Hand-overs the save locations `locations` hold, each once.
 * A file that cannot be used adds none, and fails no other: the Workspace's
 * own view says what is wrong with it.
 */
export async function readStoredHandOvers(locations: readonly (string | null)[], signal?: AbortSignal): Promise<CrossMemberHandOver[]> {
  const readable = locations.filter((location) => location !== null);
  const loads = await mapBounded(readable, 4, readWorkspaceMapFile, { signal });
  signal?.throwIfAborted();
  return distinctHandOvers(loads.flatMap((load) => (load.status === "ok" ? load.file.handOvers : [])));
}

const NO_LOCATION =
  "This Workspace has no save location yet, so it has no workspace-map.json to hold Externals and Connections. Pick a folder for it first.";

/**
 * What crosses the members of a Workspace saved at `location`; null for one
 * not yet moved over. Never throws for the file's fault.
 */
export async function readWorkspaceMapState(location: string | null): Promise<WorkspaceMapState> {
  if (location === null) return { status: "no-location", message: NO_LOCATION };
  const load = await readWorkspaceMapFile(location);
  if (load.status === "ok") {
    const { externals, connections, handOvers } = load.file;
    return { status: "ok", externals, connections, handOvers, revision: load.revision };
  }
  if (load.status === "missing") return { status: "ok", externals: [], connections: [], handOvers: [], revision: NO_WORKSPACE_MAP };
  return { status: "unavailable", path: load.path, message: workspaceMapProblem(load)! };
}

/** An External as a person typed it: trimmed, then held to the file's own rules. It carries no mark. */
export function cleanExternal(input: { key: string; kind: string; name: string; note?: string }): External {
  const parsed = ExternalSchema.safeParse({
    key: input.key.trim(),
    kind: input.kind,
    name: input.name.trim(),
    note: (input.note ?? "").trim(),
  });
  if (!parsed.success) throw new OperationError("bad-request", parsed.error.issues[0]!.message);
  return parsed.data;
}

export function requireExternal(file: WorkspaceMapFile, key: string): number {
  const index = file.externals.findIndex((external) => external.key === key);
  if (index < 0) {
    throw new OperationError("not-found", `No External has the key ${key} in this Workspace now. Reload to see the current Externals.`);
  }
  return index;
}

/** Whether `connection` has the External `key` at either end. */
export function reachesExternal(connection: Connection, key: string): boolean {
  const external = { kind: "external", key } as const;
  return sameEnd(connection.from, external) || sameEnd(connection.to, external);
}

/** `file` with `external` added at the end; refused when its key is taken or the Workspace is full. */
export function addExternal(file: WorkspaceMapFile, external: External): WorkspaceMapFile {
  const taken = file.externals.find((existing) => existing.key === external.key);
  if (taken) {
    throw new OperationError(
      "conflict",
      `This Workspace already has an External with the key ${external.key} (${taken.name}). A key names one External; pick another.`,
    );
  }
  if (file.externals.length >= MAX_EXTERNALS) {
    throw new OperationError("bad-request", `A Workspace holds at most ${MAX_EXTERNALS} Externals.`);
  }
  return { ...file, externals: [...file.externals, external] };
}

/** `file` without the External `key` and every Connection to and from it. */
export function removeExternal(file: WorkspaceMapFile, key: string): WorkspaceMapFile {
  const externals = [...file.externals];
  externals.splice(requireExternal(file, key), 1);
  return { ...file, externals, connections: file.connections.filter((connection) => !reachesExternal(connection, key)) };
}

function applyChange(file: WorkspaceMapFile, change: ExternalChange): WorkspaceMapFile {
  if (change.op === "add") return addExternal(file, cleanExternal(change.external));
  // The person was shown the Connections that go with it, and the revision guard
  // refuses the removal when one was added since: they never lose one unseen.
  if (change.op === "remove") return removeExternal(file, change.key);
  const externals = [...file.externals];
  const index = requireExternal(file, change.key);
  // An approval holds the External as it stands to the rules an app write holds it to.
  externals[index] = cleanExternal(change.op === "edit" ? change : externals[index]!);
  return { ...file, externals };
}

/**
 * Run `work` holding a save location's lock, with the folder and what its
 * `workspace.json` defines, both re-checked under the lock. The app's lock
 * names the Workspace by id; the Live endpoint's and the CLI's name the folder.
 */
export type LocationLock = <T>(work: (
  location: string,
  definition: WorkspaceDefinition,
  guard?: WorkspaceLocationGuard,
) => Promise<T>) => Promise<T>;

export const appLock =
  (id: string, options?: { readOnly?: boolean }): LocationLock =>
  (work) =>
    withWorkspaceLocation(id, (path, definition, _registeredLocation, guard) =>
      work(path, definition, guard), options);

async function requireWorkspaceMapRevision(location: string, baseRevision: WorkspaceMapRevision | null) {
  const load = await readWorkspaceMapFile(location);
  const problem = workspaceMapProblem(load);
  if (problem !== null) throw new OperationError("conflict", `${problem} Nothing was written.`);
  const found = load.status === "ok" ? load.revision : NO_WORKSPACE_MAP;
  if (baseRevision !== null && found !== baseRevision) {
    throw new OperationError(
      "conflict",
      found === NO_WORKSPACE_MAP
        ? `${load.path} is gone since this change was made. Nothing was written; reload to see what the Workspace holds now.`
        : `${load.path} changed since this change was made. Nothing was written and nothing was merged; reload to see what the Workspace holds now.`,
    );
  }
  return load;
}

/**
 * Write the file at the save location `lock` holds that `change` makes of
 * the one at `baseRevision` ({@link NO_WORKSPACE_MAP} when there was none).
 * Refused, with nothing written, when the file is not one this version can
 * write, or when it changed since that revision: nothing is merged. A null
 * `baseRevision` applies `change` to the file as it is under the lock, which
 * only a change that commutes with every other may ask for.
 */
export async function writeWorkspaceMapAt(
  lock: LocationLock,
  baseRevision: WorkspaceMapRevision | null,
  change: (file: WorkspaceMapFile, definition: WorkspaceDefinition) => WorkspaceMapFile | Promise<WorkspaceMapFile>,
  options?: { beforeReplace: (rereadDefinition: () => Promise<WorkspaceDefinition>) => Promise<void> },
): Promise<WorkspaceMapWritten> {
  return lock(async (location, definition, guard) => {
    const load = await requireWorkspaceMapRevision(location, baseRevision);
    const next = await change(load.status === "ok" ? load.file : EMPTY_WORKSPACE_MAP, definition);
    const text = serializeWorkspaceMap(next);
    const revision = workspaceMapRevision(text);
    if (options) {
      if (baseRevision === null || !guard) throw new Error("A guarded replace requires a revision and an app lock.");
      if (parseWorkspaceMap(text).status !== "ok") throw new Error("The prepared Workspace map is invalid.");
      let attempted = false;
      try {
        await atomicReplace(load.path, text, {
          async beforeRename() {
            await options.beforeReplace(guard.rereadDefinition);
            await requireWorkspaceMapRevision(location, baseRevision);
            await guard.assertLease();
            attempted = true;
          },
        });
      } catch (error) {
        // A publish may have reached the filesystem before an error reached
        // the caller. Recognize only the exact revision this batch prepared.
        if (!attempted) throw error;
        const current = await readWorkspaceMapFile(location);
        if (current.status !== "ok" || current.revision !== revision) throw error;
      }
    } else {
      await atomicReplace(load.path, text);
    }
    const { externals, connections, handOvers } = next;
    return { externals, connections, handOvers, revision };
  });
}

/** Apply one change to the Externals of the Workspace `id`, built on the file at `baseRevision`. */
export async function changeExternals(
  id: string,
  baseRevision: WorkspaceMapRevision,
  change: ExternalChange,
): Promise<WorkspaceMapWritten> {
  return writeWorkspaceMapAt(appLock(id), baseRevision, (file) => applyChange(file, change));
}

/** The members of a Workspace as its Feature map reads them now. */
async function readMembers(definition: WorkspaceDefinition): Promise<MapMember[]> {
  return Promise.all((await resolveWorkspaceMembers(definition)).map(readLocalMapMember));
}

export function requireConnection(file: WorkspaceMapFile, connectionId: string): number {
  const index = file.connections.findIndex((connection) => connection.connectionId === connectionId);
  if (index < 0) {
    throw new OperationError(
      "not-found",
      `No Connection has the id ${connectionId} in this Workspace now. Reload to see the current Connections.`,
    );
  }
  return index;
}

/** A stored Connection as its writer gave it, its captures left behind to be taken again. */
export function connectionInputOf(connection: Connection): ConnectionInput {
  return {
    from: connection.from,
    to: connection.to,
    verb: connection.verb,
    note: connection.note,
    evidence: connection.evidence.map(({ projectId, reference }) => ({ projectId, reference })),
  };
}

/**
 * `file` with `checked` put at `index`, keeping that Connection's id, or
 * added with an id CodeWiki mints when `index` is -1. Refused when another
 * Connection already has its ends and verb, or the Workspace is full.
 */
export function placeConnection(
  file: WorkspaceMapFile,
  index: number,
  checked: Omit<Connection, "connectionId">,
): { file: WorkspaceMapFile; connectionId: ConnectionId } {
  const connections = [...file.connections];
  if (index < 0 && connections.length >= MAX_CONNECTIONS) {
    throw new OperationError("bad-request", `A Workspace holds at most ${MAX_CONNECTIONS} Connections.`);
  }
  const twin = connections.some(
    (other, at) => at !== index && other.verb === checked.verb && sameEnd(other.from, checked.from) && sameEnd(other.to, checked.to),
  );
  if (twin) {
    throw new OperationError("conflict", "This Workspace already has that Connection, with the same ends and verb. Edit that one instead.");
  }
  const connectionId = index >= 0 ? connections[index]!.connectionId : (newUlid() as string as ConnectionId);
  const connection: Connection = { connectionId, ...checked };
  if (index >= 0) connections[index] = connection;
  else connections.push(connection);
  return { file: { ...file, connections }, connectionId };
}

/**
 * Apply one change to the Connections of the Workspace `id`, built on the
 * file at `baseRevision`. An added, edited or re-verified Connection is
 * checked now ({@link checkConnection}): its ends against the members' maps and the
 * file's Externals, and its evidence captured against the checkouts it
 * cites. An added one gets an id CodeWiki mints; an edit keeps the id and
 * drops an `unverified` mark, since the checks that mark stands for have run.
 * A re-verify is that edit with what the file holds, so it runs under the
 * same lock and revision guard; it is also a person's approval of a
 * Connection an Agent wrote.
 */
export async function changeConnections(
  id: string,
  baseRevision: WorkspaceMapRevision,
  change: ConnectionChange,
  deps: ConnectionWriteDeps = {},
): Promise<WorkspaceMapWritten> {
  return writeWorkspaceMapAt(appLock(id), baseRevision, async (file, definition) => {
    if (change.op === "remove") {
      const connections = [...file.connections];
      connections.splice(requireConnection(file, change.connectionId), 1);
      return { ...file, connections };
    }
    const index = change.op === "add" ? -1 : requireConnection(file, change.connectionId);
    const input = change.op === "reverify" ? connectionInputOf(file.connections[index]!) : change.connection;
    const checked = await checkConnection(input, {
      members: await (deps.members ?? readMembers)(definition),
      externals: file.externals,
      ...(deps.git && { git: deps.git }),
      ...(deps.now && { now: deps.now }),
    });
    return placeConnection(file, index, checked).file;
  });
}

/**
 * `file` with each of `entries` it does not hold yet added at the end. One
 * it holds already is kept where it is; a checked entry drops the mark of
 * the one it meets, since the checks the mark stands for have run, and an
 * unverified one never puts the mark back on a checked one.
 */
export function addHandOvers(file: WorkspaceMapFile, entries: readonly CrossMemberHandOver[]): WorkspaceMapFile {
  const handOvers = [...file.handOvers];
  const at = new Map(handOvers.map((entry, index) => [handOverKey(entry), index]));
  for (const entry of entries) {
    const index = at.get(handOverKey(entry));
    if (index === undefined) {
      at.set(handOverKey(entry), handOvers.length);
      handOvers.push(entry);
    } else if (!entry.unverified && handOvers[index]!.unverified) {
      handOvers[index] = { from: entry.from, to: entry.to };
    }
  }
  if (handOvers.length > MAX_HAND_OVERS) {
    throw new OperationError("bad-request", `A Workspace holds at most ${MAX_HAND_OVERS} cross-member Hand-overs.`);
  }
  return { ...file, handOvers };
}

export function requireHandOver(file: WorkspaceMapFile, ends: { from: HandOverEnd; to: HandOverEnd }): number {
  const key = handOverKey(ends);
  const index = file.handOvers.findIndex((entry) => handOverKey(entry) === key);
  if (index < 0) {
    throw new OperationError(
      "not-found",
      `This Workspace holds no Hand-over from Feature ${ends.from.featureId} of project ${ends.from.projectId} ` +
        `to Feature ${ends.to.featureId} of project ${ends.to.projectId} now. Reload to see the current Hand-overs.`,
    );
  }
  return index;
}

/**
 * Store `entries` in the Workspace `id`'s file, as an addition built on no
 * revision ({@link addHandOvers}): the app's write of the cross-member
 * Hand-overs a Feature map write adds.
 */
export async function storeHandOvers(id: string, entries: readonly CrossMemberHandOver[]): Promise<WorkspaceMapWritten> {
  return writeWorkspaceMapAt(appLock(id), null, (file) => addHandOvers(file, entries));
}

/**
 * Approve or remove one cross-member Hand-over of the Workspace `id`, built
 * on the file at `baseRevision`. An approval looks both ends up in the
 * members' maps now, is refused naming each end that is not a live Feature
 * of a member of this Workspace, and drops the mark.
 */
export async function changeHandOvers(
  id: string,
  baseRevision: WorkspaceMapRevision,
  change: HandOverChange,
  deps: Pick<ConnectionWriteDeps, "members"> = {},
): Promise<WorkspaceMapWritten> {
  return writeWorkspaceMapAt(appLock(id), baseRevision, async (file, definition) => {
    const index = requireHandOver(file, change);
    const handOvers = [...file.handOvers];
    if (change.op === "remove") {
      handOvers.splice(index, 1);
      return { ...file, handOvers };
    }
    const problems = handOverProblems(change, await (deps.members ?? readMembers)(definition));
    if (problems.length > 0) throw new OperationError("bad-request", problems.join(" "));
    handOvers[index] = { from: change.from, to: change.to };
    return { ...file, handOvers };
  });
}
