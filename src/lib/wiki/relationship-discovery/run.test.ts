import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decorateAgent } from "@/lib/agents/agent";
import { AGENTS } from "@/lib/agents/catalog";
import { createDeepSeekAgent } from "@/lib/agents/deepseek";
import type { ModelTurnRequest } from "@/lib/agents/runtime/contract";
import { createNativeAgent } from "@/lib/agents/runtime/native-agent";
import { estimateTokens } from "@/lib/agents/token-usage";
import { sourceFingerprint } from "@/lib/code/hash";
import { addProject, removeProject } from "@/lib/projects/registry";
import { createWorkspace } from "@/lib/projects/workspaces";
import { isRunInFlight } from "@/lib/runs/run-model";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import { parseProjectId } from "@/lib/wiki/placement/policy";
import { featureMapPath, wikiPolicyPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import { collectWorkspaceRelationshipEvidence } from "@/lib/wiki/workspace/relationship-evidence";
import { readHttpSurface } from "@/lib/wiki/workspace/http-routes";
import { ConnectionIdSchema, serializeWorkspaceMap, type Connection } from "@/lib/wiki/workspace/workspace-map-file";
import { workspaceMapPath } from "@/lib/wiki/workspace/workspace-map-store";
import { answer, callTools, createFakeAgent, createScriptedModel, type ScriptedTurn } from "@/test/agents";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import type { Decision, DiscoveryRow } from "./proposal";
import { cancelDiscoveryRun, discardDiscoveryRun, prepareDiscoveryStart, readDiscoveryProposal, readDiscoveryRun, startDiscoveryRun } from "./run";

let root: string;
const runs = new Map<string, string>();
beforeEach(async () => {
  root = await scratchDir("discovery-run-");
  vi.stubEnv("HOME", join(root, "home"));
  vi.stubEnv("USERPROFILE", join(root, "home"));
  vi.stubEnv("CODEWIKI_TARGET", join(root, "unregistered"));
});
afterEach(async () => {
  for (const [workspaceId, runId] of runs) {
    if (readDiscoveryRun(workspaceId)) discardDiscoveryRun(workspaceId, runId);
    await vi.waitFor(() => expect(readDiscoveryRun(workspaceId)).toBeNull());
  }
  runs.clear();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const id = (index: number) => parseProjectId(String(index).padStart(26, "0"))!;
const reference = (path: string, line: number): ReferenceAnchor => ({ kind: "lines", path, lines: [line, line] });
const feature = (label: string, anchor: ReferenceAnchor) => ({
  ...testFeature(label),
  evidence: [{ reference: anchor, capture: { state: "uncaptured" as const } }],
});

async function member(name: string, project: number, sources: Record<string, string>, features?: ReturnType<typeof feature>[]) {
  const path = join(root, name);
  const wiki = join(path, WIKI_DIR);
  await mkdir(wiki, { recursive: true });
  await addProject({ path, name });
  await writeFile(wikiPolicyPath(wiki), JSON.stringify({ project: { id: id(project) } }));
  for (const [file, content] of Object.entries(sources)) await writeFile(join(path, file), content);
  if (features) await writeFile(featureMapPath(wiki), serializeFeatureMap(testMap(features)));
  return { path, wiki, projectId: id(project), features };
}

const clientSource = (destination = "/orders") => `fetch("${destination}");\n`;
const serverSource = 'app.get("/orders", orders);\n';
async function shop(options: {
  destination?: string; fileOnly?: boolean; ambiguous?: boolean; extras?: boolean;
  label?: string; source?: string; anchor?: ReferenceAnchor;
  server?: { file: string; source: string; anchor: ReferenceAnchor };
} = {}) {
  const web = await member("web", 1, { "Client.ts": options.source ?? clientSource(options.destination) }, [
    feature(options.label ?? "Place order", options.anchor ?? (options.fileOnly
      ? { kind: "file", path: "Client.ts" }
      : reference("Client.ts", 1))),
  ]);
  const server = options.server ?? {
    file: "Server.js",
    source: serverSource + (options.ambiguous ? serverSource.replace("orders);", "replacement);") : ""),
    anchor: reference("Server.js", 1),
  };
  const api = await member("api", 2, { [server.file]: server.source }, [feature("Accept order", server.anchor)]);
  const extra = options.extras ? await Promise.all([
    member("partial", 3, {}, []),
    member("missing-map", 4, {}),
    member("removed", 5, {}),
  ]) : [];
  const location = join(root, "shop");
  const workspace = await createWorkspace({
    name: "Shop", members: [web.path, api.path, ...extra.map(({ path }) => path)], location,
  });
  const map = workspaceMapPath(location);
  await writeFile(map, '{ "schemaVersion": 1, "externals": [] }\r\n');
  return { web, api, workspace, extra, map, tracked: [map, featureMapPath(web.wiki), featureMapPath(api.wiki)] };
}

const signal = () => new AbortController().signal;
const snapshotBytes = (paths: string[]) => Promise.all(paths.map((path) => readFile(path)));

function native(turns: ScriptedTurn[]) {
  const model = createScriptedModel(turns);
  const createExecutor = vi.fn(() => { throw new Error("Repository tools are outside the discovery boundary"); });
  const agent = createNativeAgent({
    id: "fixture",
    adapter: model,
    repositoryTools: { definitions: [], createExecutor, observe: () => ({ outcome: "error" }) },
    sleep: async () => {},
  });
  return { agent, model, createExecutor };
}

type PromptRow = Pick<DiscoveryRow, "candidateId" | "evidence" | "from" | "to">;
function roster(request: ModelTurnRequest): PromptRow[] {
  const message = request.messages.find(({ role }) => role === "user");
  return JSON.parse(message!.content!.split("\n").at(-1)!);
}

const decide = (row: PromptRow, decision: Decision["decision"] = "connection"): Decision => ({
  candidateId: row.candidateId,
  evidenceIds: [row.evidence[0]!.id],
  justification: "The relative request and handler both use GET /orders.",
  decision,
});
const decisions = (...rows: Decision[]) => answer(JSON.stringify({ decisions: rows }), { inputTokens: 500, outputTokens: 80 });
const judge: ScriptedTurn = (request) => decisions(...roster(request).map((row) => decide(row)));
const readCall = (row: PromptRow, side: "caller" | "route" = "caller") => ({
  id: `read-${side}`, name: "read_relationship_evidence",
  arguments: JSON.stringify({ candidateId: row.candidateId, evidenceId: row.evidence[0]!.id, side }),
});

function start(...args: Parameters<typeof startDiscoveryRun>) {
  const run = startDiscoveryRun(...args);
  runs.set(run.workspaceId, run.id);
  return run;
}
async function finished(workspaceId: string) {
  await vi.waitFor(() => {
    const run = readDiscoveryRun(workspaceId);
    expect(run).not.toBeNull();
    expect(isRunInFlight(run!.phase)).toBe(false);
  }, { timeout: 5_000 });
  return readDiscoveryRun(workspaceId)!;
}

describe("Relationship Discovery Run", () => {
  it("seals the FastAPI decorator and retains the handler symbol as the route dependency", async () => {
    const source = '@app.get("/orders")\r\ndef orders():\r\n    return []\r\n';
    const handler: ReferenceAnchor = { kind: "symbol", path: "main.py", symbol: "orders" };
    const { workspace } = await shop({ server: { file: "main.py", source, anchor: handler } });
    const { agent, model } = native([(request) => callTools(readCall(roster(request)[0]!, "route")), judge]);
    const run = start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const done = await finished(workspace.id);
    const row = done.proposal?.rows[0];
    expect(row).toMatchObject({
      committable: true,
      evidence: [{ route: { symbol: "orders", attribution: "symbol", line: 1 },
        previews: { route: '@app.get("/orders")' } }],
    });
    const dependency = readDiscoveryProposal(workspace.id, run.id)?.dependencies.get(row!.candidateId)?.pairs.get(row!.evidenceIds[0]!);
    expect(dependency?.route).toMatchObject({
      reference: handler,
      excerptReference: reference("main.py", 1),
      fingerprint: sourceFingerprint(source),
    });
    const tool = model.requests[1]!.messages.find(({ role }) => role === "tool");
    expect(JSON.parse(tool!.content!).untrustedSource).toBe('@app.get("/orders")\r');
  });

  it("seals the Express method and path when the inline handler is longer than the excerpt limit", async () => {
    const source = 'app.get("/orders", (req, res) => {\r\n' + "  // optional context\r\n".repeat(120) + "  res.send([]);\r\n});\r\n";
    const { workspace } = await shop({ server: { file: "Server.js", source, anchor: reference("Server.js", 1) } });
    const { agent, model } = native([(request) => callTools(readCall(roster(request)[0]!, "route")), judge]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const done = await finished(workspace.id);
    expect(done.diagnostics.gaps).not.toContainEqual(expect.objectContaining({ kind: "observation-outside-excerpt" }));
    expect(done.proposal?.rows[0]).toMatchObject({
      committable: true,
      evidence: [{ previews: { route: 'app.get("/orders"', routeTruncated: true } }],
    });
    const tool = model.requests[1]!.messages.find(({ role }) => role === "tool");
    expect(JSON.parse(tool!.content!)).toMatchObject({ untrustedSource: 'app.get("/orders"', truncated: true });
  });

  it("preserves only the parsed HTTP path positions in prompts, previews and sealed reads", async () => {
    const { workspace } = await shop({
      source: 'fetch("/orders", { headers: { "x-local": "/orders", "x-note": "[/home/reviewer/private.ts]" } });',
      server: {
        file: "Server.js",
        source: 'app.get("/orders", (req, res) => res.send("/orders"));',
        anchor: reference("Server.js", 1),
      },
    });
    const { agent, model } = native([(request) => {
      const row = roster(request)[0]!;
      return callTools(readCall(row, "caller"), readCall(row, "route"));
    }, judge]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const done = await finished(workspace.id);
    const previews = done.proposal?.rows[0]?.evidence[0]?.previews;
    expect(previews).toMatchObject({ caller: expect.stringContaining('fetch("/orders"'), route: 'app.get("/orders"' });
    expect(roster(model.requests[0]!)[0]?.evidence[0]?.previews).toEqual(previews);
    const toolCode = model.requests[1]!.messages.flatMap((message) =>
      message.role === "tool" ? [JSON.parse(message.content).untrustedSource as string] : []);
    expect(toolCode).toHaveLength(2);
    expect(toolCode[0]).toContain('fetch("/orders", { headers: { "x-local": "[path]"');
    expect(toolCode[0]).not.toContain("/home/reviewer");
    expect(toolCode[1]).toContain('app.get("/orders", (req, res) => res.send("[path]"))');
    for (const code of toolCode) expect(code.match(/\/orders/g)).toHaveLength(1);
  });

  it("keeps the pathname of an absolute HTTP literal while withholding its credentials, origin and query", async () => {
    const { workspace } = await shop({
      source: 'fetch("https://alice:password@private.example/orders?token=credential#fragment");',
    });
    const { agent, model } = native([(request) => callTools(readCall(roster(request)[0]!)), judge]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const run = await finished(workspace.id);
    expect(run.proposal?.rows[0]?.evidence[0]).toMatchObject({
      requestPath: "/orders",
      previews: { caller: 'fetch("[destination]/orders")' },
    });
    const serialization = JSON.stringify({ requests: model.requests, snapshot: run });
    for (const privateValue of ["alice", "password", "private.example", "credential", "fragment"]) {
      expect(serialization).not.toContain(privateValue);
    }
  });

  it("redacts Markdown-delimited POSIX, drive and UNC paths before the provider and in the final snapshot", async () => {
    const secrets = ["/home/reviewer/project/private.ts", "C:\\Users\\Private Name\\drive.ts", "\\\\host\\share\\unc.ts", "/private/link.ts"];
    const label = `See [${secrets[0]}] [${secrets[1]}] [${secrets[2]}] [more](${secrets[3]})`;
    const { workspace } = await shop({ label });
    const api = AGENTS.find(({ id }) => id === "deepseek")!.api!;
    const bodies: ModelTurnRequest[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const wire = JSON.parse(String(init?.body)) as ModelTurnRequest;
      bodies.push(wire);
      return Response.json({ choices: [{ finish_reason: "stop", message: {
        content: JSON.stringify({ decisions: [{ ...decide(roster(wire)[0]!), justification: `${label} /orders` }] }),
      } }] });
    };
    const agent = createDeepSeekAgent({ api, model: api.defaultModel, apiKey: "fixture", fetchImpl, effort: "none" });
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const run = await finished(workspace.id);
    const prompted = roster(bodies[0]!)[0]!;
    const published = run.proposal!.rows[0]!;
    for (const secret of secrets) {
      expect(bodies[0]!.messages.find(({ role }) => role === "user")!.content).not.toContain(JSON.stringify(secret).slice(1, -1));
      expect(prompted.from.featureName).not.toContain(secret);
      expect(published.from.featureName).not.toContain(secret);
      expect(published.justification).not.toContain(secret);
    }
    expect(published.justification).not.toContain("/orders");
    expect(published.evidence[0]?.requestPath).toBe("/orders");
    expect(prompted.evidence[0]?.routePath).toBe("/orders");
  });

  it("shows the observed call late in a long symbol in both the preview and sealed tool result", async () => {
    const source = "export function placeOrder() {\r\n" + "  // résumé: context before the call.\r\n".repeat(100) +
      '  return fetch("/orders", { method: "GET" });\r\n}\r\n';
    const { workspace } = await shop({ source, anchor: { kind: "symbol", path: "Client.ts", symbol: "placeOrder" } });
    const { agent, model } = native([(request) => callTools(readCall(roster(request)[0]!)), judge]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const run = await finished(workspace.id);
    expect(run.proposal?.rows[0]).toMatchObject({
      committable: true,
      evidence: [{ caller: { line: 102 }, previews: { caller: expect.stringContaining("fetch("), callerTruncated: true } }],
    });
    const tool = model.requests[1]!.messages.find(({ role }) => role === "tool");
    expect(JSON.parse(tool!.content!).untrustedSource).toContain("fetch(");
    expect(JSON.parse(tool!.content!).untrustedSource).not.toContain("résumé");
  });

  it("records a source gap when the observed call cannot fit inside a sealed excerpt", async () => {
    const source = 'export function placeOrder() { return fetch("/orders", { /*' + "x".repeat(1_700) + '*/ method: "GET" }); }';
    const { workspace } = await shop({ source, anchor: { kind: "symbol", path: "Client.ts", symbol: "placeOrder" } });
    const { agent, model } = native([judge]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const run = await finished(workspace.id);
    expect(run.diagnostics.gaps).toContainEqual({ kind: "observation-outside-excerpt", member: "web", path: "Client.ts" });
    expect(run.proposal?.rows[0]).toMatchObject({ committable: false, evidence: [] });
    expect(model.requests).toHaveLength(0);
  });

  it("reports a fully searched GET /missing as unmatched and separate from incomplete routing or ownership", async () => {
    const { workspace } = await shop({ destination: "/missing" });
    const { agent, model } = native([]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const run = await finished(workspace.id);
    expect(run.diagnostics).toMatchObject({ discovered: 0, unmatchedRequests: 1, unresolvedRequests: 0, unresolvedOwnership: 0 });
    expect(run.diagnostics.gaps).toContainEqual({ kind: "unmatched-request", member: "web", path: "Client.ts", line: 1 });
    expect(model.requests).toHaveLength(0);
  });

  it("publishes an inferred Connection with exact private dependencies and a redacted public snapshot", async () => {
    const { workspace, web, tracked } = await shop();
    const before = await snapshotBytes(tracked);
    const { agent, model, createExecutor } = native([judge]);
    const basis = await prepareDiscoveryStart(workspace.id, signal());
    const run = start({ ...basis, agent });
    const done = await finished(workspace.id);
    expect(done).toMatchObject({
      phase: "complete",
      diagnostics: { discovered: 1, evaluated: 1, validated: 1, lowerBound: false },
      usage: { requests: 1, providerInputTokens: 500, providerOutputTokens: 80 },
      proposal: { rows: [{ decision: "connection", committable: true, ownershipConfirmed: false, reason: expect.stringContaining("Approving asserts") }] },
    });
    expect(done.usage.estimatedInputTokens).toBe(estimateTokens(JSON.stringify(model.requests[0])));
    const row = done.proposal!.rows[0]!;
    const internal = readDiscoveryProposal(workspace.id, run.id)!;
    expect(internal.basis).toEqual(basis.basis);
    expect(internal.dependencies.get(row.candidateId)?.pairs.get(row.evidenceIds[0]!)).toMatchObject({
      caller: { fingerprint: sourceFingerprint(clientSource()), reference: { path: "Client.ts" }, projectId: web.projectId },
    });
    expect(JSON.stringify(done)).not.toContain(sourceFingerprint(clientSource()));
    expect(JSON.stringify(done)).not.toContain(internal.basis.definitionFingerprint);
    expect(JSON.stringify(done)).not.toContain(JSON.stringify(root).slice(1, -1));
    expect(createExecutor).not.toHaveBeenCalled();
    expect(await snapshotBytes(tracked)).toEqual(before);
    expect(() => start({ ...basis, agent })).toThrow("awaits review");
    discardDiscoveryRun(workspace.id, run.id);
    expect(readDiscoveryProposal(workspace.id, run.id)).toBeNull();
    expect(await snapshotBytes(tracked)).toEqual(before);
  });

  it.each([
    ["unresolved ownership", { destination: "https://remote.example/orders" }, "connection", "Destination ownership"],
    ["file-only attribution", { fileOnly: true }, "connection", "File-only attribution"],
    ["ambiguous routing", { ambiguous: true }, "connection", "preferred HTTP route"],
    ["Hand-over", {}, "hand-over", "user Hand-over"],
  ] as const)("keeps %s non-committable with a reason", async (_name, options, decision, reason) => {
    const { workspace } = await shop(options);
    const { agent } = native([(request) => decisions(decide(roster(request)[0]!, decision))]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    expect((await finished(workspace.id)).proposal?.rows[0]).toMatchObject({
      decision, committable: false, ownershipConfirmed: false, reason: expect.stringContaining(reason),
    });
  });

  it("marks corroborated ownership confirmed when the collector has a caller-scoped binding", async () => {
    const { workspace, web, api } = await shop({ destination: "https://remote.example/orders" });
    const { agent } = native([judge]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent }, (input) => collectWorkspaceRelationshipEvidence({
      ...input,
      serviceBindings: [{
        callerProjectId: web.projectId,
        calleeProjectId: api.projectId,
        destination: { kind: "origin", value: "https://remote.example" },
      }],
    }));
    expect((await finished(workspace.id)).proposal?.rows[0]).toMatchObject({
      committable: true, ownershipConfirmed: true, reason: null,
    });
  });

  it.each([false, true])("skips held calls (unverified=%s) without rewriting the asserted Connection", async (unverified) => {
    const { workspace, web, api, map, tracked } = await shop();
    const connection: Connection = {
      connectionId: ConnectionIdSchema.parse("00000000000000000000000003"),
      from: { kind: "feature", projectId: web.projectId, featureId: web.features![0]!.featureId },
      to: { kind: "feature", projectId: api.projectId, featureId: api.features![0]!.featureId },
      verb: "calls", note: "Keep the human assertion.", evidence: [],
      ...(unverified && { unverified: true }),
    };
    await writeFile(map, serializeWorkspaceMap({ schemaVersion: 4, connections: [connection], handOvers: [], externals: [] }));
    const before = await snapshotBytes(tracked);
    const { agent, model } = native([]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const run = await finished(workspace.id);
    expect(run.proposal?.rows).toEqual([]);
    expect(run.diagnostics).toMatchObject({ duplicateApproved: unverified ? 0 : 1, duplicateUnverified: unverified ? 1 : 0 });
    expect(model.requests).toHaveLength(0);
    expect(await snapshotBytes(tracked)).toEqual(before);
  });

  it("reports missing member and partial map gaps, scan truncation, and deterministic selection", async () => {
    const { workspace, extra } = await shop({ extras: true });
    await removeProject(extra[2]!.path);
    const input = await prepareDiscoveryStart(workspace.id, signal());
    const collect: typeof collectWorkspaceRelationshipEvidence = (input) => collectWorkspaceRelationshipEvidence(input, {
      readSurface: async (cwd, options) => {
        const surface = await readHttpSurface(cwd, options);
        return { ...surface, truncated: cwd === extra[0]!.path };
      },
    });
    const { agent } = native([judge, judge]);
    const first = start({ ...input, agent }, collect);
    const a = await finished(workspace.id);
    expect(a.diagnostics).toMatchObject({
      lowerBound: true,
      gaps: expect.arrayContaining([
        { kind: "missing-feature-map", member: "missing-map" },
        { kind: "missing-member", member: "removed" },
        { kind: "partial-feature-map", member: "partial" },
        { kind: "incomplete-scan", member: "partial" },
      ]),
    });
    expect(a.proposal?.rows[0]).toMatchObject({ committable: false, reason: expect.stringContaining("ownership") });
    discardDiscoveryRun(workspace.id, first.id);
    start({ ...input, members: [...input.members].reverse(), agent }, collect);
    const b = await finished(workspace.id);
    expect(b.proposal).toEqual(a.proposal);
    expect(b.diagnostics).toEqual(a.diagnostics);
  });

  it("shares the wire allowance across transient attempts, tool continuations and Zod retries", async () => {
    const { workspace } = await shop();
    const { agent, model } = native([
      { kind: "transient", cause: "rate-limit", message: "retry" },
      (request) => callTools(readCall(roster(request)[0]!)),
      answer('{"decisions":[{"decision":null}]}'),
      judge,
    ]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const run = await finished(workspace.id);
    expect(run.diagnostics).toMatchObject({ evaluated: 1, validated: 1, budgetStop: null });
    expect(run.usage).toMatchObject({ calls: 2, requests: 4, providerInputTokens: 500, providerOutputTokens: 80 });
    expect(run.usage.estimatedInputTokens).toBe(model.requests.reduce((sum, request) => sum + estimateTokens(JSON.stringify(request)), 0));
    expect(run.usage.estimatedInputTokens).toBeLessThanOrEqual(32_000);
    expect(model.requests.every((request) => request.maxOutputTokens === 4_096)).toBe(true);
    expect(model.requests[2]!.messages).toContainEqual(expect.objectContaining({ role: "tool", content: expect.stringContaining('"ok":true') }));
    expect(model.requests[3]!.tools).toBeNull();
  });

  it("defers the remaining candidates after four batches and keeps each selected pack inside its request budget", async () => {
    const paths = Array.from({ length: 150 }, (_value, i) => `/order-${i}`);
    const web = await member("web", 1, { "Client.ts": paths.map(clientSource).join("") },
      paths.map((path, i) => feature(`Request ${path}`, reference("Client.ts", i + 1))));
    const api = await member("api", 2, { "Server.js": paths.map((path) => `app.get("${path}", handler);\n`).join("") },
      paths.map((path, i) => feature(`Serve ${path}`, reference("Server.js", i + 1))));
    const workspace = await createWorkspace({ name: "Many routes", members: [web.path, api.path], location: join(root, "saved") });
    const { agent, model } = native([judge, judge, judge, judge]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const run = await finished(workspace.id);
    expect(run.diagnostics).toMatchObject({ discovered: paths.length, budgetStop: "request-limit" });
    expect(run.diagnostics.deferredByCalls).toBeGreaterThan(0);
    expect(run.diagnostics.evaluated + run.diagnostics.deferredByCalls).toBe(paths.length);
    expect(run.diagnostics.evaluated).toBe(run.diagnostics.validated);
    expect(model.requests).toHaveLength(4);
    expect(model.requests.every((request) => estimateTokens(JSON.stringify(request)) <= 8_000 && roster(request).length <= 30)).toBe(true);
    expect(new Set(run.proposal?.rows.map(({ candidateId }) => candidateId)).size).toBe(run.diagnostics.evaluated);
  });

  it("reports an oversized continuation and does not make a second request", async () => {
    const { workspace } = await shop();
    const { agent, model } = native([(request) => ({
      ...callTools(readCall(roster(request)[0]!)),
      providerState: { reasoning: "!".repeat(33_000) },
    })]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const run = await finished(workspace.id);
    expect(run.diagnostics).toMatchObject({ budgetStop: "input-limit", evaluated: 1, validated: 0 });
    expect(run.proposal?.rows[0]).toMatchObject({ decision: "undetermined", reason: expect.stringContaining("budget") });
    expect(model.requests).toHaveLength(1);
  });

  it("stops after four paid transient turns without an extra retry", async () => {
    const { workspace } = await shop();
    const { agent, model } = native([
      (request) => callTools(readCall(roster(request)[0]!)),
      ...Array.from({ length: 3 }, () => ({ kind: "transient", cause: "unavailable", message: "retry" } as const)),
    ]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const run = await finished(workspace.id);
    expect(run.diagnostics).toMatchObject({ budgetStop: "request-limit", unjudged: 1 });
    expect(model.requests).toHaveLength(4);
    expect(model.requests.at(-1)!.tools).toBeNull();
  });

  it("turns an omitted decision into an undetermined row", async () => {
    const { workspace } = await shop();
    const { agent } = native([decisions()]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const run = await finished(workspace.id);
    expect(run.proposal?.rows[0]).toMatchObject({ decision: "undetermined", reason: expect.stringContaining("omitted") });
    expect(run.diagnostics).toMatchObject({ evaluated: 1, validated: 0, unjudged: 1 });
  });

  it("retries a schema-valid answer whose evidence ID is outside its exact batch roster", async () => {
    const { workspace } = await shop();
    const { agent, model } = native([
      (request) => decisions({ ...decide(roster(request)[0]!), evidenceIds: ["e_" + "0".repeat(64)] }),
      judge,
    ]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const run = await finished(workspace.id);
    expect(model.requests).toHaveLength(2);
    expect(run.diagnostics).toMatchObject({ evaluated: 1, validated: 1 });
    expect(run.proposal?.rows[0]).toMatchObject({ committable: true, evidenceIds: [roster(model.requests[0]!)[0]!.evidence[0]!.id] });
  });

  it("keeps only three complete samples for a candidate and reports the two omissions", async () => {
    const paths = Array.from({ length: 5 }, (_value, i) => `/order-${i}`);
    const client = feature("Client", { kind: "lines", path: "Client.ts", lines: [1, paths.length] });
    const server = feature("Server", { kind: "lines", path: "Server.js", lines: [1, paths.length] });
    const web = await member("web", 1, { "Client.ts": paths.map(clientSource).join("") }, [client]);
    const api = await member("api", 2, { "Server.js": paths.map((path) => `app.get("${path}", handler);\n`).join("") }, [server]);
    const workspace = await createWorkspace({ name: "Samples", members: [web.path, api.path], location: join(root, "saved") });
    const { agent, model } = native([judge, judge]);
    const input = await prepareDiscoveryStart(workspace.id, signal());
    const first = start({ ...input, agent });
    const original = await finished(workspace.id);
    expect(original.proposal?.rows[0]).toMatchObject({ omittedSamples: 2, committable: true });
    expect(roster(model.requests[0]!)[0]!.evidence).toHaveLength(3);
    discardDiscoveryRun(workspace.id, first.id);
    start({ ...input, agent }, async (input) => {
      const result = await collectWorkspaceRelationshipEvidence(input);
      return { ...result, requests: [...result.requests].reverse() };
    });
    expect((await finished(workspace.id)).proposal).toEqual(original.proposal);
  });

  it("withholds a source changed after scanning and reports its gap", async () => {
    const { workspace, web } = await shop();
    const { agent, model } = native([]);
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent }, async (input) => {
      const evidence = await collectWorkspaceRelationshipEvidence(input);
      await writeFile(join(web.path, "Client.ts"), clientSource() + " ");
      return evidence;
    });
    const run = await finished(workspace.id);
    expect(run.diagnostics.gaps).toContainEqual({ kind: "changed-source", member: "web", path: "Client.ts" });
    expect(run.proposal?.rows[0]).toMatchObject({ committable: false, evidence: [], reason: expect.stringContaining("No complete") });
    expect(model.requests).toHaveLength(0);
  });

  it.each(["mcp", null] as const)("returns previews without spawning a CLI (%s)", async (toolChannel) => {
    const { workspace } = await shop();
    const agent = createFakeAgent({ respond: "never", toolChannel });
    start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    const run = await finished(workspace.id);
    expect(run.diagnostics).toMatchObject({ mode: "pack-only", unjudged: 1 });
    expect(run.proposal?.rows[0]).toMatchObject({
      committable: false, reason: expect.stringContaining("Insufficient evidence"),
      evidence: [{ previews: { caller: expect.stringContaining("fetch"), route: expect.stringContaining("app.get") } }],
    });
    expect(agent.calls).toEqual([]);
  });

  it.each(["scan", "retrieval", "Agent work"] as const)("cancels during %s without publishing a proposal or changing map bytes", async (stage) => {
    const { workspace, tracked } = await shop();
    const before = await snapshotBytes(tracked);
    const input = await prepareDiscoveryStart(workspace.id, signal());
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const choose = async () => { reached.resolve(); await resume.promise; };
    const { agent: nativeAgent } = native(stage === "Agent work"
      ? [async (request) => { await choose(); return judge(request, 0); }]
      : [(request) => callTools(readCall(roster(request)[0]!)), judge]);
    const agent = decorateAgent(nativeAgent, async (prompt, opts) => {
      if (stage !== "retrieval") return nativeAgent.invoke(prompt, opts);
      const toolset = opts.toolset!;
      return nativeAgent.invoke(prompt, {
        ...opts,
        toolset: {
          ...toolset,
          execute: async (name, raw) => {
            await choose();
            return toolset.execute(name, raw);
          },
        },
      });
    });
    const run = start({ ...input, agent }, async (input) => {
      if (stage === "scan") await choose();
      return collectWorkspaceRelationshipEvidence(input);
    });
    await reached.promise;
    expect(() => start({ ...input, agent })).toThrow("active");
    expect(cancelDiscoveryRun(workspace.id, run.id)?.phase).toBe("cancelling");
    resume.resolve();
    const cancelled = await finished(workspace.id);
    expect(cancelled).toMatchObject({ phase: "cancelled", proposal: null, usage: { requests: stage === "scan" ? 0 : 1 } });
    if (stage === "Agent work") {
      expect(cancelled.usage).toMatchObject({ providerInputTokens: 500, providerOutputTokens: 80 });
      expect(cancelled.usage.estimatedInputTokens).toBeGreaterThan(0);
    }
    expect(readDiscoveryProposal(workspace.id, run.id)).toBeNull();
    expect(await snapshotBytes(tracked)).toEqual(before);
  });

  it("discards in-flight work and rejects a stale run id", async () => {
    const { workspace, tracked } = await shop();
    const before = await snapshotBytes(tracked);
    const hold = Promise.withResolvers<void>();
    const { agent } = native([]);
    const run = start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent }, async (input) => {
      await hold.promise;
      return collectWorkspaceRelationshipEvidence(input);
    });
    expect(() => discardDiscoveryRun(workspace.id, "another-run")).toThrow("no longer current");
    discardDiscoveryRun(workspace.id, run.id);
    hold.resolve();
    await vi.waitFor(() => expect(readDiscoveryRun(workspace.id)).toBeNull());
    expect(await snapshotBytes(tracked)).toEqual(before);
  });

  it("releases an in-flight run discarded through a separately loaded module instance", async () => {
    const { workspace } = await shop();
    const input = await prepareDiscoveryStart(workspace.id, signal());
    const hold = Promise.withResolvers<void>();
    const { agent } = native([]);
    const run = start({ ...input, agent }, async (input) => {
      await hold.promise;
      return collectWorkspaceRelationshipEvidence(input);
    });
    vi.resetModules();
    const reloaded = await import("./run");
    expect(reloaded.discardDiscoveryRun).not.toBe(discardDiscoveryRun);
    expect(reloaded.readDiscoveryRun(workspace.id)?.id).toBe(run.id);
    reloaded.discardDiscoveryRun(workspace.id, run.id);
    hold.resolve();
    await vi.waitFor(() => expect(readDiscoveryRun(workspace.id)).toBeNull());
    const next = start({ ...input, agent }, async (input) => ({
      ...await collectWorkspaceRelationshipEvidence(input),
      requests: [],
    }));
    expect(next.id).not.toBe(run.id);
    expect(() => reloaded.discardDiscoveryRun(workspace.id, run.id)).toThrow("no longer current");
    expect(await finished(workspace.id)).toMatchObject({ id: next.id, phase: "complete" });
  });
});
