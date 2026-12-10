/**
 * The sites of the derived **API call** requests a `calls` **Connection**
 * could cover (`call-folds.ts`), anchored as the relationship evidence
 * anchors a request and a route (COD-293, `relationship-attribution.ts`):
 * the declaration enclosing each, else its lines, and a route's
 * registration lines when they lie outside its handler. A Connection
 * approved from Discovery cites exactly these.
 *
 * The map's calls come from the text reader (`api-calls.ts`), which knows a
 * request by its file and line only, so each is matched to the syntax
 * reader's reading of the same file: the one request (or route) on that
 * line with the same method and path. None, or more than one, leaves the
 * request without sites, and so unfolded: a request written across lines
 * or two on one line stay derived arrows rather than be guessed onto a
 * Connection. Only a file a Fresh, approved Connection between the call's
 * two Features cites by its exact path is read, so a map with no such
 * Connection reads nothing more. Reads, never writes. App only.
 */

import { mapBounded } from "@/lib/util/async";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import type { ApiCallEvidence } from "./api-calls";
import { canFold, evidencePath, type ObservationSites, type SiteReader } from "./call-folds";
import { readSourceSurface, type HttpCall, type HttpRoute, type SourceSurface } from "./http-routes";
import { locateRelationshipSource } from "./relationship-attribution";
import type { WorkspaceCall, WorkspaceConnection, WorkspaceMapModel } from "./workspace-map";

/** Files read at once: each is one bounded read and one parse. */
const READS_AT_ONCE = 4;

const along = (connection: WorkspaceConnection, call: WorkspaceCall) =>
  connection.from.kind === "feature" &&
  connection.to.kind === "feature" &&
  connection.from.feature.projectId === call.from.projectId &&
  connection.from.feature.featureId === call.from.featureId &&
  connection.to.feature.projectId === call.to.projectId &&
  connection.to.feature.featureId === call.to.featureId;

/** The Reference COD-293 anchors `site` at in its file. */
function anchorOf(file: string, surface: SourceSurface, site: HttpCall | HttpRoute): ReferenceAnchor | null {
  return locateRelationshipSource(file, surface.text, [site], [], surface.symbols).get(site.offset ?? site.line)?.anchor ?? null;
}

function requestSites(surface: SourceSurface, call: HttpCall): ReferenceAnchor[] | null {
  const same = surface.calls.filter(
    (each) =>
      each.line === call.line && each.method === call.method && each.path === call.path && each.absolute === call.absolute && !each.pathResolution,
  );
  if (same.length !== 1) return null;
  const anchor = anchorOf(call.file, surface, same[0]!);
  return anchor && [anchor];
}

function routeSites(surface: SourceSurface, route: HttpRoute): ReferenceAnchor[] | null {
  const same = surface.routes.filter((each) => each.line === route.line && each.method === route.method && each.path === route.path);
  if (same.length !== 1) return null;
  const found = same[0]!;
  const anchor = anchorOf(route.file, surface, found);
  if (!anchor) return null;
  // As Discovery's approval cites a FastAPI route: its handler, and the decorator that registers it.
  return found.excerptLines ? [anchor, { kind: "lines", path: route.file, lines: found.excerptLines }] : [anchor];
}

/**
 * The sites of every request of `model`'s calls that a Connection able to
 * fold could cover, read off the members' checkouts now.
 */
export async function readCallSites(model: WorkspaceMapModel): Promise<SiteReader> {
  const eligible = model.connections.filter(canFold);
  if (eligible.length === 0) return () => null;
  const cwdOf = new Map<string, string>();
  for (const drawn of model.drawn) {
    const cwd = model.members.find((member) => member.identity === drawn.identity)?.cwd;
    if (cwd) cwdOf.set(drawn.projectId, cwd);
  }

  type Wanted = { call: WorkspaceCall; evidence: ApiCallEvidence };
  const wanted: Wanted[] = [];
  const files = new Map<string, { cwd: string; file: string }>();
  const fileKey = (projectId: string, file: string) => JSON.stringify([projectId, file]);
  for (const call of model.calls) {
    const connections = eligible.filter((connection) => along(connection, call));
    if (connections.length === 0) continue;
    // A file no such Connection cites by this exact path cannot hold a covered site.
    const cited = (projectId: string, file: string) =>
      connections.some(({ connection }) =>
        connection.evidence.some((entry) => entry.projectId === projectId && evidencePath(entry.reference.path) === file),
      );
    const [fromCwd, toCwd] = [cwdOf.get(call.from.projectId), cwdOf.get(call.to.projectId)];
    if (!fromCwd || !toCwd) continue;
    for (const evidence of call.evidence) {
      if (!cited(call.from.projectId, evidence.call.file) || !cited(call.to.projectId, evidence.route.file)) continue;
      wanted.push({ call, evidence });
      files.set(fileKey(call.from.projectId, evidence.call.file), { cwd: fromCwd, file: evidence.call.file });
      files.set(fileKey(call.to.projectId, evidence.route.file), { cwd: toCwd, file: evidence.route.file });
    }
  }
  if (wanted.length === 0) return () => null;

  const keys = [...files.keys()];
  const read = await mapBounded(keys, READS_AT_ONCE, (key) => readSourceSurface(files.get(key)!.cwd, files.get(key)!.file));
  const surfaces = new Map(keys.map((key, index) => [key, read[index] ?? null]));
  const sites = new Map<ApiCallEvidence, ObservationSites | null>();
  for (const { call, evidence } of wanted) {
    if (sites.has(evidence)) continue;
    const callSurface = surfaces.get(fileKey(call.from.projectId, evidence.call.file));
    const routeSurface = surfaces.get(fileKey(call.to.projectId, evidence.route.file));
    const request = callSurface ? requestSites(callSurface, evidence.call) : null;
    const route = routeSurface ? routeSites(routeSurface, evidence.route) : null;
    sites.set(evidence, request && route ? { request, route } : null);
  }
  return (evidence) => sites.get(evidence) ?? null;
}
