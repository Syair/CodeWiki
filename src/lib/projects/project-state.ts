/**
 * Machine-local, per-user state a feature keeps about one registered project
 * (`~/.codewiki/project-state.json`): personal Planning decisions,
 * the consolidation marker. Like the registry it is never part of
 * any wiki, so relocating a wiki dir never touches it; unlike the
 * registry it knows nothing of what it stores. Each feature names its slot
 * and validates what it reads back, so the registry keeps only project
 * identity and no stored shape here depends on a feature's types.
 *
 * Entries are keyed by the registry's canonical project identity, so every
 * spelling of one directory reads and writes one entry, and a project must be
 * registered to have any. A slot is replaced, never deleted: a feature that
 * clears its state writes an empty value, which is what keeps the registry's
 * legacy copy (below) from reading as live again.
 *
 * Older registries stored these values on the project record itself. A slot
 * with no entry yet reads that legacy value, migrates it here, and drops it
 * from the record; a failed migration still answers from the legacy value.
 */

import { mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { withCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { OperationError } from "@/lib/outcome";
import { userStateDir, userStateLockDir } from "@/lib/util/user-state";
import {
  dropLegacyProjectFields,
  getProjectByPath,
  readLegacyProjectFields,
  type LegacyProjectFields,
  type Project,
} from "./registry";

type ProjectStateFile = {
  version: 1;
  /** Canonical project identity → slot name → that feature's value. */
  projects: Record<string, Record<string, unknown>>;
};

/**
 * One feature's slot. `parse` turns whatever is on disk (a value this
 * feature wrote, possibly by an older version) into its value, or `undefined`
 * when it is not one; `legacy.read` does the same for the fields an older
 * registry record carried.
 */
export type ProjectStateSlot<T> = {
  name: string;
  parse: (raw: unknown) => T | undefined;
  legacy?: {
    fields: readonly (keyof LegacyProjectFields)[];
    read: (fields: LegacyProjectFields) => T | undefined;
  };
};

const stateDir = (): string => userStateDir();
const statePath = (): string => join(stateDir(), "project-state.json");
const stateLockDir = (): string => userStateLockDir("project-state");

async function readStateFile(readOnly?: { readText: (path: string) => Promise<string> }): Promise<ProjectStateFile> {
  let text: string;
  try {
    text = await (readOnly ? readOnly.readText(statePath()) : readFile(statePath(), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, projects: {} };
    throw err;
  }
  try {
    const parsed = JSON.parse(text) as Partial<ProjectStateFile>;
    if (parsed.version === 1 && parsed.projects && typeof parsed.projects === "object" && !Array.isArray(parsed.projects)) {
      return { version: 1, projects: parsed.projects };
    }
    throw new Error("not a project-state file");
  } catch {
    if (readOnly) throw new OperationError("conflict", "Project state cannot be read.");
    // Same rule as the registry: an unreadable file must not fail every
    // request, and the user's bytes are kept beside it rather than lost to
    // the next write.
    const path = statePath();
    await rename(path, `${path}.corrupt-${Date.now()}`).catch(() => {});
    console.warn(`codewiki: ${path} was not readable; backed it up and started fresh`);
    return { version: 1, projects: {} };
  }
}

/** A read-only snapshot of one slot for already resolved registrations. */
export async function readProjectStateSnapshot<T>(
  slot: ProjectStateSlot<T>,
  readText: (path: string) => Promise<string>,
): Promise<(project: Project) => T | undefined> {
  const state = await readStateFile({ readText });
  return (project) => project.canonicalPath
    ? parsedSlot(state, project.canonicalPath, slot).value
    : undefined;
}

/** Hold the same lease as a binding change until the dependent operation commits. */
export async function withProjectStateSnapshot<T, Result>(
  slot: ProjectStateSlot<T> & { legacy?: never },
  work: (read: (project: Project) => T | undefined) => Promise<Result>,
): Promise<Result> {
  return withCrossProcessLock(stateLockDir(), async () =>
    work(await readProjectStateSnapshot(slot, path => readFile(path, "utf8"))));
}

async function registered(path: string): Promise<Project & { canonicalPath: string }> {
  const project = await getProjectByPath(path);
  if (!project?.canonicalPath) throw new OperationError("not-found", `Project not registered: ${path}`);
  return project as Project & { canonicalPath: string };
}

function parsedSlot<T>(
  state: ProjectStateFile,
  identity: string,
  slot: ProjectStateSlot<T>,
): { present: boolean; value: T | undefined } {
  const entry = state.projects[identity];
  if (!entry || !Object.hasOwn(entry, slot.name)) return { present: false, value: undefined };
  return { present: true, value: slot.parse(entry[slot.name]) };
}

/**
 * The slot's value for `path`'s project, migrating a legacy registry value on
 * first read. `undefined` when the project has none (or is not registered).
 */
export async function readProjectState<T>(
  path: string,
  slot: ProjectStateSlot<T>,
): Promise<T | undefined> {
  const project = await getProjectByPath(path);
  if (!project?.canonicalPath) return undefined;
  const stored = parsedSlot(await readStateFile(), project.canonicalPath, slot);
  if (stored.present || !slot.legacy) return stored.value;
  const legacy = slot.legacy.read(await readLegacyProjectFields(project.path));
  if (legacy === undefined) return undefined;
  try {
    return await updateProjectState(project.path, slot, (current) => current ?? legacy);
  } catch (error) {
    console.warn(`codewiki: could not migrate ${slot.name} out of the registry:`, error);
    return legacy;
  }
}

/**
 * Replace the slot's value for `path`'s project with `update(current)`, where
 * `current` already includes a not-yet-migrated legacy value. Throws if the
 * project is not registered. Read-modify-write under one lock, so two
 * overlapping updates compose instead of the second discarding the first.
 */
export async function updateProjectState<T>(
  path: string,
  slot: ProjectStateSlot<T>,
  update: (current: T | undefined) => T,
): Promise<T> {
  return withCrossProcessLock(stateLockDir(), async () => {
    const project = await registered(path);
    const identity = project.canonicalPath;
    const state = await readStateFile();
    const stored = parsedSlot(state, identity, slot);
    const current =
      stored.present || !slot.legacy
        ? stored.value
        : slot.legacy.read(await readLegacyProjectFields(project.path));
    const next = update(current);
    state.projects[identity] = { ...state.projects[identity], [slot.name]: next };
    await mkdir(stateDir(), { recursive: true });
    await atomicReplace(statePath(), JSON.stringify(state, null, 2));
    // Only now that the value lives here may the record lose its copy; a
    // crash in between leaves both, and the slot here wins.
    if (slot.legacy) await dropLegacyProjectFields(project.path, slot.legacy.fields);
    return next;
  });
}

/** Publish one non-legacy slot for several registered checkouts in one
 * replacement. Resolve the group and read the previous choices under the
 * same lock so a queued confirmation uses the latest set of holders. */
export async function updateProjectStateGroup<T, Result>(
  slot: ProjectStateSlot<T> & { legacy?: never },
  update: (read: (project: Project) => T | undefined) => Promise<{
    changes: ReadonlyMap<Project, T>;
    result: Result;
  }>,
): Promise<Result> {
  return withCrossProcessLock(stateLockDir(), async () => {
    const state = await readStateFile({ readText: path => readFile(path, "utf8") });
    const { changes, result } = await update(project => project.canonicalPath
      ? parsedSlot(state, project.canonicalPath, slot).value
      : undefined);
    for (const [project, value] of changes) {
      const { canonicalPath } = await registered(project.path);
      if (canonicalPath !== project.canonicalPath) {
        throw new OperationError("conflict", "The project registration changed. Reload and review the choice again.");
      }
      state.projects[canonicalPath] = { ...state.projects[canonicalPath], [slot.name]: value };
    }
    await mkdir(stateDir(), { recursive: true });
    await atomicReplace(statePath(), JSON.stringify(state, null, 2));
    return result;
  });
}
