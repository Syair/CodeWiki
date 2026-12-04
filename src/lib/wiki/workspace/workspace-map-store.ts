/**
 * The store of `workspace-map.json`, the file in a **Workspace save location**
 * that holds the Workspace's **External**s (`workspace-map-file.ts` is its
 * format). App only, like everything that reads the registry: the app reaches
 * the file through the Workspace's stored path.
 *
 * Reading never writes. A missing file is "no Externals yet"; a corrupt one,
 * one of a version this build does not read and one that cannot be read are
 * each reported with its path, and no write lands on them. A write holds the
 * Workspace's save-location lock, re-reads the file under it, refuses when its
 * bytes are not the revision the change was built on (as the Map integrator's
 * revision guard does), and replaces the file atomically.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { OperationError } from "@/lib/outcome";
import { WORKSPACE_MAP_FILE } from "@/lib/projects/workspace-location";
import { withWorkspaceLocation } from "@/lib/projects/workspaces";
import {
  EMPTY_WORKSPACE_MAP,
  ExternalSchema,
  MAX_EXTERNALS,
  NO_WORKSPACE_MAP,
  parseWorkspaceMap,
  serializeWorkspaceMap,
  type External,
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

/** The Externals as the reader shows them, or why there are none to show. */
export type ExternalsState =
  | { status: "ok"; externals: External[]; revision: WorkspaceMapRevision }
  /** A Workspace from before save locations: it has no folder to hold the file yet. */
  | { status: "no-location"; message: string }
  /** The file is there and cannot be used; it is kept as it is. */
  | { status: "unavailable"; path: string; message: string };

/** One change a person makes to the Externals, built on the revision they read. */
export type ExternalChange =
  | { op: "add"; external: { key: string; kind: string; name: string; note?: string } }
  /** The key is never edited: a Connection names the External by it. */
  | { op: "edit"; key: string; kind: string; name: string; note?: string }
  | { op: "remove"; key: string };

export const workspaceMapPath = (location: string): string => join(location, WORKSPACE_MAP_FILE);

/** The revision of a `workspace-map.json` with exactly this text. */
export function workspaceMapRevision(source: string): WorkspaceMapRevision {
  return `sha256:${createHash("sha256").update(source, "utf8").digest("hex").slice(0, 32)}`;
}

export async function readWorkspaceMapFile(location: string): Promise<WorkspaceMapLoad> {
  const path = workspaceMapPath(location);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { path, status: "missing" };
    return { path, status: "unreadable", reason: code ?? (err as Error).message };
  }
  const parsed = parseWorkspaceMap(text);
  return parsed.status === "ok" ? { path, ...parsed, revision: workspaceMapRevision(text) } : { path, ...parsed };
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

const NO_LOCATION =
  "This Workspace has no save location yet, so it has no workspace-map.json to hold Externals. Pick a folder for it first.";

/** The Externals of a Workspace saved at `location`; null for one not yet moved over. Never throws for the file's fault. */
export async function readExternals(location: string | null): Promise<ExternalsState> {
  if (location === null) return { status: "no-location", message: NO_LOCATION };
  const load = await readWorkspaceMapFile(location);
  if (load.status === "ok") return { status: "ok", externals: load.file.externals, revision: load.revision };
  if (load.status === "missing") return { status: "ok", externals: [], revision: NO_WORKSPACE_MAP };
  return { status: "unavailable", path: load.path, message: workspaceMapProblem(load)! };
}

/** An External as a person typed it: trimmed, then held to the file's own rules. */
function cleanExternal(input: { key: string; kind: string; name: string; note?: string }): External {
  const parsed = ExternalSchema.safeParse({
    key: input.key.trim(),
    kind: input.kind,
    name: input.name.trim(),
    note: (input.note ?? "").trim(),
  });
  if (!parsed.success) throw new OperationError("bad-request", parsed.error.issues[0]!.message);
  return parsed.data;
}

function requireExternal(file: WorkspaceMapFile, key: string): number {
  const index = file.externals.findIndex((external) => external.key === key);
  if (index < 0) {
    throw new OperationError("not-found", `No External has the key ${key} in this Workspace now. Reload to see the current Externals.`);
  }
  return index;
}

function applyChange(file: WorkspaceMapFile, change: ExternalChange): WorkspaceMapFile {
  const externals = [...file.externals];
  if (change.op === "add") {
    const external = cleanExternal(change.external);
    const taken = externals.find((existing) => existing.key === external.key);
    if (taken) {
      throw new OperationError(
        "conflict",
        `This Workspace already has an External with the key ${external.key} (${taken.name}). A key names one External; pick another.`,
      );
    }
    if (externals.length >= MAX_EXTERNALS) {
      throw new OperationError("bad-request", `A Workspace holds at most ${MAX_EXTERNALS} Externals.`);
    }
    externals.push(external);
  } else if (change.op === "edit") {
    const index = requireExternal(file, change.key);
    externals[index] = cleanExternal(change);
  } else {
    externals.splice(requireExternal(file, change.key), 1);
  }
  return { ...file, externals };
}

/**
 * Apply one change to the Externals of the Workspace `id`, built on the file
 * at `baseRevision` ({@link NO_WORKSPACE_MAP} when there was none). Refused,
 * with nothing written, when the file is not one this version can write, or
 * when it changed since that revision: nothing is merged.
 */
export async function changeExternals(
  id: string,
  baseRevision: WorkspaceMapRevision,
  change: ExternalChange,
): Promise<{ externals: External[]; revision: WorkspaceMapRevision }> {
  return withWorkspaceLocation(id, async (location) => {
    const load = await readWorkspaceMapFile(location);
    const problem = workspaceMapProblem(load);
    if (problem !== null) throw new OperationError("conflict", `${problem} Nothing was written.`);
    const found = load.status === "ok" ? load.revision : NO_WORKSPACE_MAP;
    if (found !== baseRevision) {
      throw new OperationError(
        "conflict",
        found === NO_WORKSPACE_MAP
          ? `${load.path} is gone since this change was made. Nothing was written; reload to see the current Externals.`
          : `${load.path} changed since this change was made. Nothing was written and nothing was merged; reload to see the current Externals.`,
      );
    }
    const next = applyChange(load.status === "ok" ? load.file : EMPTY_WORKSPACE_MAP, change);
    const text = serializeWorkspaceMap(next);
    await atomicReplace(load.path, text);
    return { externals: next.externals, revision: workspaceMapRevision(text) };
  });
}
