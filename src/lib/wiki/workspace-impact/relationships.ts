import { relative } from "node:path";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { connectionEvidenceState, type CitationStatus } from "@/lib/wiki/workspace/connection-drift-model";
import { distinctHandOvers, handOversInMemberMap } from "@/lib/wiki/workspace/cross-member-hand-overs";
import { isHttpDirectory, isHttpSourceFile, readHttpSurface, SCAN_LIMITS } from "@/lib/wiki/workspace/http-routes";
import { readNpmManifests, type ManifestRead } from "@/lib/wiki/workspace/npm-manifests";
import { readPackageDependencies } from "@/lib/wiki/workspace/package-dependencies";
import { buildRelationshipCandidates } from "@/lib/wiki/workspace/relationship-candidates";
import { collectWorkspaceRelationshipEvidence, type RelationshipSite } from "@/lib/wiki/workspace/relationship-evidence";
import { handOverKey, type HandOverEnd } from "@/lib/wiki/workspace/workspace-map-file";
import type { MapMember } from "@/lib/wiki/workspace/workspace-map";
import { evidenceOf, featureTarget, fileTarget, storedAnchor, testLocations, type EvidenceReader, type ImpactStep } from "./evidence";
import { isImpactPath, type ImpactCoverage, type ImpactLimits, type ImpactLocation } from "./schema";
import { memberTarget, type ImpactScope, type ImpactScopeMember } from "./scope";
import { compareText, MAX_FILE_BYTES } from "./snapshot";

const MAX_HTTP_SITES = 2000;
const MAX_STORED_CITATIONS = 1024;
const MAX_MANIFEST_GLOB_STEPS = 4096;
const MAX_DEPENDENCIES = 256;

export async function relationships(
  scope: ImpactScope, limits: ImpactLimits, reader: EvidenceReader, coverage: ImpactCoverage[], signal: AbortSignal,
  mark?: (stage: string) => void, packageGaps?: ImpactCoverage[],
): Promise<ImpactStep[]> {
  const { members, workspace, workspaceMap, byProject } = scope;
  const steps: ImpactStep[] = [];
  const resolved: ResolvedMember[] = members.map(({ source, identity, info }) => ({
    identity, project: source ? { path: source.root, name: info.name, addedAt: "" } : null,
  }));
  const byIdentity = new Map(members.map((member) => [member.identity, member]));
  const manifests = new Map<string, ManifestRead>();
  for (const member of members) {
    if (member.source) manifests.set(member.source.root, await packageManifests(member, coverage, signal));
  }
  const packages = await readPackageDependencies(resolved, async (root) => manifests.get(root)!);
  signal.throwIfAborted();
  // V1 deliberately follows every possible publisher. Retain those paths
  // and tell compact callers where the manifest alone cannot resolve one.
  if (packageGaps) {
    const seen = new Set<string>();
    const ambiguous = new Set<string>();
    for (const { publishes } of packages.members) for (const name of new Set(publishes)) {
      if (seen.has(name)) ambiguous.add(name);
      seen.add(name);
    }
    for (const { identity, publishes } of packages.members) {
      if (publishes.some(name => ambiguous.has(name))) packageGaps.push({
        stage: "packages", memberId: byIdentity.get(identity)!.info.id, status: "unavailable", code: "ambiguous-package-publisher",
      });
    }
  }
  for (const { identity, gap } of packages.members) {
    const member = byIdentity.get(identity)!;
    const found = packages.dependencies.some((edge) => edge.from === identity || edge.to === identity);
    const incomplete = coverage.some((row) => row.stage === "packages" && row.memberId === member.info.id);
    if (gap && !incomplete) coverage.push({
      stage: "packages", memberId: member.info.id, status: gap.kind === "no-manifest" ? "unsupported" : "unavailable",
      code: gap.kind === "no-manifest" ? "no-npm-manifest" : "npm-manifests-unavailable",
    });
    if (!gap && !incomplete) coverage.push({
      stage: "packages", memberId: member.info.id,
      status: found ? "searched" : "searched-without-matches", code: "npm-manifest-dependencies",
    });
  }
  for (const dependency of packages.dependencies) {
    const consumer = byIdentity.get(dependency.from)!;
    const provider = byIdentity.get(dependency.to)!;
    const from = memberTarget(provider);
    const to = memberTarget(consumer);
    for (const item of dependency.evidence) {
      const location = await reader.location(consumer, item.manifest);
      if (!location) continue;
      steps.push({ evidence: evidenceOf(workspace.id, {
        kind: "package-dependency", from, to, freshness: "observed", review: "derived", effect: "propagation",
        package: { name: item.packageName, field: item.field }, locations: [location], tests: [],
      }, [item.manifest, item.packageName, item.field]) });
    }
  }

  mark?.("packages");
  const prepared = new Map<string, MapMember>(members.map(({ identity, info, map, source, wiki }) => [identity, {
    identity, projectId: info.projectId, name: info.name, map, cwd: source?.root ?? null, wikiDir: wiki?.root ?? null, note: null,
  }]));
  const byRoot = new Map(members.flatMap((member) => member.source ? [[member.source.root, member] as const] : []));
  let fileSlots = limits.scanFiles;
  let siteSlots = MAX_HTTP_SITES;
  const http = await collectWorkspaceRelationshipEvidence({
    workspaceId: workspace.id, members: resolved, location: null, includeExisting: false, signal,
  }, {
    prepared: { members: prepared, workspaceMap },
    readSurface: async (root, options) => {
      const member = byRoot.get(root)!;
      const source = member.source!;
      const files: string[] = [];
      let truncated = false;
      let unavailable = false;
      const walk = async (directory: string, depth: number): Promise<void> => {
        signal.throwIfAborted();
        if (depth > SCAN_LIMITS.depth || fileSlots === 0 || siteSlots === 0) {
          truncated = true;
          return;
        }
        const list = await source.list(directory);
        if (list.kind !== "ok") {
          if (list.kind === "limit") truncated = true;
          else unavailable = true;
          return;
        }
        for (const entry of list.entries) {
          signal.throwIfAborted();
          const path = directory ? directory + "/" + entry.name : entry.name;
          if (!isImpactPath(path)) continue;
          if (entry.isDirectory() && isHttpDirectory(entry.name)) await walk(path, depth + 1);
          if (entry.isFile() && isHttpSourceFile(entry.name)) {
            if (fileSlots === 0) {
              truncated = true;
              return;
            }
            fileSlots--;
            files.push(path);
          }
        }
      };
      await walk("", 0);
      const surface = await readHttpSurface(root, {
        ...options, scoped: { files, truncated: truncated || unavailable, sites: siteSlots, read: async (path) => {
          const file = await source.read(path, MAX_FILE_BYTES);
          if (file.kind === "ok") return { text: file.text, fingerprint: file.hash };
          if (file.kind !== "limit") unavailable = true;
          return null;
        } },
      });
      siteSlots -= surface.calls.length + surface.routes.length;
      if (unavailable) coverage.push({ stage: "http", status: "unavailable", code: "http-source-unavailable", memberId: member.info.id });
      return surface;
    },
  });
  signal.throwIfAborted();
  if (http.pairs.deferred || http.routeMatching.incompleteRequests) coverage.push({
    stage: "http", status: "truncated", code: "http-route-comparison-or-pair-limit",
    count: Math.max(http.pairs.deferred, http.routeMatching.incompleteRequests),
  });
  const unresolved = http.requests.filter(({ matchingStatus }) => matchingStatus === "unresolved").length;
  if (unresolved) coverage.push({ stage: "http", status: "unsupported", code: "http-method-or-destination-unresolved", count: unresolved });

  const featuresByMatch = new Map(buildRelationshipCandidates(http, { includeUncertain: true }).flatMap(({ from, to, observations }) =>
    observations.map(({ match }) => [JSON.stringify([match.key, from.featureId, to.featureId]), { from, to }] as const)));
  const active = new Set<string>();
  const fingerprints = new Map(http.members.map(({ identity, sourceFingerprints }) => [identity, sourceFingerprints]));
  for (const { caller, call, matches, matchingStatus, deferredMatches } of http.requests) {
    for (const match of matches) {
      signal.throwIfAborted();
      if (caller.memberIdentity === match.callee.memberIdentity || !call.method) continue;
      const user = byIdentity.get(caller.memberIdentity)!;
      const owner = byIdentity.get(match.callee.memberIdentity)!;
      const request = httpLocation(user, caller, fingerprints.get(user.identity)?.get(caller.anchor.path));
      const route = httpLocation(owner, match.callee, fingerprints.get(owner.identity)?.get(match.callee.anchor.path));
      if (!request || !route) continue;
      active.add(user.identity);
      active.add(owner.identity);
      const attribution = caller.attribution.features.length === 1 && match.callee.attribution.features.length === 1
        ? featuresByMatch.get(JSON.stringify([match.key, caller.attribution.features[0].featureId, match.callee.attribution.features[0].featureId]))
        : undefined;
      const uniqueProjects = user.info.checkout !== "ambiguous" && owner.info.checkout !== "ambiguous";
      const withFeatures = attribution && uniqueProjects;
      const fromFeature = withFeatures ? featureTarget(owner, attribution.to.featureId) : null;
      const to = withFeatures ? featureTarget(user, attribution.from.featureId) : fileTarget(user, request.path);
      const terminal = !uniqueProjects || matchingStatus !== "complete" || deferredMatches > 0 || !match.preferred ||
        match.serviceResolution === "unresolved" || match.routeMatch === "ambiguous" || match.route.methodCoverage === "unknown" ||
        (withFeatures && (caller.attribution.kind === "file-only" || match.callee.attribution.kind === "file-only"));
      const locations = [route, request];
      const fromFile = fileTarget(owner, route.path);
      const sources = [fromFile];
      if (fromFeature) sources.push(fromFeature);
      if (route.symbol) sources.push(fileTarget(owner, route.path, route.symbol));
      for (const from of sources) {
        steps.push({ terminal, evidence: evidenceOf(workspace.id, {
          kind: "http-observation", from, to, freshness: "observed", review: "derived", effect: terminal ? "review-only" : "propagation",
          http: { method: call.method, routeMatch: match.routeMatch, serviceResolution: match.serviceResolution },
          locations, tests: testLocations(locations),
        }, [match.key, route.path, match.callee.offset, request.path, caller.offset]) });
      }
    }
  }
  const httpIncomplete = http.members.some(({ scan }) => !scan || scan.truncated) ||
    http.routeMatching.incompleteRequests > 0 || http.pairs.deferred > 0;
  for (const reading of http.members) {
    const memberId = byIdentity.get(reading.identity)!.info.id;
    if (!reading.scan) coverage.push({ stage: "http", status: "not-scanned", code: "http-source-unavailable", memberId });
    else if (reading.scan.truncated) coverage.push({ stage: "http", status: "truncated", code: "http-file-directory-or-site-limit", memberId });
    else coverage.push({
      stage: "http", memberId, status: active.has(reading.identity) || httpIncomplete
        ? "searched" : "searched-without-matches", code: "cross-member-http-observations",
    });
  }

  mark?.("http");
  let citeSlots = MAX_STORED_CITATIONS;
  let invalidEndpoints = 0;
  let processed = 0;
  const endpoint = (end: HandOverEnd) => {
    const member = byProject.get(end.projectId);
    return member?.source && member.map?.features.some(({ featureId }) => featureId === end.featureId)
      ? featureTarget(member, end.featureId) : null;
  };
  const connections = workspaceMap.status === "ok" ? workspaceMap.connections : [];
  for (const connection of [...connections].sort((a, b) => compareText(a.connectionId, b.connectionId))) {
    const { from: left, to: right, verb } = connection;
    if (left.kind !== "feature" || right.kind !== "feature") {
      coverage.push({ stage: "relationships", status: "unsupported", code: "external-connection-not-expanded" });
      continue;
    }
    const origin = endpoint(left);
    const destination = endpoint(right);
    if (!origin || !destination) {
      invalidEndpoints++;
      continue;
    }
    const statuses: { status: CitationStatus }[] = [];
    const locations: ImpactLocation[] = [];
    for (const citation of connection.evidence) {
      if (citeSlots === 0) {
        statuses.push({ status: "gap" });
        break;
      }
      citeSlots--;
      const member = byProject.get(citation.projectId);
      const reference = storedAnchor(citation.reference);
      if (!member || !reference) {
        statuses.push({ status: "gap" });
        continue;
      }
      const checked = await reader.reference(member, reference, citation.capture);
      if (checked.limited) coverage.push({ stage: "relationships", status: "truncated", code: "connection-citation-file-limit", memberId: member.info.id });
      statuses.push({ status: checked.freshness === "none" || checked.freshness === "observed" ? "unknown" : checked.freshness });
      locations.push(...checked.locations);
    }
    const freshness = connectionEvidenceState(statuses);
    const reverse = verb === "calls" || verb === "consumes-from";
    steps.push({
      terminal: !!connection.unverified || freshness !== "fresh", evidence: evidenceOf(workspace.id, {
        kind: "connection", from: reverse ? destination : origin, to: reverse ? origin : destination,
        freshness, review: connection.unverified ? "unverified" : "approved", locations, tests: testLocations(locations),
        effect: connection.unverified || freshness !== "fresh" ? "review-only" : "propagation",
        connection: { id: connection.connectionId, verb },
      }, connection.connectionId),
    });
    processed++;
  }
  if (citeSlots === 0) coverage.push({ stage: "relationships", status: "truncated", code: "connection-citation-limit" });

  const held = workspaceMap.status === "ok" ? workspaceMap.handOvers : [];
  const legacy = [...byProject.values()].flatMap(({ map, info }) => map && info.projectId ? handOversInMemberMap(map, info.projectId) : []);
  const handOvers = distinctHandOvers([...held, ...legacy]).sort((a, b) => compareText(handOverKey(a), handOverKey(b)));
  for (const handOver of handOvers) {
    const from = endpoint(handOver.from);
    const to = endpoint(handOver.to);
    if (!from || !to) {
      invalidEndpoints++;
      continue;
    }
    steps.push({ terminal: true, evidence: evidenceOf(workspace.id, {
      kind: "hand-over", from, to, freshness: "none", review: handOver.unverified ? "unverified" : "approved", effect: "review-only",
      locations: [], tests: [],
    }, handOverKey(handOver)) });
    processed++;
  }
  for (const member of members) {
    if (!member.source) continue;
    const features = member.map?.features ?? [];
    const live = new Set(features.map(({ featureId }) => featureId));
    for (const feature of features) for (const handOver of feature.handsOverTo) {
      if ("projectId" in handOver || !live.has(handOver.featureId)) continue;
      steps.push({ terminal: true, evidence: evidenceOf(workspace.id, {
        kind: "hand-over", from: featureTarget(member, feature.featureId), to: featureTarget(member, handOver.featureId),
        freshness: "none", review: "approved", effect: "review-only", locations: [], tests: [],
      }) });
      processed++;
    }
  }
  if (invalidEndpoints) coverage.push({
    stage: "relationships", status: "unavailable", code: "stored-relationship-endpoint-outside-scope-missing-or-ambiguous", count: invalidEndpoints,
  });
  if (workspaceMap.status === "ok" && !invalidEndpoints) coverage.push({
    stage: "relationships", status: processed || connections.length ? "searched" : "searched-without-matches",
    code: "stored-connections-and-cross-member-hand-overs",
  });
  return steps;
}

function httpLocation(member: ImpactScopeMember, site: RelationshipSite, contentHash?: string): ImpactLocation | null {
  if (!isImpactPath(site.anchor.path) || !contentHash || !site.snapshot || site.freshness !== "observed") return null;
  return {
    memberId: member.info.id, basis: "current", commit: member.info.revision.commit, path: site.anchor.path,
    lines: [site.line, site.line], contentHash,
    ...(site.anchor.kind === "symbol" && site.anchor.symbol.length <= 256 && !/[\p{Cc}]/u.test(site.anchor.symbol) && { symbol: site.anchor.symbol }),
  };
}

async function packageManifests(member: ImpactScopeMember, coverage: ImpactCoverage[], signal: AbortSignal): Promise<ManifestRead> {
  const source = member.source!;
  let visits = MAX_MANIFEST_GLOB_STEPS;
  const gap = (status: ImpactCoverage["status"], code: string) => coverage.push({
    stage: "packages", status, code, memberId: member.info.id,
  });
  try {
    const reading = await readNpmManifests(source.root, {
      visit() {
        signal.throwIfAborted();
        if (visits-- === 0) throw new RangeError("package-workspace-limit");
      },
      async readText(path) {
        const file = await source.read(relative(source.root, path).replace(/\\/g, "/"));
        if (file.kind === "ok") return file.text;
        if (file.kind !== "missing") gap(file.kind === "limit" ? "truncated" : "unavailable", "package-manifest-" + file.kind);
        throw Object.assign(new Error("Manifest unavailable"), { code: file.kind === "missing" ? "ENOENT" : "EACCES" });
      },
      async children(path) {
        const directory = relative(source.root, path).replace(/\\/g, "/");
        const result = await source.list(directory);
        if (result.kind !== "ok") {
          if (result.kind !== "missing") gap(result.kind === "limit" ? "truncated" : "unavailable", "package-directory-" + result.kind);
          return [];
        }
        return result.entries.filter((entry) => entry.isDirectory() && entry.name !== "node_modules" && isImpactPath(entry.name)).map(({ name }) => name);
      },
    });
    signal.throwIfAborted();
    if (reading.ok) {
      const dependencies = reading.manifests.dependsOn.filter(({ packageName }) => packageName.length <= 214 &&
        /^(?:@[\w.-]+\/)?[\w.-]+$/.test(packageName));
      if (dependencies.length !== reading.manifests.dependsOn.length) gap("unsupported", "package-name-unmodeled");
      if (dependencies.length > MAX_DEPENDENCIES) gap("truncated", "package-declaration-limit");
      reading.manifests.dependsOn = dependencies.sort((a, b) => compareText(a.manifest, b.manifest) ||
        compareText(a.packageName, b.packageName) || compareText(a.field, b.field)).slice(0, MAX_DEPENDENCIES);
    }
    return reading;
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof RangeError) || error.message !== "package-workspace-limit") throw error;
    gap("truncated", "package-workspace-limit");
    return { ok: false, gap: { kind: "unreadable-manifest", message: "Manifest traversal reached its limit." } };
  }
}
