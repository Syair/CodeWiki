import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { estimateTokens } from "@/lib/agents/token-usage";
import { contentHash } from "@/lib/code/hash";
import { WORKSPACE_MAP_FILE } from "@/lib/projects/workspace-location";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import { parseProjectId } from "@/lib/wiki/placement/policy";
import type { EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import { featureMapPath, wikiPolicyPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { testFeature, testMap } from "@/test/feature-map";
import { createFakeGit } from "@/test/fake-git";
import { stampingGit } from "@/test/stamping-git";
import { readApiCalls } from "./api-calls";
import { checkConnection } from "./connection-check";
import { readHttpSurface, SCAN_LIMITS } from "./http-routes";
import { buildRelationshipCandidates, relationshipCandidateKey, selectRelationshipCandidates, selectRelationshipObservations } from "./relationship-candidates";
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
  it("uses the scanned fingerprint of a mixed-case path when capturing a Connection citation", async () => {
    const path = "src/Client.ts";
    const client = feature("Client", lines(path, 1));
    const web = await checkout("web", 1, { [path]: 'fetch("/orders");' }, [client]);
    const evidence = await collect([web.member]);
    const scanned = evidence.members[0]!;
    expect([...scanned.sourceFingerprints.keys()]).toEqual([path]);

    const checked = await checkConnection({
      from: { kind: "feature", projectId: web.projectId, featureId: client.featureId },
      to: { kind: "external", key: "orders" },
      verb: "calls",
      evidence: [{ projectId: web.projectId!, reference: lines("src/client.ts", 1) }],
    }, {
      members: evidence.members,
      externals: [{ key: "orders", kind: "service", name: "Orders", note: "" }],
      expectedFingerprints: new Map([[web.projectId!, scanned.sourceFingerprints]]),
      git: stampingGit({ cwd: web.path, files: [path] }).git,
    });
    expect(checked.evidence).toMatchObject([{ reference: { path }, capture: { state: "captured" } }]);
  });

  it("keeps colliding filename fingerprints separate and refuses ambiguous aliases", async ({ skip }) => {
    const first = "src/ClientK.ts";
    const second = "src/Client\u212A.ts";
    const original = 'fetch("/first");';
    const other = 'fetch("/second");';
    const client = feature("Client", lines(first, 1));
    const web = await checkout("web", 1, { [first]: original, [second]: other }, [client]);
    const names = await readdir(join(web.path, "src"));
    if (!names.includes(basename(first)) || !names.includes(basename(second))) {
      return skip("This filesystem cannot store ClientK.ts and ClientK.ts as separate filenames.");
    }
    const evidence = await collect([web.member]);
    const scanned = evidence.members[0]!;
    const capture = (...paths: string[]) => checkConnection({
      from: { kind: "feature", projectId: web.projectId, featureId: client.featureId },
      to: { kind: "external", key: "orders" },
      verb: "calls",
      evidence: paths.map((path) => ({ projectId: web.projectId!, reference: lines(path, 1) })),
    }, {
      members: evidence.members,
      externals: [{ key: "orders", kind: "service", name: "Orders", note: "" }],
      expectedFingerprints: new Map([[web.projectId!, scanned.sourceFingerprints]]),
      git: stampingGit({ cwd: web.path, files: [first, second] }).git,
    });

    await writeFile(join(web.path, first), other);
    await expect(capture(first, second)).rejects.toThrow("src/ClientK.ts: file changed since collection");
    await writeFile(join(web.path, first), original);
    expect([...scanned.sourceFingerprints.keys()]).toEqual([first, second]);
    expect((await capture(first, second)).evidence).toMatchObject([first, second].map((path) => ({
      reference: { path }, capture: { state: "captured" },
    })));
    await expect(capture("src/clientk.ts")).rejects.toThrow('Path "src/clientk.ts" is ambiguous');
  });
  it("retains an unknown request method when a spread or expression can override it", async () => {
    const web = await checkout("web", 1, { "client.ts": [
      'fetch("/orders", { method: "POST", ...overrides });',
      'fetch("/orders", { method: configuredMethod });',
      'fetch("/orders");',
      'fetch("/orders", { ...overrides, method: "POST" });',
    ].join("\n") }, [feature("Client", lines("client.ts", 1, 4))]);
    const api = await checkout("api", 2, { "server.js": 'app.get("/orders", get);\napp.post("/orders", create);' },
      [feature("Read", lines("server.js", 1)), feature("Write", lines("server.js", 2))]);
    const evidence = await collect([web.member, api.member]);
    expect(evidence.requests.map(({ call }) => call.method)).toEqual([null, null, "GET", "POST"]);
    expect(evidence.requests.slice(0, 2).every(({ matches }) => matches.length === 0)).toBe(true);
    expect(buildRelationshipCandidates(evidence).flatMap(({ observations }) => observations.map(({ caller }) => caller.line)).sort()).toEqual([3, 4]);
  });

  it("matches Axios literal and resolved opaque bases against the joined path", async () => {
    const web = await checkout("web", 1, { "client.ts": [
      'axios.get("/orders", { baseURL: "https://prod.example/v2/" });',
      'axios.get("/orders", { baseURL: configuredBase });',
    ].join("\n") }, [feature("Client", lines("client.ts", 1, 2))]);
    const api = await checkout("api", 2, { "server.js": 'app.get("/orders", old);\napp.get("/v2/orders", v2);' },
      [feature("Old", lines("server.js", 1)), feature("V2", lines("server.js", 2))]);
    const input = {
      workspaceId: "workspace", location: null, members: [web.member, api.member],
      serviceBindings: ["https://prod.example/v2/", "configuredBase"].map((value) => ({
        callerProjectId: id(1), destination: { kind: "configured-base" as const, value }, calleeProjectId: id(2),
      })),
    };
    const unresolved = await collectWorkspaceRelationshipEvidence(input);
    expect(unresolved.requests.map(({ matches }) => matches.map(({ route }) => route.path))).toEqual([["/v2/orders"], []]);
    expect(buildRelationshipCandidates(unresolved).map(({ to }) => to.feature.name)).toEqual(["V2"]);
    const resolved = await collectWorkspaceRelationshipEvidence({
      ...input, serviceBindings: [input.serviceBindings[0]!, { ...input.serviceBindings[1]!, pathPrefix: "/v2" }],
    });
    expect(resolved.requests.map(({ matches }) => matches.map(({ route }) => route.path))).toEqual([["/v2/orders"], ["/v2/orders"]]);
  });

  it("keeps an opaque ofetch base unresolved when only its path prefix is bound", async () => {
    const web = await checkout("web", 1, { "client.ts": [
      'const configuredBase = "https://prod.example/v2";',
      'ofetch("/v2/orders", { baseURL: configuredBase });',
    ].join("\n") }, [feature("Client", lines("client.ts", 2))]);
    const api = await checkout("api", 2, {
      "server.js": 'app.get("/v2/orders", v2);\napp.get("/v2/v2/orders", double);',
    }, [feature("V2", lines("server.js", 1)), feature("Double", lines("server.js", 2))]);
    const evidence = await collect([web.member, api.member], {
      serviceBindings: [{
        callerProjectId: id(1), destination: { kind: "configured-base", value: "configuredBase" },
        calleeProjectId: id(2), pathPrefix: "/v2",
      }],
    });
    expect(evidence.requests).toHaveLength(1);
    expect(evidence.requests[0]).toMatchObject({
      call: { path: "/v2/orders", pathResolution: "prefix-required" },
      matchingStatus: "unresolved",
      matches: [],
    });
    expect(buildRelationshipCandidates(evidence)).toEqual([]);
  });

  it("preserves literal ofetch joining and Axios's append rule for literal and bound bases", async () => {
    const web = await checkout("web", 1, { "client.ts": [
      'ofetch("/v2/orders", { baseURL: "/v2" });',
      'axios.get("/v2/orders", { baseURL: configuredBase });',
      'axios.get("/v2/orders", { baseURL: "/v2" });',
      'ofetch("/v2/orders", { baseURL: "https://prod.example/v2" });',
    ].join("\n") }, [feature("Client", lines("client.ts", 1, 4))]);
    const api = await checkout("api", 2, {
      "server.js": 'app.get("/v2/orders", v2);\napp.get("/v2/v2/orders", double);',
    }, [feature("V2", lines("server.js", 1)), feature("Double", lines("server.js", 2))]);
    const evidence = await collect([web.member, api.member], {
      serviceBindings: ["configuredBase", "/v2", "https://prod.example/v2"].map((value) => ({
        callerProjectId: id(1), destination: { kind: "configured-base" as const, value }, calleeProjectId: id(2), pathPrefix: "/v2/",
      })),
    });
    expect(evidence.requests.map(({ matches }) => matches.map(({ route }) => route.path)))
      .toEqual([["/v2/orders"], ["/v2/v2/orders"], ["/v2/v2/orders"], ["/v2/v2/orders"]]);
    expect(buildRelationshipCandidates(evidence).find(({ to }) => to.feature.name === "V2")
      ?.observations.map(({ caller }) => caller.line)).toEqual([1]);
    const invalidBinding = await collect([web.member, api.member], {
      serviceBindings: [{
        callerProjectId: id(1), destination: { kind: "configured-base", value: "configuredBase" },
        calleeProjectId: id(2), pathPrefix: "https://prod.example/v2",
      }],
    });
    expect(invalidBinding.requests[1]).toMatchObject({ matchingStatus: "unresolved", matches: [] });
  });

  it("groups forty passes over 65 request paths and reports work deferred at the comparison limit", async () => {
    const paths = Array.from({ length: 65 }, (_, n) => `fetch("/orders/${n}");\n`).join("");
    const web = await checkout("web", 1, { "client.ts": paths.repeat(40) +
      'fetch("/orders/overflow-1");\nfetch("/orders/overflow-2");' });
    const api = await checkout("api", 2, { "server.js": 'app.get("/orders/:id", get);\n'.repeat(1_500) });
    const evidence = await collect([web.member, api.member]);
    // The 2,600 repeated requests cost 65 * 1,500 comparisons. The two extra shapes reach the cap.
    expect(evidence.routeMatching).toEqual({ shapes: 67, comparisons: 100_000, incompleteShapes: 1, incompleteRequests: 1 });
    expect(evidence.requests.at(-1)?.matchingStatus).toBe("incomplete");
    expect(evidence.requests[2_599]?.matchingStatus).toBe("complete");
    expect(evidence.pairs.discovered).toBe(3_900_000 + 2_500);

    const controller = new AbortController();
    const reason = new Error("abort during route matching");
    const cancel = await checkout("cancel", 3, { "client.ts": 'fetch("/orders/0");' });
    await expect(collectWorkspaceRelationshipEvidence({
      workspaceId: "workspace", location: null, members: [cancel.member, api.member], signal: controller.signal,
    }, { readSurface: async (...args) => {
      const surface = await readHttpSurface(...args);
      if (args[0] === cancel.path) setImmediate(() => controller.abort(reason));
      return surface;
    } })).rejects.toBe(reason);
  });

  it("retains the same incomplete matches when the scanner reverses routes across and within buckets", async () => {
    const misses = Array.from({ length: 66 }, (_, n) => `fetch("/orders/miss-${n}");\n`).join("");
    const web = await checkout("web", 1, { "client.ts": misses + 'fetch("/orders/target");' });
    const api = await checkout("api", 2, {
      "server.js": 'app.get("/orders/z", get);\n'.repeat(1_499) + 'app.get("/orders/target", get);',
      "z-other.js": 'app.get("/a/needle", get);',
    });
    const input = { workspaceId: "workspace", location: null, members: [web.member, api.member] };
    const readReversed: typeof readHttpSurface = async (...args) => {
      const surface = await readHttpSurface(...args);
      return { ...surface, routes: surface.routes.reverse() };
    };
    const expectStableMatches = async (path: string) => {
      const forward = await collectWorkspaceRelationshipEvidence(input);
      const reversed = await collectWorkspaceRelationshipEvidence(input, { readSurface: readReversed });
      expect(reversed.pairs).toEqual(forward.pairs);
      expect(reversed.requests.at(-1)).toEqual(forward.requests.at(-1));
      expect(forward.routeMatching).toMatchObject({ comparisons: 100_000, incompleteShapes: 1, incompleteRequests: 1 });
      expect(forward.requests.at(-1)).toMatchObject({ matchingStatus: "incomplete", matches: [{ route: { path } }] });
    };
    await expectStableMatches("/orders/target");
    await writeFile(join(web.path, "client.ts"), misses + 'fetch(`/${region}/needle`);');
    await expectStableMatches("/a/needle");
  });

  it("counts inbound observations whose member's matches fall beyond the per-request cap", async () => {
    const web = await checkout("web", 1, { "client.ts": 'fetch("/orders");' });
    const early = await checkout("a-service", 2, { "server.js": 'app.get("/orders", get);\n'.repeat(32) });
    const late = await checkout("z-service", 3, { "server.js": 'app.get("/orders", get);' });
    const evidence = await collect([web.member, early.member, late.member]);
    expect(evidence.requests[0]?.matches).toHaveLength(32);
    expect(selectRelationshipObservations(evidence, { memberIdentity: late.member.identity })).toMatchObject({
      observations: [], discovered: 1, deferred: 1, deferredInboundPairs: 1, truncated: true,
    });
  });

  it("keeps FastAPI overlap ambiguous when a parameter route registers before a static route", async () => {
    const web = await checkout("web", 1, { "client.ts": 'fetch("/orders/latest");' }, [feature("Client", lines("client.ts", 1))]);
    const api = await checkout("api", 2, { "main.py": [
      '@app.get("/orders/{item}")', "def parameter(item):", "    return item",
      '@app.get("/orders/latest")', "def latest():", "    return []",
    ].join("\n") }, [feature("Parameter", symbol("main.py", "parameter")), feature("Latest", symbol("main.py", "latest"))]);
    const evidence = await collect([web.member, api.member]);
    expect(evidence.requests[0]?.matches.map(({ route, routeMatch }) => [route.path, routeMatch])).toEqual([
      ["/orders/latest", "ambiguous"], ["/orders/:item", "ambiguous"],
    ]);
    expect(buildRelationshipCandidates(evidence)).toEqual([]);
  });

  it("recognizes window.fetch and globalThis.fetch through the syntax scan", async () => {
    const web = await checkout("web", 1, { "client.ts": 'window.fetch("/orders");\nglobalThis.fetch("/orders");' });
    const api = await checkout("api", 2, { "server.js": 'app.get("/orders", get);' });
    const evidence = await collect([web.member, api.member]);
    expect(evidence.requests.map(({ call }) => [call.method, call.path])).toEqual([["GET", "/orders"], ["GET", "/orders"]]);
  });

  it("passes abort through default Connection placement before Git reads dependent on repoFacts", async () => {
    const from = feature("From", lines("client.ts", 1));
    const to = feature("To", lines("server.ts", 1));
    const web = await checkout("web", 1, { "client.ts": 'fetch("/orders");' }, [from]);
    const api = await checkout("api", 2, { "server.ts": 'app.get("/orders", get);' }, [to]);
    const capture = { state: "captured", contentHash: "hash", snapshot: { commit: "0123456789ab", clean: true },
      capturedAt: "2026-12-01T00:00:00.000Z" } as const;
    const connection: Connection = {
      connectionId: ConnectionIdSchema.parse(id(8)), verb: "calls", note: "",
      from: { kind: "feature", projectId: id(1), featureId: from.featureId },
      to: { kind: "feature", projectId: id(2), featureId: to.featureId },
      evidence: [{ projectId: id(1), reference: lines("client.ts", 1), capture }],
    };
    await writeFile(join(root, WORKSPACE_MAP_FILE), serializeWorkspaceMap({
      schemaVersion: 4, externals: [], connections: [connection], handOvers: [],
    }));
    const head = "a".repeat(40);
    const git = createFakeGit({ graph: { commits: [{ sha: head }], refs: { "refs/heads/main": head }, head } });
    const repo = await git.repoFacts(web.path);
    expect(repo.ok).toBe(true);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<typeof repo>();
    vi.spyOn(git, "repoFacts").mockImplementation(() => {
      started.resolve();
      return release.promise;
    });
    const filters = vi.spyOn(git, "partialCloneFilters");
    const controller = new AbortController();
    try {
      const rejected = expect(collectWorkspaceRelationshipEvidence({
        workspaceId: "workspace", members: [web.member, api.member], location: root, signal: controller.signal,
      }, { connectionDrift: { git } }))
        .rejects.toMatchObject({ name: "AbortError" });
      await started.promise;
      controller.abort();
      await rejected;
      release.resolve(repo);
      await nextTurn();
      expect(filters).not.toHaveBeenCalled();
    } finally {
      release.resolve(repo);
    }
  });

  it("attributes two declarations on the same line by their source spans", async () => {
    const web = await checkout("web", 1, { "client.ts": '/* 🐈 */ const alpha = () => 1; const beta = () => fetch("/orders");' },
      [feature("Alpha", symbol("client.ts", "alpha"))]);
    const api = await checkout("api", 2, { "server.js": 'app.get("/orders", get);' }, [feature("Orders", lines("server.js", 1))]);
    const evidence = await collect([web.member, api.member]);
    expect(evidence.requests[0]?.caller.anchor).toEqual(symbol("client.ts", "beta"));
    expect(buildRelationshipCandidates(evidence)).toEqual([]);
  });

  it("reads Axios data-method options in their argument position and keeps opaque configs unresolved", async () => {
    const web = await checkout("web", 1, { "client.ts": [
      'axios.post("/orders", { baseURL: "payload" }, { ...config, headers: {}, baseURL: "https://prod.example" });',
      'axios.put("/orders", payload, config);',
      'axios.patch("/orders", payload, { baseURL: "https://overridden.example", ...config });',
    ].join("\n") }, [feature("Write orders", lines("client.ts", 1, 3))]);
    const api = await checkout("api", 2, { "server.js": 'app.all("/orders", handle);' }, [feature("Orders", lines("server.js", 1))]);
    const evidence = await collect([web.member, api.member]);
    expect(evidence.requests.map(({ call }) => call.destination)).toEqual([
      { kind: "configured-base", value: "https://prod.example" }, { kind: "unresolved" }, { kind: "unresolved" },
    ]);
    expect(buildRelationshipCandidates(evidence)).toEqual([]);
  });

  it("uses syntax to reject commented requests and registrations while keeping the legacy scan", async () => {
    const web = await checkout("web", 1, { "client.ts": '// fetch("/orders");\nfetch("/commented-route");' },
      [feature("Client", lines("client.ts", 1, 2))]);
    const api = await checkout("api", 2, { "server.js": 'app.get("/orders", get);\n/* app.get("/commented-route", nope); */' },
      [feature("Orders", lines("server.js", 1, 2))]);
    const evidence = await collect([web.member, api.member]);
    expect(evidence.requests.map(({ call, matches }) => [call.path, matches.length])).toEqual([["/commented-route", 0]]);
    expect(buildRelationshipCandidates(evidence)).toEqual([]);
    const legacy = await readApiCalls([web.member, api.member]);
    expect(legacy.calls[0]?.evidence).toHaveLength(2);
  });

  it("bounds and counts request-route expansion with 400 requests and 400 matching routes", async () => {
    const web = await checkout("web", 1, { "client.js": 'fetch("/orders");\n'.repeat(400) });
    const api = await checkout("api", 2, { "server.js": 'app.get("/orders", get);\n'.repeat(400) });
    const evidence = await collect([web.member, api.member]);
    const retained = evidence.requests.reduce((sum, request) => sum + request.matches.length, 0);
    expect(retained).toBeLessThanOrEqual(8_000);
    expect(evidence.pairs).toEqual({ discovered: 160_000, retained, deferred: 160_000 - retained });
    expect(evidence.requests.at(-1)).toMatchObject({ hasOverlappingRoutes: true, deferredMatches: 400, matchingMembers: 1 });
    expect(evidence.requests[0]?.matches[0]?.routeMatch).toBe("ambiguous");
    expect(buildRelationshipCandidates(evidence)).toEqual([]);
  });

  it("keeps stale captured line ranges visible without attributing shifted requests to them", async () => {
    const original = "showInvoices();";
    const invoices = feature("Invoice", lines("client.ts", 1));
    invoices.evidence[0]!.capture = {
      state: "captured", contentHash: contentHash(original),
      snapshot: { commit: "0123456789ab", clean: true }, capturedAt: "2026-12-01T00:00:00.000Z",
    };
    const web = await checkout("web", 1, { "client.ts": 'fetch("/orders");\r\n' + original }, [invoices]);
    const api = await checkout("api", 2, { "server.js": 'app.get("/orders", get);' }, [feature("Orders", lines("server.js", 1))]);
    const evidence = await collect([web.member, api.member]);
    expect(evidence.requests[0]?.caller.attribution).toMatchObject({
      kind: "unresolved", staleLineReferences: [{ featureId: invoices.featureId, reference: lines("client.ts", 1) }],
    });
    expect(buildRelationshipCandidates(evidence)).toEqual([]);
  });

  it("keeps Express registration order ambiguous even when the static route ranks first", async () => {
    const web = await checkout("web", 1, { "client.ts": 'fetch("/orders/latest");' }, [feature("Client", lines("client.ts", 1))]);
    const api = await checkout("api", 2, { "server.js": 'app.get("/orders/:id", byId);\napp.get("/orders/latest", latest);' },
      [feature("By id", lines("server.js", 1)), feature("Latest", lines("server.js", 2))]);
    const evidence = await collect([web.member, api.member]);
    expect(evidence.requests[0]?.matches.map(({ route, routeMatch }) => [route.path, routeMatch])).toEqual([
      ["/orders/latest", "ambiguous"], ["/orders/:id", "ambiguous"],
    ]);
    expect(buildRelationshipCandidates(evidence)).toEqual([]);
  });

  it("reads named Next App Router method re-exports and distinguishes unknown coverage", async () => {
    const web = await checkout("web", 1, { "client.ts": [
      'fetch("/orders");', 'fetch("/orders", { method: "POST" });', 'fetch("/unknown");',
    ].join("\n") }, [feature("Client", lines("client.ts", 1, 3))]);
    const api = await checkout("api", 2, {
      "app/orders/route.ts": 'export { POST } from "./handler";',
      "app/unknown/route.ts": 'export * from "./handler";',
    }, [feature("Orders", lines("app/orders/route.ts", 1)), feature("Unknown", lines("app/unknown/route.ts", 1))]);
    const evidence = await collect([web.member, api.member]);
    expect(evidence.requests.map(({ matches }) => matches.map(({ route }) => [route.method, route.methodCoverage]))).toEqual([
      [], [["POST", undefined]], [[null, "unknown"]],
    ]);
    expect(buildRelationshipCandidates(evidence).map(({ to }) => to.feature.name)).toEqual(["Orders"]);
  });

  it("uses the FastAPI function for attribution and retains the decorator location", async () => {
    const web = await checkout("web", 1, { "client.ts": 'fetch("/orders");' }, [feature("Client", lines("client.ts", 1))]);
    const api = await checkout("api", 2, { "main.py": '@app.get("/orders")\ndef orders():\n    return []\n' },
      [feature("Orders", symbol("main.py", "orders"))]);
    const evidence = await collect([web.member, api.member]);
    expect(evidence.requests[0]?.matches[0]?.callee).toMatchObject({ line: 1, anchor: symbol("main.py", "orders") });
    expect(buildRelationshipCandidates(evidence)).toHaveLength(1);
  });

  it("chooses a deterministic same-key sample from two corroborated calls on one line", async () => {
    const web = await checkout("web", 1, { "client.ts": 'const load = () => { axios.get("/orders", { baseURL: first }); axios.get("/orders", { baseURL: second }); };' },
      [feature("Client", symbol("client.ts", "load"))]);
    const api = await checkout("api", 2, { "server.js": 'app.get("/orders", get);' }, [feature("Orders", lines("server.js", 1))]);
    const input: CollectRelationshipEvidenceInput = {
      workspaceId: "workspace", location: null, members: [web.member, api.member],
      serviceBindings: ["first", "second"].map((value) => ({
        callerProjectId: id(1), destination: { kind: "configured-base", value }, calleeProjectId: id(2), pathPrefix: "/",
      })),
    };
    const normal = await collectWorkspaceRelationshipEvidence(input);
    const reversed = await collectWorkspaceRelationshipEvidence(input, { readSurface: async (...args) => {
      const surface = await readHttpSurface(...args);
      return { ...surface, calls: surface.calls.reverse() };
    } });
    expect(buildRelationshipCandidates(reversed)).toEqual(buildRelationshipCandidates(normal));
    expect(buildRelationshipCandidates({ ...normal, requests: [...normal.requests].reverse() }))
      .toEqual(buildRelationshipCandidates(normal));
    expect(buildRelationshipCandidates(normal)[0]?.observations[0]?.call.destination).toEqual({ kind: "configured-base", value: "first" });
    expect(normal.requests.map(({ call }) => call.destination)).toEqual([
      { kind: "configured-base", value: "first" }, { kind: "configured-base", value: "second" },
    ]);
  });

  it("tries a lower-ranked complete sample when a corroborated sample with 20 alternatives is too large", async () => {
    const file = "client.ts";
    const web = await checkout("web", 1, { [file]: 'fetch("https://prod.example/orders");\nfetch("/simple");' },
      [feature("Client", lines(file, 1, 2))]);
    const api = await checkout("api", 2, { "server.js": 'app.get("/orders", orders);\napp.get("/simple", simple);' },
      [feature("Orders", lines("server.js", 1, 2))]);
    const other = await checkout("other", 3, { "server.js": 'app.get("/orders", other);\n'.repeat(20) });
    const evidence = await collect([web.member, api.member, other.member], {
      serviceBindings: [{ callerProjectId: id(1), destination: { kind: "origin", value: "https://prod.example" }, calleeProjectId: id(2) }],
    });
    const candidates = buildRelationshipCandidates(evidence);
    expect(candidates[0]?.observations[0]?.alternativeRoutes).toHaveLength(20);
    const selected = selectRelationshipCandidates(candidates, { tokens: 600 });
    expect(selected.candidates[0]?.details.map(({ call }) => call.path)).toEqual(["/simple"]);
    expect(selected.deferredForTokens).toBe(0);
    expect(selected.omittedDetails).toBe(1);
  });

  it("selects whole observations within a member budget before its first Feature map exists", async () => {
    const web = await checkout("web", 1, { "client.ts": 'fetch("/orders");\nfetch("/orders");' });
    const api = await checkout("api", 2, { "server.js": 'app.get("/orders", get);' }, [feature("Orders", lines("server.js", 1))]);
    const evidence = await collect([web.member, api.member]);
    expect(buildRelationshipCandidates(evidence)).toEqual([]);
    const selection = selectRelationshipObservations(evidence, { memberIdentity: web.member.identity, tokens: 600, observations: 1 });
    expect(selection).toMatchObject({ discovered: 2, deferred: 1, truncated: true });
    expect(selection.observations).toHaveLength(1);
    expect(selection.observations[0]!.matches).toHaveLength(1);
    expect(JSON.parse(selection.text)).toEqual(selection.observations[0]);
    expect(estimateTokens(selection.text)).toBeLessThanOrEqual(600);
    expect(selectRelationshipObservations(evidence, { tokens: 0 })).toMatchObject({ text: "", deferred: 2 });
  });

  it("aborts during Connection placement without scheduling another group or citation", async () => {
    const from = feature("From", lines("client.ts", 1));
    const to = feature("To", lines("server.ts", 1));
    const web = await checkout("web", 1, { "client.ts": 'fetch("/orders");' }, [from]);
    const api = await checkout("api", 2, { "server.ts": 'app.get("/orders", get);' }, [to]);
    const capture = { state: "captured", contentHash: "hash", snapshot: { commit: "0123456789ab", clean: true },
      capturedAt: "2026-12-01T00:00:00.000Z" } as const;
    const connection: Connection = {
      connectionId: ConnectionIdSchema.parse(id(8)), verb: "calls", note: "",
      from: { kind: "feature", projectId: id(1), featureId: from.featureId },
      to: { kind: "feature", projectId: id(2), featureId: to.featureId },
      evidence: [{ projectId: id(1), reference: lines("client.ts", 1), capture },
        { projectId: id(2), reference: lines("server.ts", 1), capture }],
    };
    await writeFile(join(root, WORKSPACE_MAP_FILE), serializeWorkspaceMap({
      schemaVersion: 4, externals: [], connections: [connection], handOvers: [],
    }));
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const opening = Promise.withResolvers<EvidencePlacement>();
    const place = vi.fn();
    const openPlacement = vi.fn(() => {
      started.resolve();
      return opening.promise;
    });
    const collecting = collectWorkspaceRelationshipEvidence({
      workspaceId: "workspace", members: [web.member, api.member], location: root, signal: controller.signal,
    }, { connectionDrift: { openPlacement } });
    const rejected = expect(collecting).rejects.toMatchObject({ name: "AbortError" });
    await started.promise;
    controller.abort();
    await rejected;
    opening.resolve({ place } as unknown as EvidencePlacement);
    expect(openPlacement).toHaveBeenCalledExactlyOnceWith({ cwd: web.path, wikiDir: web.wiki }, controller.signal);
    expect(place).not.toHaveBeenCalled();
  });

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
    const files = {
      "app/items/[...rest]/route.ts": "export const GET = rest;",
      "app/items/[id]/route.ts": "export const GET = byId;",
      "app/items/[name]/route.ts": "export const GET = byName;",
      "app/items/latest/route.ts": "export const GET = latest;\nexport const POST = update;",
    };
    const api = await checkout("api", 2, files, [feature("Serve items", ...Object.keys(files).map((file) => lines(file, 1)))]);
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

  it("audit: a required catch-all is not a certain match for an empty suffix", async () => {
    const web = await checkout("web", 1, { "client.js": 'fetch("/required");' });
    const api = await checkout("api", 2, {
      "app/required/[...slug]/route.ts": "export const GET = () => new Response();",
    });
    const members = [web.member, api.member];
    const evidence = await collect(members);
    expect(evidence.requests[0]!.matches).toHaveLength(0);
    const chart = await readApiCalls(members);
    expect(chart.calls.map(c => c.certainty)).not.toContain("certain");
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
    const unresolvedRoutes = [["exact", "unresolved"], ["exact", "unresolved"]];
    expect(withoutBindings.requests.map(({ matches }) => matches.map(({ routeMatch, serviceResolution }) => [routeMatch, serviceResolution])))
      .toEqual([unresolvedRoutes, unresolvedRoutes, [], [], unresolvedRoutes, []]);
    expect(buildRelationshipCandidates(withoutBindings)).toEqual([]);
    const serviceBindings = [
      { callerProjectId: id(1), destination: { kind: "origin", value: "https://api.example" } as const, calleeProjectId: id(2) },
      { callerProjectId: id(1), destination: { kind: "configured-base", value: "settings.base" } as const, calleeProjectId: id(2), pathPrefix: "/" },
    ];
    const withBindings = await collect(members, { serviceBindings });
    expect(withBindings.requests.slice(1, 4).map(({ matches }) => matches.map(({ serviceResolution }) => serviceResolution))).toEqual(
      [["corroborated", "unresolved"], ["corroborated", "unresolved"], []],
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
