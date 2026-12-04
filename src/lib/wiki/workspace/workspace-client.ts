/**
 * Browser transport for **Workspaces** (`/api/workspaces`): create,
 * rename, re-member, move and delete a workspace, and search across its members.
 */

import { fetchJson, getJson, postJson, type ActionResult } from "@/lib/http/action-result";
import type { Workspace } from "@/lib/projects/workspaces";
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
