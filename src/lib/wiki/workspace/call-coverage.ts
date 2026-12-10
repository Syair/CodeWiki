/**
 * The sites of the derived **API call** requests a `calls` **Connection**
 * could cover (`call-folds.ts`), anchored as the relationship evidence
 * anchors a request and a route (COD-293, `relationship-attribution.ts`):
 * the declaration enclosing each, else its lines, and a route's
 * registration lines when they lie outside its handler. A Connection
 * approved from Discovery cites exactly these.
 *
 * Every doubt leaves a request without sites, and so unfolded:
 *
 * - The text is the very text the Connection's verdict was judged on: the
 *   judge reads each checkout's cited files through a {@link JudgedFiles}
 *   (`connection-drift.ts`), bounded and contained, and a file it read
 *   there exactly once is the one text every verdict on that file in that
 *   checkout was judged on. A file it did not read there, read twice (the
 *   cache let it go and read it again, so two verdicts may rest on two
 *   texts), or read as anything but text sites nothing; so a save between
 *   judging and anchoring cannot fold over changed code.
 * - That text is byte for byte the file the map's API calls were read from:
 *   its fingerprint equals the one the text reader took of the file, for
 *   the calling file and the route's alike, or nothing in it is sited. A
 *   file that changed between the two reads, even back to code a capture
 *   matches, sites nothing.
 * - A Project id two members hold sites nothing: which checkout the verdict
 *   and the sites were read in would be a guess.
 * - The map's calls come from the text reader (`api-calls.ts`). Each is
 *   matched to the syntax reader's site at the same exact offset, one to
 *   one, after the text reader finds it unchanged in the judged text; a
 *   site either reader has no exact offset for, or reads otherwise, sites
 *   nothing.
 * - The anchors must identify that one site: no other request (or route)
 *   either reader sees may lie in what they cite, such as a second request
 *   in the same function, a second path on its line, or a commented-out
 *   lookalike only the text reader sees.
 *
 * Only a file a Fresh, approved Connection between the call's two Features
 * cites by its exact path is looked at, so a map with no such Connection
 * reads nothing more. Reads, never writes. App only.
 */

import { sourceFingerprint } from "@/lib/code/hash";
import { MAX_FILE_CACHE_ENTRIES, type ProjectFile } from "@/lib/code/read-source";
import { selectDeclaration } from "@/lib/code/symbol-index";
import { LruMap } from "@/lib/util/memo";
import { mapBounded } from "@/lib/util/async";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import type { ApiCallEvidence } from "./api-calls";
import { canFold, evidencePath, type ObservationSites, type SiteReader } from "./call-folds";
import { readSourceSurface, type HttpCall, type HttpRoute, type SourceSurface } from "./http-routes";
import { locateRelationshipSource } from "./relationship-attribution";
import type { WorkspaceCall, WorkspaceConnection, WorkspaceMapModel } from "./workspace-map";

/**
 * A Drift file cache that counts how often each file was read into it. Bounded
 * as every judge's cache is, so a file it lets go and reads again counts twice.
 */
export class JudgedFiles extends LruMap<string, Promise<ProjectFile>> {
  readonly reads = new Map<string, number>();

  constructor() {
    super(MAX_FILE_CACHE_ENTRIES);
  }

  override set(key: string, value: Promise<ProjectFile>): this {
    this.reads.set(key, (this.reads.get(key) ?? 0) + 1);
    return super.set(key, value);
  }
}

/** The cache a checkout's cited files were judged through, by source root; absent when none was judged there. */
export type JudgedSnapshots = (cwd: string) => JudgedFiles | undefined;

/** The fingerprint of each file the map's text reader read, by member identity and the file as it names it. */
export type ScannedFingerprints = (identity: string) => ReadonlyMap<string, string> | undefined;

/** Files parsed at once: each is one parse of text already read. */
const PARSES_AT_ONCE = 4;

const along = (connection: WorkspaceConnection, call: WorkspaceCall) =>
  connection.from.kind === "feature" &&
  connection.to.kind === "feature" &&
  connection.from.feature.projectId === call.from.projectId &&
  connection.from.feature.featureId === call.from.featureId &&
  connection.to.feature.projectId === call.to.projectId &&
  connection.to.feature.featureId === call.to.featureId;

/** Where an observation sits: its exact offset (the handler's, for a route registered outside it) and its lines. */
type Place = { offset?: number; line: number; endLine?: number };

const placeOf = (site: HttpCall | HttpRoute): Place => ({
  offset: ("handlerOffset" in site ? site.handlerOffset : undefined) ?? site.offset,
  line: site.line,
  endLine: site.endLine,
});

/**
 * Whether `anchor` cites code at `place`: inside the declaration a symbol
 * names, on a line a range names. Null when that cannot be told: a symbol
 * that does not resolve to one declaration with exact positions.
 */
function cites(anchor: ReferenceAnchor, surface: SourceSurface, place: Place): boolean | null {
  if (anchor.kind === "file") return true;
  if (anchor.kind === "lines") {
    const [start, end] = anchor.lines;
    return place.line <= end && (place.endLine ?? place.line) >= start;
  }
  const declaration = selectDeclaration(surface.symbols, anchor.symbol);
  if (!declaration || declaration.ambiguous || !declaration.span) return null;
  return place.offset !== undefined && declaration.span.start <= place.offset && place.offset < declaration.span.end;
}

/** The Reference COD-293 anchors `site` at in its file. */
function anchorOf(file: string, surface: SourceSurface, site: HttpCall | HttpRoute): ReferenceAnchor | null {
  return locateRelationshipSource(file, surface.text, [site], [], surface.symbols).get(site.offset ?? site.line)?.anchor ?? null;
}

/**
 * The exact offset both readers place a site at: where a request or a
 * registration starts, and where a Next.js method's exported name ends,
 * since the syntax reader starts that one at its declaration and the text
 * reader at `export`. Undefined when a reader has none, which sites nothing.
 */
const spot = (site: HttpCall | HttpRoute): number | undefined =>
  "framework" in site && site.framework === "next-app" && site.method !== null ? site.endOffset : site.offset;

const sameCall = (a: HttpCall, b: HttpCall) => a.method === b.method && a.path === b.path && a.absolute === b.absolute;
const sameRoute = (a: HttpRoute, b: HttpRoute) => a.method === b.method && a.path === b.path;

/**
 * The anchors of `seen`, an observation of the map's text reader, in the
 * judged `surface`, or null when they do not identify it alone.
 */
function sitesOf<T extends HttpCall | HttpRoute>(
  seen: T,
  surface: SourceSurface,
  readings: { legacy: readonly T[]; syntax: readonly T[] },
  same: (a: T, b: T) => boolean,
  anchorsOf: (site: T) => ReferenceAnchor[] | null,
): ReferenceAnchor[] | null {
  const at = spot(seen);
  if (at === undefined) return null;
  // The text reader reads it at the same place in the judged text, unchanged since the map read it.
  const again = readings.legacy.filter((each) => spot(each) === at);
  if (again.length !== 1 || again[0]!.line !== seen.line || !same(again[0]!, seen)) return null;
  // One to one with the syntax reader, at the same exact offset.
  const partner = readings.syntax.filter((each) => spot(each) === at);
  if (partner.length !== 1 || partner[0]!.line !== seen.line || !same(partner[0]!, seen)) return null;
  if ("pathResolution" in partner[0]! && partner[0].pathResolution) return null;
  const anchors = anchorsOf(partner[0]!);
  if (!anchors || anchors.length === 0) return null;

  // Every syntax site the anchors cite together is this one.
  for (const site of readings.syntax) {
    const cited = anchors.map((anchor) => cites(anchor, surface, placeOf(site)));
    if (cited.includes(null)) return null;
    if (site !== partner[0] && cited.every(Boolean)) return null;
  }
  if (anchors.some((anchor) => cites(anchor, surface, placeOf(partner[0]!)) !== true)) return null;
  // And no site only the text reader sees, a lookalike in a comment or a string, lies in any of them.
  const synced = new Set(readings.syntax.map(spot));
  for (const site of readings.legacy) {
    if (spot(site) !== undefined && synced.has(spot(site))) continue;
    if (anchors.some((anchor) => cites(anchor, surface, { offset: site.offset, line: site.line }) !== false)) return null;
  }
  return anchors;
}

function requestSites(file: string, surface: SourceSurface, call: HttpCall): ReferenceAnchor[] | null {
  return sitesOf(call, surface, { legacy: surface.legacy.calls, syntax: surface.calls }, sameCall, (site) => {
    const anchor = anchorOf(file, surface, site);
    return anchor && [anchor];
  });
}

function routeSites(file: string, surface: SourceSurface, route: HttpRoute): ReferenceAnchor[] | null {
  return sitesOf(route, surface, { legacy: surface.legacy.routes, syntax: surface.routes }, sameRoute, (site) => {
    const anchor = anchorOf(file, surface, site);
    if (!anchor) return null;
    // As Discovery's approval cites a FastAPI route: its handler, and the decorator that registers it.
    return site.excerptLines ? [anchor, { kind: "lines", path: file, lines: site.excerptLines }] : [anchor];
  });
}

/**
 * The sites of every request of `model`'s calls that a Connection able to
 * fold could cover, read off the text `snapshots` judged.
 */
export async function readCallSites(
  model: WorkspaceMapModel,
  snapshots: JudgedSnapshots,
  scanned: ScannedFingerprints,
): Promise<SiteReader> {
  const eligible = model.connections.filter(canFold);
  if (eligible.length === 0) return () => null;
  const holders = new Map<string, number>();
  for (const { projectId } of model.members) if (projectId) holders.set(projectId, (holders.get(projectId) ?? 0) + 1);
  const cwdOf = new Map<string, string>();
  const identityOf = new Map<string, string>();
  for (const drawn of model.drawn) {
    if (holders.get(drawn.projectId) !== 1) continue;
    const cwd = model.members.find((member) => member.identity === drawn.identity)?.cwd;
    if (cwd) cwdOf.set(drawn.projectId, cwd);
    identityOf.set(drawn.projectId, drawn.identity);
  }

  type Wanted = { call: WorkspaceCall; evidence: ApiCallEvidence };
  const wanted: Wanted[] = [];
  const files = new Map<string, { cwd: string; identity: string; file: string }>();
  const fileKey = (projectId: string, file: string) => JSON.stringify([projectId, file]);
  for (const call of model.calls) {
    const connections = eligible.filter((connection) => along(connection, call));
    if (connections.length === 0) continue;
    const [fromCwd, toCwd] = [cwdOf.get(call.from.projectId), cwdOf.get(call.to.projectId)];
    if (!fromCwd || !toCwd) continue;
    // A file no such Connection cites by this exact path cannot hold a covered site.
    const cited = (projectId: string, file: string) =>
      connections.some(({ connection }) =>
        connection.evidence.some((entry) => entry.projectId === projectId && evidencePath(entry.reference.path) === file),
      );
    for (const evidence of call.evidence) {
      if (!cited(call.from.projectId, evidence.call.file) || !cited(call.to.projectId, evidence.route.file)) continue;
      wanted.push({ call, evidence });
      const [from, to] = [identityOf.get(call.from.projectId)!, identityOf.get(call.to.projectId)!];
      files.set(fileKey(call.from.projectId, evidence.call.file), { cwd: fromCwd, identity: from, file: evidence.call.file });
      files.set(fileKey(call.to.projectId, evidence.route.file), { cwd: toCwd, identity: to, file: evidence.route.file });
    }
  }
  if (wanted.length === 0) return () => null;

  const keys = [...files.keys()];
  const read = await mapBounded(keys, PARSES_AT_ONCE, async (key) => {
    const { cwd, identity, file } = files.get(key)!;
    const judged = snapshots(cwd);
    // Only the one text every verdict on this file was judged on: never a read of its own.
    if (!judged?.has(file) || judged.reads.get(file) !== 1) return null;
    const text = await judged.get(file)!.catch(() => null);
    if (text?.kind !== "ok") return null;
    // The same bytes the map's API calls were read from. Text that decodes from malformed UTF-8 never re-encodes to them.
    const seen = scanned(identity)?.get(file);
    if (seen === undefined || sourceFingerprint(text.text) !== seen) return null;
    return readSourceSurface(file, text.text);
  });
  const surfaces = new Map(keys.map((key, index) => [key, read[index] ?? null]));
  const sites = new Map<ApiCallEvidence, ObservationSites | null>();
  for (const { call, evidence } of wanted) {
    if (sites.has(evidence)) continue;
    const callSurface = surfaces.get(fileKey(call.from.projectId, evidence.call.file));
    const routeSurface = surfaces.get(fileKey(call.to.projectId, evidence.route.file));
    const request = callSurface ? requestSites(evidence.call.file, callSurface, evidence.call) : null;
    const route = routeSurface ? routeSites(evidence.route.file, routeSurface, evidence.route) : null;
    sites.set(evidence, request && route ? { request, route } : null);
  }
  return (evidence) => sites.get(evidence) ?? null;
}
