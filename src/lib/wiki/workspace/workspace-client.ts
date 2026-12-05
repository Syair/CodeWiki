/**
 * Browser transport for **Workspaces** (`/api/workspaces`): create,
 * rename, re-member, move and delete a workspace, search across its members,
 * add, edit, remove, approve and reject its **External**s and **Connection**s,
 * approve and reject its cross-member **Hand-over**s, and move the ones the
 * members' own maps still hold into it.
 */

import { fetchJson, getJson, postJson, type ActionResult } from "@/lib/http/action-result";
import type { Workspace } from "@/lib/projects/workspaces";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import type { HandOverMoveResult, MoveBasis } from "./hand-over-move";
import type {
  Connection,
  ConnectionEnd,
  ConnectionVerb,
  CrossMemberHandOver,
  External,
  ExternalKind,
  HandOverEnd,
  WorkspaceMapRevision,
} from "./workspace-map-file";
import type { WorkspaceSearchAnswer } from "./workspace-search";

const WORKSPACES = "/api/workspaces";

/** `members` are source roots of registered projects; `location` is the save location's exact absolute path. */
export function createWorkspace(input: {
  name: string;
  members: string[];
  location: string;
}): Promise<ActionResult<Workspace>> {
  return postJson<Workspace>(WORKSPACES, input);
}

/** `members`, when given, replaces the whole list. */
export function updateWorkspace(input: {
  id: string;
  name?: string;
  members?: string[];
}): Promise<ActionResult<Workspace>> {
  return fetchJson<Workspace>(WORKSPACES, { method: "PATCH", body: input });
}

/** Move the save location to `location`, or give a Workspace from before save locations its first one. */
export function moveWorkspace(input: { id: string; location: string }): Promise<ActionResult<Workspace>> {
  return fetchJson<Workspace>(WORKSPACES, { method: "PATCH", body: input });
}

export function deleteWorkspace(id: string): Promise<ActionResult<unknown>> {
  return fetchJson(WORKSPACES, { method: "DELETE", body: { id } });
}

/** One query against every member; never cached, a member's wiki may have changed. */
export function searchWorkspace(
  id: string,
  query: string,
  signal?: AbortSignal,
): Promise<ActionResult<WorkspaceSearchAnswer>> {
  return getJson<WorkspaceSearchAnswer>(
    `${WORKSPACES}/search?id=${encodeURIComponent(id)}&q=${encodeURIComponent(query)}`,
    signal ? { signal } : {},
  );
}

/** The Externals and Connections after a write, and the revision of the file it left. */
export type WorkspaceMapWritten = {
  externals: External[];
  connections: Connection[];
  handOvers: CrossMemberHandOver[];
  revision: WorkspaceMapRevision;
};

/** The fields a person types for an External; its key is set when it is added and never edited. */
export type ExternalFields = { kind: ExternalKind; name: string; note: string };

const externalsUrl = (id: string) => `${WORKSPACES}/externals?id=${encodeURIComponent(id)}`;

/** Each write names the revision it was built on, and is refused when the file changed since. */
export function addExternal(
  id: string,
  baseRevision: WorkspaceMapRevision,
  external: ExternalFields & { key: string },
): Promise<ActionResult<WorkspaceMapWritten>> {
  return postJson<WorkspaceMapWritten>(externalsUrl(id), { baseRevision, ...external });
}

export function editExternal(
  id: string,
  baseRevision: WorkspaceMapRevision,
  key: string,
  fields: ExternalFields,
): Promise<ActionResult<WorkspaceMapWritten>> {
  return fetchJson<WorkspaceMapWritten>(externalsUrl(id), { method: "PATCH", body: { baseRevision, key, ...fields } });
}

export function removeExternal(
  id: string,
  baseRevision: WorkspaceMapRevision,
  key: string,
): Promise<ActionResult<WorkspaceMapWritten>> {
  return fetchJson<WorkspaceMapWritten>(externalsUrl(id), { method: "DELETE", body: { baseRevision, key } });
}

/**
 * A Connection as a person gives it: its ends, its verb, its note and where
 * its evidence is in a member's code. The app checks the ends and captures
 * the evidence on the write; the id and every capture are CodeWiki's.
 */
export type ConnectionFields = {
  from: ConnectionEnd;
  to: ConnectionEnd;
  verb: ConnectionVerb;
  note: string;
  evidence: { projectId: string; reference: ReferenceAnchor }[];
};

const connectionsUrl = (id: string) => `${WORKSPACES}/connections?id=${encodeURIComponent(id)}`;

export function addConnection(
  id: string,
  baseRevision: WorkspaceMapRevision,
  connection: ConnectionFields,
): Promise<ActionResult<WorkspaceMapWritten>> {
  return postJson<WorkspaceMapWritten>(connectionsUrl(id), { baseRevision, connection });
}

export function editConnection(
  id: string,
  baseRevision: WorkspaceMapRevision,
  connectionId: string,
  connection: ConnectionFields,
): Promise<ActionResult<WorkspaceMapWritten>> {
  return fetchJson<WorkspaceMapWritten>(connectionsUrl(id), { method: "PATCH", body: { baseRevision, connectionId, connection } });
}

/** Capture the Connection's citations again, as they stand in the file at `baseRevision`. */
export function reverifyConnection(
  id: string,
  baseRevision: WorkspaceMapRevision,
  connectionId: string,
): Promise<ActionResult<WorkspaceMapWritten>> {
  return fetchJson<WorkspaceMapWritten>(connectionsUrl(id), { method: "PATCH", body: { baseRevision, connectionId, reverify: true } });
}

export function removeConnection(
  id: string,
  baseRevision: WorkspaceMapRevision,
  connectionId: string,
): Promise<ActionResult<WorkspaceMapWritten>> {
  return fetchJson<WorkspaceMapWritten>(connectionsUrl(id), { method: "DELETE", body: { baseRevision, connectionId } });
}

/** An entry an Agent wrote, marked unverified: an External by its key, a Connection by its id, a Hand-over by its ends. */
export type ReviewedEntry = { key: string } | { connectionId: string } | { from: HandOverEnd; to: HandOverEnd };

/**
 * A person's verdict on an unverified entry. Approving runs the checks an app
 * write runs and drops the mark, or is refused naming what failed; rejecting
 * removes it.
 */
export function reviewEntry(
  id: string,
  baseRevision: WorkspaceMapRevision,
  entry: ReviewedEntry,
  decision: "approve" | "reject",
): Promise<ActionResult<WorkspaceMapWritten>> {
  return postJson<WorkspaceMapWritten>(`${WORKSPACES}/review?id=${encodeURIComponent(id)}`, { baseRevision, decision, ...entry });
}

/**
 * Move the cross-member Hand-overs the members' own maps hold into the
 * Workspace, as the plan read at `basis` showed them. Refused, with nothing
 * written, when anything it was read from changed since.
 */
export function moveHandOversIntoWorkspace(id: string, basis: MoveBasis): Promise<ActionResult<HandOverMoveResult>> {
  return postJson<HandOverMoveResult>(`${WORKSPACES}/hand-overs?id=${encodeURIComponent(id)}`, { basis });
}
