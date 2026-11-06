/**
 * Browser transport for the machine-local project registry (`/api/projects`,
 * ADR-0023): read it, switch the current project, add, remove, and repoint
 * or migrate a project's wiki dir.
 */

import {
  fetchJson,
  getJson,
  postJson,
  type ActionResult,
} from "@/lib/http/action-result";
import type { Project } from "./registry";

/**
 * The GET /api/projects response enriches each project (ADR-0023) with its
 * resolved wiki dir and whether that dir has content (drives the Migrate
 * button's enabled state).
 */
export type EnrichedProject = Project & {
  effectiveWikiDir?: string;
  wikiHasContent?: boolean;
};
export type EnrichedRegistry = {
  projects: EnrichedProject[];
  currentPath: string | null;
};

const PROJECTS = "/api/projects";

export function readProjects(): Promise<ActionResult<EnrichedRegistry>> {
  return getJson<EnrichedRegistry>(PROJECTS);
}

export function switchProject(path: string): Promise<ActionResult<unknown>> {
  return postJson(`${PROJECTS}/current`, { path });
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
