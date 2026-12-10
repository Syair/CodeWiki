/**
 * A **Workspace save location**: the folder a user picks for one Workspace,
 * holding its definition in `workspace.json`. Named by its exact path in
 * `~/.codewiki/workspaces.json` and nowhere else, so nothing in a member's wiki
 * points at it.
 *
 * The folder is the user's, and may be a repository they commit. So reading
 * one never writes it: a folder that is gone, a file that cannot be read and a
 * file this version cannot parse are each a named gap, and their bytes stay as
 * they are. A write refuses to land on a `workspace.json` it did not read as
 * this Workspace's, which is what keeps a corrupt file from being overwritten.
 */

import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { ownsLocalCrossProcessLock, withCrossProcessLocks } from "@/lib/fs/cross-process-lock";
import { OperationError } from "@/lib/outcome";
import { containsPath, pathIdentity } from "@/lib/util/path";
import { userStateDir, userStateLockDir } from "@/lib/util/user-state";

export const WORKSPACE_FILE = "workspace.json";
/**
 * What crosses members: the Workspace's **External**s today, and the
 * **Connection**s and cross-member **Hand-over**s beside them. Its schema and
 * store are the Workspace Feature map's (`wiki/workspace/workspace-map-file.ts`);
 * only its name is here, so a move and a create know it is the folder's.
 */
export const WORKSPACE_MAP_FILE = "workspace-map.json";

/**
 * Every file a save location holds, in the order a move copies them. Each is
 * written under the location's one lock, and a move carries every one along.
 */
export const LOCATION_FILES: readonly string[] = [WORKSPACE_FILE, WORKSPACE_MAP_FILE];

/** What `workspace.json` holds: the Workspace's name and members, nothing derived. */
export type WorkspaceDefinition = {
  version: 1;
  /** The id `workspaces.json` knows it by, so a folder names the Workspace it belongs to. */
  id: string;
  name: string;
  /** Canonical project identities, in the order the user listed them. */
  members: string[];
  /** ISO-8601 timestamp when the Workspace was created. */
  createdAt: string;
};

/**
 * Why a save location cannot be read, checked in the order a reader would fix
 * it: restore the folder, restore its file, make it readable, repair it.
 */
export type LocationGap = {
  kind: "folder-missing" | "file-missing" | "unreadable" | "corrupt";
  /** The exact path `workspaces.json` holds. */
  location: string;
  /** Authored for the reader: names the path and what is wrong with it. */
  message: string;
};

export type DefinitionRead = { ok: true; definition: WorkspaceDefinition } | { ok: false; gap: LocationGap };

/** How long a write waits for a save location's lock before it is busy. */
const LOCK_WAIT_MS = 10_000;

export const definitionPath = (location: string): string => join(location, WORKSPACE_FILE);

function isDefinition(value: unknown): value is WorkspaceDefinition {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Partial<WorkspaceDefinition>;
  return (
    candidate.version === 1 &&
    typeof candidate.id === "string" &&
    typeof candidate.name === "string" &&
    typeof candidate.createdAt === "string" &&
    Array.isArray(candidate.members) &&
    candidate.members.every((member) => typeof member === "string")
  );
}

/**
 * The Workspace `id` as its save location defines it, or the gap that folder
 * is instead. A `workspace.json` naming another id is a gap too: it is not
 * this Workspace's, so nothing here reads or replaces it.
 */
type DefinitionReader = (path: string) => Promise<string>;

export async function readDefinition(location: string, id: string, readText?: DefinitionReader): Promise<DefinitionRead> {
  return readDefinitionAt(location, id, readText);
}

/**
 * Whichever Workspace the folder `location` is the save location of, or the
 * gap it is instead. For a writer handed the folder's path with no registry
 * to name the Workspace by (the Live endpoint and the CLI, COD-289): a folder
 * whose `workspace.json` this version reads is a save location, and anything
 * else is refused before a `workspace-map.json` lands in it.
 */
export async function readSaveLocation(location: string, readText?: DefinitionReader): Promise<DefinitionRead> {
  return readDefinitionAt(location, null, readText);
}

async function readDefinitionAt(
  location: string, id: string | null, readText: DefinitionReader = (file) => readFile(file, "utf8"),
): Promise<DefinitionRead> {
  const gap = (kind: LocationGap["kind"], message: string): DefinitionRead => ({
    ok: false,
    gap: { kind, location, message },
  });
  const file = definitionPath(location);
  let text: string;
  try {
    text = await readText(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return (await isDirectory(location))
        ? gap("file-missing", `The save location holds no ${WORKSPACE_FILE}: ${location}`)
        : gap("folder-missing", `The save location is gone: ${location}`);
    }
    return gap("unreadable", `${file} cannot be read (${code ?? "unknown error"}).`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return gap("corrupt", `${file} is not valid JSON. It is kept as it is; repair or replace it.`);
  }
  if (!isDefinition(parsed)) {
    return gap("corrupt", `${file} is not a workspace definition this version reads. It is kept as it is.`);
  }
  if (id !== null && parsed.id !== id) {
    return gap("corrupt", `${file} belongs to another Workspace (${parsed.id}). It is kept as it is.`);
  }
  return { ok: true, definition: parsed };
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    // Anything but "not there" might be a file this would overwrite, so it counts as present.
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/**
 * A save location as the user typed it, as the path stored: absolute, and in
 * `resolve()`'s spelling, so `C:\Shop\` and `C:/Shop` are one string. A browser
 * cannot hand the server a picked folder's path, so this is typed text, and a
 * relative one would land wherever the server happens to run. On Windows a
 * rooted path without a drive (`\Shop`) is refused for the same reason.
 */
export function saveLocationPath(raw: string): string {
  const typed = raw.trim();
  if (typed === "") throw new OperationError("bad-request", "Save location required");
  if (!isAbsoluteLocation(typed)) {
    throw new OperationError("bad-request", `Save location must be an absolute path: ${typed}`);
  }
  const location = resolve(typed);
  assertAllowedLocation(location, userStateDir());
  return location;
}

function assertAllowedLocation(location: string, state: string): void {
  if (parse(location).root === location) {
    throw new OperationError("bad-request", `Save location must not be a filesystem root: ${location}`);
  }
  if (containsPath(state, location)) {
    throw new OperationError("bad-request", `Save location must not be inside ${state}: ${location}`);
  }
}

function isAbsoluteLocation(path: string): boolean {
  return isAbsolute(path) && (process.platform !== "win32" || /^(?:[a-zA-Z]:[\\/]|[\\/]{2}[^\\/])/.test(path));
}

/**
 * Make `location` ready to receive a Workspace: the folder is created when it
 * is missing (a typed path has no picker to create it first), and refused when
 * it is a file or already holds any file a save location keeps, whatever that
 * file says: it may be another Workspace's, or bytes the user wants back.
 */
export async function prepareLocation({ path: location, verify }: LockedLocation): Promise<void> {
  const state = userStateDir();
  assertAllowedLocation(location, await realpath(state).catch(() => state));
  try {
    await mkdir(location, { recursive: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new OperationError("bad-request", `Save location cannot be created: ${location} (${code ?? "error"})`);
  }
  await verify(true);
  for (const name of LOCATION_FILES) {
    if (await exists(join(location, name))) {
      throw new OperationError(
        "conflict",
        `${join(location, name)} already exists. Pick a folder that holds no Workspace.`,
      );
    }
  }
}

export async function writeDefinition(location: string, definition: WorkspaceDefinition): Promise<void> {
  await atomicReplace(definitionPath(location), `${JSON.stringify(definition, null, 2)}\n`);
}

/**
 * The lock guarding one save location's files. It lives under `~/.codewiki`
 * rather than in the folder, so a move cannot carry a live lock away from
 * later writers and the user's folder never holds a lock directory. Keyed by
 * the folded canonical path, so aliases contend and distinct directories
 * whose paths fold together still serialize safely.
 */
function locationLockDir(location: string): string {
  const key = createHash("sha256").update(pathIdentity(location)).digest("hex");
  return join(userStateLockDir("workspace"), key);
}

export type SaveDirectory = { path: string; device: bigint; inode: bigint };
type ResolvedLocation = { path: string; ancestor: SaveDirectory };

/** Read an existing directory's identity without applying the lock key's case fold. */
export async function readSaveDirectory(location: string): Promise<SaveDirectory> {
  const path = await realpath(location);
  const stats = await stat(path, { bigint: true });
  if (!stats.isDirectory()) throw new Error("Save location is not a folder");
  return { path, device: stats.dev, inode: stats.ino };
}

export function sameSaveDirectory(left: SaveDirectory, right: SaveDirectory): boolean {
  return left.path === right.path && left.device === right.device && left.inode === right.inode;
}

async function resolveLocation(location: string): Promise<ResolvedLocation> {
  try {
    // lstat distinguishes an absent component from a dangling junction or symlink.
    await lstat(location);
  } catch (err) {
    const parent = dirname(location);
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" || parent === location) throw err;
    const resolved = await resolveLocation(parent);
    return { path: join(resolved.path, basename(location)), ancestor: resolved.ancestor };
  }
  const ancestor = await readSaveDirectory(location);
  return { path: ancestor.path, ancestor };
}

async function resolveForWrite(location: string): Promise<ResolvedLocation> {
  try {
    if (isAbsoluteLocation(location)) return await resolveLocation(resolve(location));
    throw new Error("Save location must be absolute");
  } catch (err) {
    throw new OperationError("bad-request", `Save location cannot be resolved: ${location} (${(err as Error).message})`);
  }
}

type LockedLocation = {
  /** The physical path covered by the lease. */
  path: string;
  directory: SaveDirectory | null;
  verify: (mustExist: boolean) => Promise<void>;
  ownsLease: () => Promise<boolean>;
};

/** Run `work` holding every named save location's lock; contention is the caller's `busy`. */
export async function withLocationLocks<T, const Locations extends readonly string[]>(
  locations: Locations,
  work: (locked: { [Index in keyof Locations]: LockedLocation }) => Promise<T>,
): Promise<T> {
  const pinned = await Promise.all(locations.map(async (location): Promise<LockedLocation> => {
    const first = await resolveForWrite(location);
    const existed = first.ancestor.path === first.path;
    return {
      path: first.path,
      directory: existed ? first.ancestor : null,
      ownsLease: () => ownsLocalCrossProcessLock(locationLockDir(first.path)),
      async verify(mustExist) {
        const current = await resolveForWrite(location);
        const exists = current.ancestor.path === current.path;
        if (current.path === first.path && (exists || (!existed && !mustExist))) {
          // A formerly missing child may now exist. Its original parent must still be the one we resolved.
          const ancestor = current.ancestor.path === first.ancestor.path ? current.ancestor
            : await readSaveDirectory(first.ancestor.path).catch(() => null);
          if (ancestor && sameSaveDirectory(first.ancestor, ancestor)) return;
        }
        throw new OperationError("conflict", `The Workspace's save location changed meanwhile: ${location}. Reload and try again.`);
      },
    };
  })) as { [Index in keyof Locations]: LockedLocation };
  const held = await withCrossProcessLocks(
    pinned.map(({ path }) => locationLockDir(path)),
    async () => {
      await Promise.all(pinned.map((location) => location.verify(false)));
      return work(pinned);
    },
    { waitMs: LOCK_WAIT_MS, machineLocal: true },
  );
  if (!held.ok) {
    throw new OperationError("busy", "Another write holds this Workspace's save location. Try again.");
  }
  return held.value;
}
