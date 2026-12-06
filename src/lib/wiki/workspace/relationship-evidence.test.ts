import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { estimateTokens } from "@/lib/agents/token-usage";
import { WORKSPACE_MAP_FILE } from "@/lib/projects/workspace-location";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import { parseProjectId } from "@/lib/wiki/placement/policy";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import { featureMapPath, wikiPolicyPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { testFeature, testMap } from "@/test/feature-map";
import { readApiCalls } from "./api-calls";
import { readHttpSurface, SCAN_LIMITS } from "./http-routes";
import { buildRelationshipCandidates, relationshipCandidateKey, selectRelationshipCandidates } from "./relationship-candidates";
import { collectWorkspaceRelationshipEvidence, type CollectRelationshipEvidenceInput } from "./relationship-evidence";
import { ConnectionIdSchema, serializeWorkspaceMap, type Connection, type CrossMemberHandOver } from "./workspace-map-file";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "codewiki-relationships-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const id = (index: number) => parseProjectId(String(index).padStart(26, "0"))!;
const symbol = (path: string, name: string): ReferenceAnchor => ({ kind: "symbol", path, symbol: name });
const lines = (path: string, start: number, end = start): ReferenceAnchor => ({ kind: "lines", path, lines: [start, end] });

function feature(name: string, ...anchors: ReferenceAnchor[]): Feature {
  return { ...testFeature(name), evidence: anchors.map((reference) => ({ reference, capture: { state: "uncaptured" } })) };
}

async function checkout(name: string, project: number | null, files: Record<string, string>, features?: Feature[]) {
  const path = join(root, name);
  const wiki = join(path, WIKI_DIR);
  const projectId = project === null ? null : id(project);
  await mkdir(path);
  for (const [file, text] of Object.entries(files)) {
    const destination = join(path, file);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, text);
  }
  if (projectId || features) await mkdir(wiki);
  if (projectId) await writeFile(wikiPolicyPath(wiki), JSON.stringify({ project: { id: projectId } }));
  if (features) await writeFile(featureMapPath(wiki), serializeFeatureMap(testMap(features)));
  const member: ResolvedMember = {
    identity: path, project: { path, canonicalPath: path, name, addedAt: "2026-11-30T00:00:00.000Z" },
  };
  return { member, path, wiki, projectId };
}

const collect = (members: readonly ResolvedMember[], options: Partial<CollectRelationshipEvidenceInput> = {}) =>
  collectWorkspaceRelationshipEvidence({ workspaceId: "workspace", members, location: null, ...options });

describe("Workspace relationship evidence", () => {
  it("scans readable members once and gives reversed members and HTTP surfaces the same keys and ranking", async () => {
    const client = "client.ts";
    const request = 'export function load(id: string) {\n  return fetch(`/orders/${id}`);\n}\n';
    const web = await checkout("web", 1, { [client]: request + 'export const health = () => fetch("/health");\n' },
      [feature("Load orders", symbol(client, "load")), feature("Show health", symbol(client, "health"))]);
    const api = await checkout("api", 2, { "routes.js": 'app.get("/orders/:id", load);\napp.get("/health", health);\n' },
      [feature("Orders", lines("routes.js", 1)), feature("Health", lines("routes.js", 2))]);
    const members = [web.member, api.member];
    const input = { workspaceId: "workspace", members, location: null };
    const readSurface = vi.fn(async (...args: Parameters<typeof readHttpSurface>) => {
      const surface = await readHttpSurface(...args);
      return { ...surface, calls: surface.calls.reverse(), routes: surface.routes.reverse() };
    });
    const original = await collectWorkspaceRelationshipEvidence(input);
    const reversed = await collectWorkspaceRelationshipEvidence({ ...input, members: [...members].reverse() }, { readSurface });
    expect(readSurface.mock.calls.map(([path]) => path)).toEqual([api.path, web.path]);
    expect(reversed.requests).toEqual(original.requests);
    const candidates = buildRelationshipCandidates(original);
    expect(selectRelationshipCandidates(buildRelationshipCandidates(reversed))).toEqual(selectRelationshipCandidates(candidates));
    expect(candidates.map(({ from }) => from.feature.name)).toEqual(["Show health", "Load orders"]);
    const before = original.requests.find(({ call }) => call.path.startsWith("/orders"))!;
    await writeFile(join(web.path, client), "\n" + request.replaceAll("id", "orderId") + 'export const health = () => fetch("/health");\n');
    const rescanned = await collect(members);
    const after = rescanned.requests.find(({ call }) => call.path.startsWith("/orders"))!;
    expect(after.caller.line).not.toBe(before.caller.line);
    expect(after.caller.snapshot?.contentHash).not.toBe(before.caller.snapshot?.contentHash);
    expect(after.matches[0]!.key).toBe(before.matches[0]!.key);
    expect(buildRelationshipCandidates(rescanned).map(({ key }) => key)).toEqual(candidates.map(({ key }) => key));
  });

  it("keeps static, parameter and catch-all alternatives in order and preserves tied route ambiguity", async () => {
    const web = await checkout("web", 1, {
      "client.ts": 'const list = () => fetch("/items/latest");\nconst byId = () => fetch("/items/42");\nconst any = (id: string) => fetch(`/items/${id}`);',
    }, [feature("List items", lines("client.ts", 1, 3))]);
    const api = await checkout("api", 2, { "server.js": [
      'app.get("/items/*", rest);', 'app.get("/items/:id", byId);', 'app.get("/items/latest", latest);',
      'app.get("/items/:name", byName);', 'app.post("/items/latest", post);',
    ].join("\n") }, [feature("Serve items", lines("server.js", 1, 5))]);
    const evidence = await collect([web.member, api.member]);
    const [latest, byId, dynamic] = evidence.requests.map(({ matches }) => matches);
    expect(latest!.map(({ route, routeMatch, preferred }) => [route.path, routeMatch, preferred])).toEqual([
      ["/items/latest", "exact", true], ["/items/:id", "ambiguous", false],
      ["/items/:name", "ambiguous", false], ["/items/*", "compatible", false],
    ]);
    expect(byId!.filter(({ preferred }) => preferred).map(({ routeMatch }) => routeMatch)).toEqual(["ambiguous", "ambiguous"]);
    expect(dynamic!.map(({ routeMatch }) => routeMatch)).toEqual(Array(4).fill("ambiguous"));
    const candidates = buildRelationshipCandidates(evidence);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.observations.map(({ call }) => call.path)).toEqual(["/items/latest"]);
    expect(candidates[0]!.observations[0]!.alternativeRoutes).toHaveLength(3);
  });

  it("distinguishes required and optional Next.js catch-alls while reusing their route parser", async () => {
    const web = await checkout("web", 1, { "client.js": 'fetch("/required");\nfetch("/optional");\nfetch("/required/child");' });
    const api = await checkout("api", 2, {
      "app/required/[...slug]/route.ts": "export const GET = () => new Response();",
      "app/optional/[[...slug]]/route.ts": "export const GET = () => new Response();",
    });
    const evidence = await collect([web.member, api.member]);
    expect(evidence.requests.map(({ matches }) => matches.map(({ route }) => route.path))).toEqual([
      [], ["/optional/*"], ["/required/*"],
    ]);
  });

  it("keeps ambiguous services and explicit remote/local overlap while preserving the legacy diagram behavior", async () => {
    const web = await checkout("web", 1, { "client.ts": [
      'fetch("/overlap");', 'fetch("https://api.example/overlap");', 'fetch(`${settings.base}/overlap`);',
      '$fetch("/overlap", { baseURL: settings.base });', 'fetch("/shared");', 'fetch("/missing");',
    ].join("\n"), "local.js": 'app.get("/overlap", local);' }, [feature("Request work", lines("client.ts", 1, 6))]);
    const api = await checkout("api", 2, { "routes.js": 'app.get("/overlap", remote);\napp.get("/shared", shared);' },
      [feature("Serve work", lines("routes.js", 1, 2))]);
    const other = await checkout("other", 3, { "routes.js": 'app.get("/shared", shared);' });
    const members = [web.member, api.member, other.member];
    const withoutBindings = await collect(members);
    expect(withoutBindings.requests.map(({ matches }) => matches.map(({ routeMatch, serviceResolution }) => [routeMatch, serviceResolution]))).toEqual([
      ...Array.from({ length: 5 }, () => [["exact", "unresolved"], ["exact", "unresolved"]]), [],
    ]);
    expect(buildRelationshipCandidates(withoutBindings)).toEqual([]);
    const serviceBindings = [
      { callerProjectId: id(1), destination: { kind: "origin", value: "https://api.example" } as const, calleeProjectId: id(2) },
      { callerProjectId: id(1), destination: { kind: "configured-base", value: "settings.base" } as const, calleeProjectId: id(2) },
    ];
    const withBindings = await collect(members, { serviceBindings });
    expect(withBindings.requests.slice(1, 4).map(({ matches }) => matches.map(({ serviceResolution }) => serviceResolution))).toEqual(
      Array.from({ length: 3 }, () => ["corroborated", "unresolved"]),
    );
    expect(buildRelationshipCandidates(withBindings)).toHaveLength(1);
    const legacy = await readApiCalls(members);
    expect(legacy.calls.flatMap(({ evidence }) => evidence.map(({ call }) => call.path))).toEqual(["/shared", "/shared"]);
  });

  it("uses symbols and line ranges in shared files and retains file-only, ambiguous, and unattributed calls", async () => {
    const file = "client.ts";
    const web = await checkout("web", 1, { [file]: [
      "function orders() {", '  fetch("/orders");', '  fetch("/orders/summary");', '  fetch("/orders");', "}",
      "function invoices() {", '  fetch("/invoices");', "}",
      'fetch("/weak");', 'fetch("/tied");', 'fetch("/unattributed");',
    ].join("\n") }, [
      feature("Browse orders", symbol(file, "orders")), feature("Browse invoices", lines(file, 6, 8)),
      feature("Shared client A", { kind: "file", path: file }), feature("Shared client B", { kind: "file", path: file }),
      feature("Tie A", lines(file, 10)), feature("Tie B", lines(file, 10)),
    ]);
    const controller = "controller.ts";
    const routeFile = "src/app/unattributed/route.ts";
    const api = await checkout("api", 2, { [controller]: [
      "function installOrders() {", '  app.get("/orders", list);', '  app.get("/orders/summary", summary);', "}",
      'app.get("/invoices", invoice);', 'app.get("/weak", weak);', 'app.get("/tied", tied);',
    ].join("\n"), [routeFile]: "export const GET = () => new Response();" }, [
      feature("Read orders", symbol(controller, "installOrders")), feature("Read invoices", lines(controller, 5)),
      feature("Shared controller A", { kind: "file", path: controller }), feature("Shared controller B", { kind: "file", path: controller }),
    ]);
    const evidence = await collect([web.member, api.member]);
    expect(evidence.requests.map(({ caller, matches }) => [caller.attribution.kind, caller.attribution.features.length, matches[0]?.callee.attribution.kind]))
      .toEqual([
        ["symbol", 1, "symbol"], ["symbol", 1, "symbol"], ["symbol", 1, "symbol"], ["line-range", 1, "line-range"],
        ["file-only", 2, "file-only"], ["line-range", 2, "file-only"], ["file-only", 2, "unresolved"],
      ]);
    const candidates = buildRelationshipCandidates(evidence);
    expect(evidence.requests[0]!.matches[0]!.key).toBe(evidence.requests[2]!.matches[0]!.key);
    expect(candidates.map(({ from, to, observations }) => [from.feature.name, to.feature.name, observations.length])).toEqual([
      ["Browse orders", "Read orders", 2], ["Browse invoices", "Read invoices", 1],
    ]);
    expect(candidates[0]!.key).not.toBe(relationshipCandidateKey(candidates[0]!.to, candidates[0]!.from, "calls"));
    expect(candidates[0]!.key).not.toBe(relationshipCandidateKey(candidates[0]!.from, candidates[0]!.to, "triggers"));
  });

  it("reports missing members, ids, maps and oversized files without writing or losing readable requests", async () => {
    const missingId = await checkout("missing-id", null, { "client.ts": 'fetch("/items");' }, [feature("Use items", lines("client.ts", 1))]);
    const noWiki = await checkout("without-wiki", null, { "client.ts": 'fetch("/items");' });
    const missingMap = await checkout("missing-map", 2, { "routes.js": 'app.get("/items", get);',
      "oversized.js": "x".repeat(SCAN_LIMITS.bytes + 1) });
    const gone = { identity: join(root, "gone"), project: null };
    const before = await readdir(root, { recursive: true });
    const beforeMap = await readFile(featureMapPath(missingId.wiki));
    const evidence = await collect([missingId.member, missingMap.member, gone, noWiki.member], { location: root });
    expect(evidence.gaps.map(({ kind }) => kind).sort()).toEqual([
      "incomplete-scan", "missing-feature-map", "missing-feature-map", "missing-member", "missing-project-id", "missing-project-id",
    ]);
    expect(evidence.requests).toHaveLength(2);
    expect(evidence.requests[0]!.matches[0]).toMatchObject({ key: null, serviceResolution: "unresolved", callee: { projectId: id(2) } });
    expect(evidence.members.find(({ identity }) => identity === missingMap.member.identity)?.scan?.truncated).toBe(true);
    expect(buildRelationshipCandidates(evidence)).toEqual([]);
    expect(await readdir(root, { recursive: true })).toEqual(before);
    expect(await readFile(featureMapPath(missingId.wiki))).toEqual(beforeMap);
  });

  it("cancels during a bounded scan before reading the next source file", async () => {
    const web = await checkout("web", 1, { "a.ts": 'fetch("/a");', "b.ts": 'fetch("/b");' });
    const controller = new AbortController();
    const seen: string[] = [];
    await expect(collectWorkspaceRelationshipEvidence(
      { workspaceId: "workspace", members: [web.member], location: null, signal: controller.signal },
      { readSurface: (path, options) => readHttpSurface(path, {
        ...options,
        onSource: ({ file }) => {
          seen.push(file);
          controller.abort();
        },
      }) },
    )).rejects.toMatchObject({ name: "AbortError" });
    expect(seen).toEqual(["a.ts"]);
  });

  it("scopes stored Connections and keeps Workspace Hand-over marks over elsewhere and legacy copies", async () => {
    const from = feature("From", lines("request.ts", 1));
    const to = feature("To", lines("route.js", 1));
    const handOver: CrossMemberHandOver = {
      from: { projectId: id(1), featureId: from.featureId }, to: { projectId: id(2), featureId: to.featureId },
    };
    from.handsOverTo = [{ ...handOver.to, unverified: true }];
    const web = await checkout("web", 1, { "request.ts": 'fetch("/work");' }, [from]);
    const api = await checkout("api", 2, { "route.js": 'app.get("/work", work);' }, [to]);
    const connection: Connection = {
      connectionId: ConnectionIdSchema.parse(id(8)), verb: "calls", note: "",
      from: { kind: "feature", ...handOver.from }, to: { kind: "feature", ...handOver.to },
      evidence: [],
    };
    const pending: Connection = {
      ...connection, connectionId: ConnectionIdSchema.parse(id(9)), verb: "triggers", unverified: true,
      evidence: [{ projectId: id(3), reference: lines("unseen.ts", 1), capture: { state: "uncaptured" } }],
    };
    const reverse = { from: handOver.to, to: handOver.from, unverified: true } as const;
    const saved = serializeWorkspaceMap({ schemaVersion: 4, externals: [], connections: [pending, connection], handOvers: [handOver] });
    const file = join(root, WORKSPACE_MAP_FILE);
    await writeFile(file, saved);
    const members = [web.member, api.member];
    const options = { location: root, elsewhereHandOvers: [{ ...handOver, unverified: true } as const, reverse] };
    const first = await collect(members, options);
    const second = await collect(members, { ...options, workspaceId: "another-workspace" });
    const connections = first.existing.filter((entry) => entry.kind === "connection");
    expect(connections.map(({ review, freshness }) => [review, freshness.state])).toEqual([["approved", "none"], ["unverified", "gap"]]);
    expect(second.existing.filter(({ kind }) => kind === "connection").map(({ key }) => key)).not.toEqual(connections.map(({ key }) => key));
    expect(first.existing.filter(({ kind }) => kind === "hand-over").map(({ review }) => review)).toEqual(["approved", "unverified"]);
    expect(buildRelationshipCandidates(first)[0]!.existingConnections).toEqual([{ key: connections[0]!.key, review: "approved", freshness: "none" }]);
    expect(await readFile(file, "utf8")).toBe(saved);
  });
});

describe("relationship candidate budget", () => {
  it("counts complete rendered Feature text and defers unaffordable candidates with zero-token exhaustion", async () => {
    const from = feature("Long", lines("requests.ts", 1));
    from.expectedOutcome = "Long Feature text. ".repeat(4_000);
    const web = await checkout("web", 1, { "requests.ts": 'fetch("/long");\nfetch("/short");' }, [from, feature("Short", lines("requests.ts", 2))]);
    const api = await checkout("api", 2, { "routes.js": 'app.get("/long", one);\napp.get("/short", two);' }, [feature("Serve", lines("routes.js", 1, 2))]);
    const ranked = buildRelationshipCandidates(await collect([web.member, api.member]));
    const selection = selectRelationshipCandidates(ranked, { tokens: 1_000 });
    expect(selection).toMatchObject({ discovered: 2, evaluated: 2, deferred: 1, deferredForTokens: 1, truncated: true });
    expect(selection.candidates.map(({ from }) => from.feature.name)).toEqual(["Short"]);
    expect(selection.estimatedTokens).toBe(estimateTokens(selection.text));
    expect(selection.estimatedTokens).toBeLessThanOrEqual(1_000);
    expect(JSON.parse(selection.text)).toEqual(selection.candidates[0]);
    expect(selectRelationshipCandidates(ranked, { tokens: 0 })).toMatchObject({
      text: "", candidates: [], evaluated: 2, deferredForTokens: 2, deferred: 2, estimatedTokens: 0, truncated: true,
    });
  });

  it("uses global limits in a full-sized Workspace and counts omitted detail samples", async () => {
    const files: Record<string, string> = {};
    const services = [];
    for (let member = 0; member < 11; member++) {
      const paths = Array.from({ length: 4 }, (_, n) => `/service-${member}/${n}`);
      for (const path of paths) files[`${path.slice(1).replace("/", "-")}.js`] = Array.from({ length: 5 }, () => `fetch("${path}");`).join("\n");
      const routes = paths.map((path, n) => `app.get("${path}", handler${n});`).join("\n");
      services.push(await checkout(`service-${member}`, member + 2, { "routes.js": routes },
        paths.map((path, n) => feature(path, lines("routes.js", n + 1)))));
    }
    const web = await checkout("web", 1, files, [feature("Request", ...Object.keys(files).map((file) => lines(file, 1, 5)))]);
    const ranked = buildRelationshipCandidates(await collect([web.member, ...services.map(({ member }) => member)]));
    const defaults = selectRelationshipCandidates(ranked);
    expect(defaults.estimatedTokens).toBeLessThanOrEqual(8_000);
    expect(defaults.candidates.length).toBeGreaterThan(0);
    expect(defaults.deferredForTokens).toBeGreaterThan(0);
    const expanded = selectRelationshipCandidates(ranked, { tokens: 1_000_000 });
    expect(expanded).toMatchObject({ discovered: 44, evaluated: 30, deferred: 14, deferredForCandidateLimit: 14, omittedDetails: 60, truncated: true });
    expect(expanded.candidates).toHaveLength(30);
    for (const candidate of expanded.candidates) {
      expect(candidate.details).toHaveLength(3);
      expect(candidate).toMatchObject({ observationCount: 5, omittedDetails: 2 });
    }
  });
});
