/**
 * **Workspaces** (ADR-0071): named groups of registered projects, stored at
 * `~/.codewiki/workspaces.json` beside the registry. Machine-local and
 * per-user like the registry, and never part of any wiki dir.
 *
 * A workspace holds a name and a member list, nothing derived. A member is
 * the registry's canonical project identity, the key `project-state.ts` uses,
 * so every spelling of one directory names one member. Membership is not
 * edited when a project leaves the registry: the member then resolves to no
 * project, and the reader shows that as a gap rather than a shorter list.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { withCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { OperationError } from "@/lib/outcome";
import { userStateDir, userStateLockDir } from "@/lib/util/user-state";
import { getProjectByPath, loadRegistry, type Project } from "./registry";

export type Workspace = {
  /** Opaque and stable: a rename keeps every link to the workspace working. */
  id: string;
  name: string;
  /** Canonical project identities, in the order the user listed them. */
  members: string[];
  /** ISO-8601 timestamp when this workspace was created. */
  createdAt: string;
};

type WorkspacesFile = { version: 1; workspaces: Workspace[] };

/** A member as the registry resolves it now; `project` is null once it is no longer registered. */
export type ResolvedMember = { identity: string; project: Project | null };

/** Longest name stored: it is a label in a selector, not a description. */
export const MAX_WORKSPACE_NAME_CHARS = 80;
/**
 * Most members one workspace holds. Workspace search reads every member on
 * every query (ADR-0071), so the bound keeps one query's cost finite.
 */
export const MAX_WORKSPACE_MEMBERS = 12;

const filePath = (): string => join(userStateDir(), "workspaces.json");
const lockDir = (): string => userStateLockDir("workspaces");

function isWorkspace(value: unknown): value is Workspace {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Partial<Workspace>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.name === "string" &&
    typeof candidate.createdAt === "string" &&
    Array.isArray(candidate.members) &&
    candidate.members.every((member) => typeof member === "string")
  );
}

async function readFileState(): Promise<WorkspacesFile> {
  let text: string;
  try {
    text = await readFile(filePath(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, workspaces: [] };
    throw err;
  }
  try {
    const parsed = JSON.parse(text) as Partial<WorkspacesFile>;
    if (parsed.version !== 1 || !Array.isArray(parsed.workspaces)) {
      throw new Error("not a workspaces file");
    }
    // One malformed entry must not take the others with it.
    return { version: 1, workspaces: parsed.workspaces.filter(isWorkspace) };
  } catch {
    // Same rule as the registry: an unreadable file must not fail the view,
    // and the user's bytes are kept beside it rather than lost to the next
    // write.
    const path = filePath();
    await rename(path, `${path}.corrupt-${Date.now()}`).catch(() => {});
    console.warn(`codewiki: ${path} was not readable; backed it up and started fresh`);
    return { version: 1, workspaces: [] };
  }
}

/** Read-modify-write under one lock, so two overlapping edits compose. */
async function mutate<T>(change: (state: WorkspacesFile) => T | Promise<T>): Promise<T> {
  return withCrossProcessLock(lockDir(), async () => {
    const state = await readFileState();
    const result = await change(state);
    await mkdir(userStateDir(), { recursive: true });
    await atomicReplace(filePath(), JSON.stringify(state, null, 2));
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

function requireWorkspace(state: WorkspacesFile, id: string): Workspace {
  const found = state.workspaces.find((workspace) => workspace.id === id);
  if (!found) throw new OperationError("not-found", `Workspace not found: ${id}`);
  return found;
}

export async function listWorkspaces(): Promise<Workspace[]> {
  return (await readFileState()).workspaces;
}

export async function getWorkspace(id: string): Promise<Workspace | null> {
  return (await listWorkspaces()).find((workspace) => workspace.id === id) ?? null;
}

/** Create a workspace over registered projects, named by their source roots. */
export async function createWorkspace(input: {
  name: string;
  members: readonly string[];
}): Promise<Workspace> {
  const name = cleanName(input.name);
  const members = await memberIdentities(input.members);
  return mutate((state) => {
    const workspace: Workspace = {
      id: randomUUID(),
      name,
      members,
      createdAt: new Date().toISOString(),
    };
    state.workspaces.push(workspace);
    return workspace;
  });
}

/**
 * Rename a workspace, replace its member list, or both. `members` are source
 * roots of registered projects and replace the whole list, so a member that
 * is no longer registered leaves the workspace by being left out.
 */
export async function updateWorkspace(
  id: string,
  change: { name?: string; members?: readonly string[] },
): Promise<Workspace> {
  const name = change.name === undefined ? undefined : cleanName(change.name);
  const members = change.members === undefined ? undefined : await memberIdentities(change.members);
  return mutate((state) => {
    const workspace = requireWorkspace(state, id);
    if (name !== undefined) workspace.name = name;
    if (members !== undefined) workspace.members = members;
    return workspace;
  });
}

/** Delete a workspace. Its members, their projects and their wikis are untouched. */
export async function deleteWorkspace(id: string): Promise<void> {
  await mutate((state) => {
    state.workspaces = state.workspaces.filter((workspace) => workspace.id !== id);
  });
}

/**
 * Each member against the registry as it is now, in the workspace's order,
 * from one registry read so every member is judged on one snapshot.
 */
export async function resolveWorkspaceMembers(workspace: Workspace): Promise<ResolvedMember[]> {
  const { projects } = await loadRegistry();
  return workspace.members.map((identity) => ({
    identity,
    project: projects.find((project) => project.canonicalPath === identity) ?? null,
  }));
}
