/**
 * Browser transport for the machine-local project registry (`/api/projects`):
 * read it, switch the current project, add, remove, and repoint
 * or migrate a project's wiki dir.
 */

import {
  fetchJson,
  getJson,
  postJson,
  type ActionResult,
} from "@/lib/http/action-result";
import type { EnrichedRegistry, Project } from "./registry";

const PROJECTS = "/api/projects";

export function readProjects(): Promise<ActionResult<EnrichedRegistry>> {
  return getJson<EnrichedRegistry>(PROJECTS);
}

export function switchProject(path: string): Promise<ActionResult<unknown>> {
  return postJson(`${PROJECTS}/current`, { path, requireOwnCheckout: true });
}

/**
 * Answer "which checkout" for a Project id that several registered projects
 * hold: links to `projectId` open the project at `path` on this machine.
 */
export function bindProjectCheckout(input: {
  projectId: string;
  path: string;
  expectedPath: string | null;
}): Promise<ActionResult<unknown>> {
  return postJson(`${PROJECTS}/binding`, input);
}

/** Give the registered project at `path` a Project id, if its wiki has none. */
export function createProjectId(path: string): Promise<ActionResult<{ projectId: string }>> {
  return postJson<{ projectId: string }>(`${PROJECTS}/id`, { path });
}

export function addProject(input: {
  path: string;
  outputPath?: string;
}): Promise<ActionResult<Project>> {
  return postJson<Project>(PROJECTS, input);
}

export function removeProject(path: string): Promise<ActionResult<unknown>> {
  return fetchJson(PROJECTS, { method: "DELETE", body: { path } });
}

/** `edit` repoints the registry only; `migrate` moves the wiki first. */
export function setProjectOutput(input: {
  path: string;
  op: "edit" | "migrate";
  outputPath: string | null;
}): Promise<ActionResult<unknown>> {
  return fetchJson(PROJECTS, { method: "PATCH", body: input });
}
