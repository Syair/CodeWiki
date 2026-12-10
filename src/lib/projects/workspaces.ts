/**
 * **Workspaces**: named groups of registered projects. `~/.codewiki/workspaces.json`
 * beside the registry keeps only each Workspace's id and the exact path of its
 * **Workspace save location**; the name and the member list live in that
 * folder's `workspace.json` (`workspace-location.ts`). Machine-local and
 * per-user like the registry, and never part of any wiki dir.
 *
 * A workspace holds a name and a member list, nothing derived. A member is
 * the registry's canonical project identity, the key `project-state.ts` uses,
 * so every spelling of one directory names one member. Membership is not
 * edited when a project leaves the registry: the member then resolves to no
 * project, and the reader shows that as a gap rather than a shorter list.
 *
 * A Workspace created before save locations (a version-1 `workspaces.json`
 * entry holding its name and members) is kept verbatim, read-only, until the
 * user picks a folder for it; moving it over writes its definition there and
 * only then drops the old entry, so no step can lose its name or members.
 *
 * Lock order: every save location's lock before the `workspaces.json` lock,
 * so no two writes can wait on each other.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { withCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { OperationError } from "@/lib/outcome";
import { containsPath } from "@/lib/util/path";
import { userStateDir, userStateLockDir } from "@/lib/util/user-state";
import { effectiveWikiDir, getProjectByPath, loadRegistry, readRegistry, type Project } from "./registry";
import {
  definitionPath,
  LOCATION_FILES,
  prepareLocation,
  readDefinition,
  readSaveDirectory,
  sameSaveDirectory,
  saveLocationPath,
  withLocationLocks,
  writeDefinition,
  type LocationGap,
  type WorkspaceDefinition,
} from "./workspace-location";

export type { LocationGap } from "./workspace-location";

export type Workspace = {
  /** Opaque and stable: a rename or a move keeps every link to the workspace working. */
  id: string;
  name: string;
  /** Canonical project identities, in the order the user listed them. */
  members: string[];
  /** ISO-8601 timestamp when this workspace was created. */
  createdAt: string;
  /**
   * The exact path of its save location; null for a Workspace not yet moved
   * over, which is read from its old entry and cannot be edited until it is.
   */
  location: string | null;
};

/** One Workspace as the store finds it: its definition, or the named gap its save location is. */
export type WorkspaceListing =
  | { id: string; workspace: Workspace; gap: null }
  | { id: string; workspace: null; gap: LocationGap };

/** A version-1 entry: the definition itself, kept until it is moved over. */
type UnmovedWorkspace = Omit<Workspace, "location">;
type LocatedEntry = { id: string; location: string };

type WorkspacesFile = {
  version: 2;
  workspaces: LocatedEntry[];
  /** Version-1 entries not yet given a save location; absent once every one is moved over. */
  unmoved?: UnmovedWorkspace[];
};

type IndexState = { located: LocatedEntry[]; unmoved: UnmovedWorkspace[] };
type IndexReadOptions = { readOnly?: boolean; readIndexText?: (path: string) => Promise<string> };
type WorkspaceReadOptions = IndexReadOptions & { readLocated?: typeof readDefinition };

/** A member as the registry resolves it now; `project` is null once it is no longer registered. */
export type ResolvedMember = { identity: string; project: Project | null };

/** Longest name stored: it is a label in a selector, not a description. */
export const MAX_WORKSPACE_NAME_CHARS = 80;
/**
 * Most members one workspace holds. Workspace search reads every member on
 * every query, so the bound keeps one query's cost finite.
 */
export const MAX_WORKSPACE_MEMBERS = 12;

const filePath = (): string => join(userStateDir(), "workspaces.json");
const lockDir = (): string => userStateLockDir("workspaces");

function isUnmoved(value: unknown): value is UnmovedWorkspace {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Partial<UnmovedWorkspace>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.name === "string" &&
    typeof candidate.createdAt === "string" &&
    Array.isArray(candidate.members) &&
    candidate.members.every((member) => typeof member === "string")
  );
}

function isLocated(value: unknown): value is LocatedEntry {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Partial<LocatedEntry>;
  return typeof candidate.id === "string" && typeof candidate.location === "string";
}

async function readIndex({ readOnly = false, readIndexText = (path) => readFile(path, "utf8") }: IndexReadOptions = {}): Promise<IndexState> {
  let text: string;
  try {
    text = await readIndexText(filePath());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { located: [], unmoved: [] };
    throw err;
  }
  try {
    const parsed = JSON.parse(text) as { version?: unknown; workspaces?: unknown; unmoved?: unknown };
    if (!Array.isArray(parsed.workspaces)) throw new Error("not a workspaces file");
    // One malformed entry must not take the others with it.
    if (parsed.version === 1) return { located: [], unmoved: parsed.workspaces.filter(isUnmoved) };
    if (parsed.version !== 2) throw new Error("not a workspaces file");
    const unmoved = Array.isArray(parsed.unmoved) ? parsed.unmoved.filter(isUnmoved) : [];
    return { located: parsed.workspaces.filter(isLocated), unmoved };
  } catch {
    if (readOnly) throw new OperationError("conflict", `The Workspace registry cannot be read: ${filePath()}`);
    // Same rule as the registry: an unreadable file must not fail the view,
    // and the user's bytes are kept beside it rather than lost to the next
    // write.
    const path = filePath();
    await rename(path, `${path}.corrupt-${Date.now()}`).catch(() => {});
    console.warn(`codewiki: ${path} was not readable; backed it up and started fresh`);
    return { located: [], unmoved: [] };
  }
}

/** Read-modify-write under one lock, so two overlapping edits compose. */
async function mutate<T>(change: (state: IndexState) => T | Promise<T>): Promise<T> {
  return withCrossProcessLock(lockDir(), async () => {
    const state = await readIndex();
    const result = await change(state);
    const file: WorkspacesFile = { version: 2, workspaces: state.located };
    if (state.unmoved.length > 0) file.unmoved = state.unmoved;
    await mkdir(userStateDir(), { recursive: true });
    await atomicReplace(filePath(), JSON.stringify(file, null, 2));
    return result;
  });
}

function cleanName(raw: string): string {
  const name = raw.trim();
  if (name === "") throw new OperationError("bad-request", "Workspace name required");
  if (name.length > MAX_WORKSPACE_NAME_CHARS) {
    throw new OperationError(
      "bad-request",
      `Workspace name is longer than ${MAX_WORKSPACE_NAME_CHARS} characters`,
    );
  }
  return name;
}

/**
 * Registered project paths as member identities, in the given order and once
 * each. A path that is not registered is refused: a workspace groups projects
 * the user already added, and never registers one.
 */
async function memberIdentities(paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) {
    throw new OperationError("bad-request", "A workspace needs at least one project");
  }
  // Looked up through the registry, not compared as strings, so a path in any
  // spelling finds its record.
  const identities: string[] = [];
  for (const path of paths) {
    const project = await getProjectByPath(path);
    if (!project?.canonicalPath) {
      throw new OperationError("bad-request", `Project not registered: ${path}`);
    }
    if (!identities.includes(project.canonicalPath)) identities.push(project.canonicalPath);
  }
  if (identities.length > MAX_WORKSPACE_MEMBERS) {
    throw new OperationError(
      "bad-request",
      `A workspace holds at most ${MAX_WORKSPACE_MEMBERS} projects`,
    );
  }
  return identities;
}

/**
 * A save location is never part of a member's wiki dir: the wiki is that
 * project's, and a move of its wiki dir would carry the Workspace along.
 */
async function assertOutsideMemberWikis(locations: readonly string[], members: readonly string[]): Promise<void> {
  const { projects } = await loadRegistry();
  for (const project of projects) {
    if (!project.canonicalPath || !members.includes(project.canonicalPath)) continue;
    const wiki = effectiveWikiDir(project);
    const physicalWiki = await realpath(wiki).catch(() => wiki);
    const location = locations.find((path) => containsPath(wiki, path) || containsPath(physicalWiki, path));
    if (location !== undefined) {
      throw new OperationError(
        "bad-request",
        `Save location must not be inside ${project.name}'s wiki dir: ${location}`,
      );
    }
  }
}

/** One save location per Workspace: a second entry on one folder would read the other's file as a gap. */
async function assertUnclaimed(state: IndexState, location: string, self: string): Promise<void> {
  const target = await readSaveDirectory(location);
  for (const entry of state.located) {
    if (entry.id === self) continue;
    const directory = await readSaveDirectory(entry.location).catch(() => null);
    if (directory && sameSaveDirectory(directory, target)) {
      throw new OperationError("conflict", `Another Workspace already saves to ${location}`);
    }
  }
}

const asWorkspace = (definition: WorkspaceDefinition, location: string): Workspace => ({
  id: definition.id,
  name: definition.name,
  members: definition.members,
  createdAt: definition.createdAt,
  location,
});

async function listing({ id, location }: LocatedEntry): Promise<WorkspaceListing> {
  const read = await readDefinition(location, id);
  return read.ok
    ? { id, workspace: asWorkspace(read.definition, location), gap: null }
    : { id, workspace: null, gap: read.gap };
}

/**
 * Every Workspace, each read from its save location now. A location that
 * cannot be read is that Workspace's gap and never fails the others.
 */
export async function listWorkspaces(): Promise<WorkspaceListing[]> {
  const { located, unmoved } = await readIndex();
  return [
    ...unmoved.map((workspace): WorkspaceListing => ({
      id: workspace.id,
      workspace: { ...workspace, location: null },
      gap: null,
    })),
    ...(await Promise.all(located.map(listing))),
  ];
}

/** The name a Workspace is listed by: its own, or its save location's folder name while that cannot be read. */
export function workspaceLabel(entry: WorkspaceListing): string {
  if (entry.workspace) return entry.workspace.name;
  return `${basename(entry.gap.location) || entry.gap.location} (cannot be read)`;
}

export async function getWorkspace(id: string): Promise<WorkspaceListing | null> {
  return (await listWorkspaces()).find((entry) => entry.id === id) ?? null;
}

/** The Workspace `id`, refused when there is none or its save location cannot be read. */
export async function readWorkspace(id: string, options: WorkspaceReadOptions = {}): Promise<Workspace> {
  const entry = await requireEntry(id, options);
  if (!("location" in entry)) return { ...entry, location: null };
  return asWorkspace(await requireDefinition(id, entry.location, options.readLocated), entry.location);
}

/** Every Workspace whose definition can be read now; one that cannot is left out. */
export async function readableWorkspaces(): Promise<Workspace[]> {
  return (await listWorkspaces()).flatMap((entry) => (entry.workspace ? [entry.workspace] : []));
}

/**
 * Create a workspace over registered projects, named by their source roots,
 * and write its definition into `location`, which is created when missing.
 */
export async function createWorkspace(input: {
  name: string;
  members: readonly string[];
  location: string;
}): Promise<Workspace> {
  const name = cleanName(input.name);
  const members = await memberIdentities(input.members);
  const location = saveLocationPath(input.location);
  return withLocationLocks([location], async ([locked]) => {
    const target = locked.path;
    await assertOutsideMemberWikis([location, target], members);
    await prepareLocation(locked);
    const definition: WorkspaceDefinition = {
      version: 1,
      id: randomUUID(),
      name,
      members,
      createdAt: new Date().toISOString(),
    };
    await writeDefinition(target, definition);
    try {
      await mutate(async (state) => {
        await assertUnclaimed(state, target, definition.id);
        state.located.push({ id: definition.id, location });
      });
    } catch (err) {
      // No entry names the file, so nothing would ever read it: take it back.
      await unlink(definitionPath(target)).catch(() => {});
      throw err;
    }
    return asWorkspace(definition, location);
  });
}

async function requireEntry(id: string, options?: IndexReadOptions): Promise<LocatedEntry | UnmovedWorkspace> {
  const { located, unmoved } = await readIndex(options);
  const found = unmoved.find((entry) => entry.id === id) ?? located.find((entry) => entry.id === id);
  if (!found) throw new OperationError("not-found", `Workspace not found: ${id}`);
  return found;
}

/** Under a location's lock, that the Workspace still saves there: a move may have run meanwhile. */
async function requireStillAt(id: string, location: string, options?: { readOnly?: boolean }): Promise<void> {
  const entry = (await readIndex(options)).located.find((candidate) => candidate.id === id);
  if (!entry || entry.location !== location) {
    throw new OperationError("conflict", "The Workspace was moved or deleted meanwhile. Reload and try again.");
  }
}

/** The definition at `location`, or a refusal naming its gap: a gap is never written over. */
async function requireDefinition(id: string, location: string, reader = readDefinition): Promise<WorkspaceDefinition> {
  const read = await reader(location, id);
  if (!read.ok) throw new OperationError("conflict", read.gap.message);
  return read.definition;
}

/**
 * Rename a workspace, replace its member list, or both. `members` are source
 * roots of registered projects and replace the whole list, so a member that
 * is no longer registered leaves the workspace by being left out. A Workspace
 * not yet moved over is read-only until it is.
 */
export async function updateWorkspace(
  id: string,
  change: { name?: string; members?: readonly string[] },
): Promise<Workspace> {
  const name = change.name === undefined ? undefined : cleanName(change.name);
  const members = change.members === undefined ? undefined : await memberIdentities(change.members);
  return withWorkspaceLocation(id, async (location, current, registeredLocation) => {
    const next: WorkspaceDefinition = {
      ...current,
      ...(name !== undefined && { name }),
      ...(members !== undefined && { members }),
    };
    await writeDefinition(location, next);
    return asWorkspace(next, registeredLocation);
  });
}

export type WorkspaceLocationGuard = {
  rereadDefinition: () => Promise<WorkspaceDefinition>;
  assertLease: () => Promise<void>;
};

/**
 * Run `work` holding the Workspace `id`'s save location lock, with the folder
 * it saves to and the definition read there. Every edit of a file a
 * Workspace's save location already holds goes through here (a create and a
 * move lock both folders themselves): the lock is taken before the folder is
 * re-checked, so a move cannot carry the files away mid-write, and a folder
 * whose `workspace.json` is a gap is never written into. A Workspace not yet
 * moved over has no folder to write, so it is read-only until it is.
 */
export async function withWorkspaceLocation<T>(
  id: string,
  work: (
    location: string,
    definition: WorkspaceDefinition,
    registeredLocation: string,
    guard: WorkspaceLocationGuard,
  ) => Promise<T>,
  options?: { readOnly?: boolean },
): Promise<T> {
  const entry = await requireEntry(id, options);
  if (!("location" in entry)) {
    throw new OperationError(
      "conflict",
      "This Workspace has no save location yet. Pick a folder for it first; until then it is read-only.",
    );
  }
  const { location } = entry;
  return withLocationLocks([location], async ([locked]) => {
    await requireStillAt(id, location, options);
    const path = locked.path;
    const assertLease = async () => {
      if (!await locked.ownsLease()) {
        throw new OperationError("conflict", "The Workspace save-location lock was lost. Reload and try again.");
      }
    };
    const guard = {
      async rereadDefinition() {
        await requireStillAt(id, location, options);
        await locked.verify(true);
        const definition = await requireDefinition(id, path);
        await assertLease();
        return definition;
      },
      assertLease,
    };
    return work(path, await requireDefinition(id, path), location, guard);
  });
}

/**
 * Give a Workspace a save location: move one that has a save location there,
 * or move over one from before save locations by writing its old entry's
 * definition there. The new folder is created when missing and must hold none
 * of a save location's files. Moving copies every file the old folder holds,
 * then changes the stored path, then removes the old copies, so a failure
 * part-way leaves the Workspace readable where `workspaces.json` points.
 */
export async function moveWorkspace(id: string, rawLocation: string): Promise<Workspace> {
  const destination = saveLocationPath(rawLocation);
  const entry = await requireEntry(id);
  if (!("location" in entry)) return moveOver(entry, destination);

  return withLocationLocks([entry.location, destination], async ([source, locked]) => {
    await requireStillAt(id, entry.location);
    const from = source.path;
    const definition = await requireDefinition(id, from);
    if (source.directory && locked.directory && sameSaveDirectory(source.directory, locked.directory)) {
      return asWorkspace(definition, entry.location);
    }
    const target = locked.path;
    await assertOutsideMemberWikis([destination, target], definition.members);
    await prepareLocation(locked);
    const moved: string[] = [];
    for (const name of LOCATION_FILES) {
      let bytes: Buffer;
      try {
        bytes = await readFile(join(from, name));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
      await atomicReplace(join(target, name), bytes);
      moved.push(name);
    }
    try {
      await mutate(async (state) => {
        await assertUnclaimed(state, target, id);
        const stored = state.located.find((candidate) => candidate.id === id);
        if (stored) stored.location = destination;
      });
    } catch (err) {
      // The stored path still names `from`, whose files are untouched: the copies are taken back.
      for (const name of moved) await unlink(join(target, name)).catch(() => {});
      throw err;
    }
    for (const name of moved) {
      // The Workspace already reads from `target`; a copy left behind is clutter, not loss.
      await unlink(join(from, name)).catch((err: NodeJS.ErrnoException) =>
        console.warn(`codewiki: could not remove ${join(from, name)} after the move (${err.code ?? err.message})`),
      );
    }
    return asWorkspace(definition, destination);
  });
}

/** A version-1 Workspace written into its first save location, then dropped from the old entries. */
async function moveOver(workspace: UnmovedWorkspace, destination: string): Promise<Workspace> {
  return withLocationLocks([destination], async ([locked]) => {
    const target = locked.path;
    await assertOutsideMemberWikis([destination, target], workspace.members);
    await prepareLocation(locked);
    return mutate(async (state) => {
      const index = state.unmoved.findIndex((candidate) => candidate.id === workspace.id);
      if (index < 0) {
        throw new OperationError("conflict", "The Workspace was moved over or deleted meanwhile. Reload and try again.");
      }
      await assertUnclaimed(state, target, workspace.id);
      const { id, name, members, createdAt } = state.unmoved[index]!;
      const definition: WorkspaceDefinition = { version: 1, id, name, members, createdAt };
      await writeDefinition(target, definition);
      state.unmoved.splice(index, 1);
      state.located.push({ id, location: destination });
      return asWorkspace(definition, destination);
    });
  });
}

/**
 * Delete a workspace from this machine's list. Its members, their projects
 * and their wikis are untouched, and so is its save location: the folder is
 * the user's, and may be a repository they keep.
 */
export async function deleteWorkspace(id: string): Promise<void> {
  await mutate((state) => {
    state.located = state.located.filter((entry) => entry.id !== id);
    state.unmoved = state.unmoved.filter((entry) => entry.id !== id);
  });
}

/**
 * Each member against the registry as it is now, in the workspace's order,
 * from one registry read so every member is judged on one snapshot.
 */
export async function resolveWorkspaceMembers(
  workspace: Pick<Workspace, "members">,
  { readOnly = false } = {},
): Promise<ResolvedMember[]> {
  const { projects } = await (readOnly ? readRegistry() : loadRegistry());
  return workspace.members.map((identity) => ({
    identity,
    project: projects.find((project) => project.canonicalPath === identity) ?? null,
  }));
}
