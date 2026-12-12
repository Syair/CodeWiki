import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decorateAgent } from "@/lib/agents/agent";
import { AGENTS } from "@/lib/agents/catalog";
import { createDeepSeekAgent } from "@/lib/agents/deepseek";
import type { ModelTurnRequest } from "@/lib/agents/runtime/contract";
import { createNativeAgent } from "@/lib/agents/runtime/native-agent";
import { estimateTokens } from "@/lib/agents/token-usage";
import { sourceFingerprint } from "@/lib/code/hash";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { addProject, removeProject } from "@/lib/projects/registry";
import { definitionPath } from "@/lib/projects/workspace-location";
import { createWorkspace, deleteWorkspace, moveWorkspace, resolveWorkspaceMembers, updateWorkspace } from "@/lib/projects/workspaces";
import { isRunInFlight } from "@/lib/runs/run-model";
import { DEFAULT_RETENTION_TTL_MS } from "@/lib/runs/run-ownership";
import { userStateLockDir } from "@/lib/util/user-state";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import { parseProjectId } from "@/lib/wiki/placement/policy";
import { featureMapPath, wikiPolicyPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import { collectWorkspaceRelationshipEvidence } from "@/lib/wiki/workspace/relationship-evidence";
import { judgeConnections } from "@/lib/wiki/workspace/connection-drift";
import { readHttpSurface } from "@/lib/wiki/workspace/http-routes";
import { readMapMember } from "@/lib/wiki/workspace/map-members";
import { agentChangeExternals } from "@/lib/wiki/workspace/workspace-map-agent";
import { readWorkspaceMap } from "@/lib/wiki/workspace/workspace-map-read";
import { ConnectionIdSchema, MAX_CONNECTIONS, serializeWorkspaceMap, type Connection, type External } from "@/lib/wiki/workspace/workspace-map-file";
import { readWorkspaceMapFile, workspaceMapPath, workspaceMapRevision } from "@/lib/wiki/workspace/workspace-map-store";
import { POST as postDecision } from "@/app/api/workspaces/relationship-discovery/decision/route";
import { answer, callTools, createFakeAgent, createScriptedModel, type ScriptedTurn } from "@/test/agents";
import { testFeature, testMap } from "@/test/feature-map";
import { fixedPlacement } from "@/test/fixed-placement";
import { scratchDir } from "@/test/scratch-dir";
import type { Decision, DiscoveryRow } from "./proposal";
import { cancelDiscoveryRun, discardDiscoveryRun, evaluateDiscoveryRun, prepareDiscoveryStart, readDiscoveryProposal, readDiscoveryRun, startDiscoveryRun } from "./run";

vi.mock("@/lib/fs/atomic-file", async (actual) => {
  const fs = await actual<typeof import("@/lib/fs/atomic-file")>();
  return { ...fs, atomicReplace: vi.fn(fs.atomicReplace) };
});

vi.mock("node:fs/promises", async (actual) => {
  const fs = await actual<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

let root: string;
const runs = new Map<string, string>();
beforeEach(async () => {
  root = await scratchDir("discovery-run-");
  vi.stubEnv("HOME", join(root, "home"));
  vi.stubEnv("USERPROFILE", join(root, "home"));
  vi.stubEnv("CODEWIKI_TARGET", join(root, "unregistered"));
});
afterEach(async () => {
  vi.mocked(atomicReplace).mockReset();
  vi.mocked(readFile).mockReset();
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

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", [
    "-c", "user.name=Discovery test", "-c", "user.email=test@example.invalid",
    "-c", "core.autocrlf=false", "-c", "commit.gpgSign=false", ...args,
  ], { cwd });

type ApprovalFixture = Awaited<ReturnType<typeof shop>>;
async function approvalShop(options: Parameters<typeof shop>[0] & { two?: boolean } = {}) {
  const fixture = await shop(options);
  const { web, api } = fixture;
  if (options.two) {
    await writeFile(join(web.path, "Other.ts"), clientSource());
    web.features!.push(feature("Repeat order", reference("Other.ts", 1)));
    await writeFile(featureMapPath(web.wiki), serializeFeatureMap(testMap(web.features!)));
  }
  for (const { path } of [web, api]) {
    git(path, "init", "-q", "-b", "main");
    git(path, "add", ".");
    git(path, "commit", "-q", "-m", "fixture");
  }
  return fixture;
}

function decisionRequest(id: string, body: unknown, signal?: AbortSignal) {
  return postDecision(new Request(`http://localhost/api/workspaces/relationship-discovery/decision?id=${id}`, {
    method: "POST", body: JSON.stringify(body), signal,
  }));
}

async function review(
  { workspace }: ApprovalFixture,
  { turn = judge, collect }: { turn?: ScriptedTurn; collect?: Parameters<typeof startDiscoveryRun>[1] } = {},
) {
  const { agent } = native([turn]);
  const run = start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent }, collect);
  const done = await finished(workspace.id);
  expect(done.phase).toBe("complete");
  const { rows, workspaceRevision } = done.proposal!;
  const body = {
    action: "approve" as const,
    runId: run.id,
    seenWorkspaceRevision: workspaceRevision,
    candidateIds: rows.map(({ candidateId }) => candidateId),
  };
  return {
    rows, body,
    approve: (overrides: Partial<typeof body> = {}, signal?: AbortSignal) =>
      decisionRequest(workspace.id, { ...body, ...overrides }, signal),
  };
}

function heldConnection(row: DiscoveryRow, unverified = false): Connection {
  const end = ({ projectId, featureId }: DiscoveryRow["from"]) => ({ kind: "feature" as const, projectId, featureId });
  return {
    connectionId: ConnectionIdSchema.parse("00000000000000000000000091"),
    from: end(row.from), to: end(row.to), verb: "calls", note: "Keep this reviewed note.", evidence: [],
    ...(unverified && { unverified: true }),
  };
}

const mapWith = (connections: Connection[]) => serializeWorkspaceMap({ schemaVersion: 4, connections, handOvers: [], externals: [] });
const realReplace = async () => (await vi.importActual<typeof import("@/lib/fs/atomic-file")>("@/lib/fs/atomic-file")).atomicReplace;
const QUEUE = { key: "queue:fixture", kind: "queue", name: "Fixture", note: "" } satisfies External;

async function pauseFinalMapRead(map: string) {
  const replace = await realReplace();
  const read = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).readFile;
  const captured = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.mocked(atomicReplace).mockImplementationOnce((path, text, options) => replace(path, text, {
    ...options,
    async beforeRename() {
      vi.mocked(readFile).mockImplementation(async (file, encoding) => {
        const bytes = await read(file, encoding);
        if (file === map) {
          vi.mocked(readFile).mockReset();
          captured.resolve();
          await resume.promise;
        }
        return bytes;
      });
      await options?.beforeRename?.();
    },
  }));
  return { captured: captured.promise, resume: resume.resolve };
}

// Every approval test builds two Git checkouts (approvalShop), runs discovery over
// them and reads their snapshots again to approve: 2-4 s here, past 5 s on a
// loaded Windows runner (COD-327).
const APPROVAL_TIMEOUT = 15_000;

describe("Relationship Discovery approval", { timeout: APPROVAL_TIMEOUT }, () => {
  it("writes a moved Workspace once, keeps existing Connections, and commits inferred rows in proposal order", async () => {
    const fixture = await approvalShop({ two: true });
    const { workspace, web, api, map, tracked } = fixture;
    const old = {
      connectionId: ConnectionIdSchema.parse("00000000000000000000000092"),
      from: { kind: "feature", projectId: api.projectId, featureId: api.features![0]!.featureId },
      to: { kind: "feature", projectId: web.projectId, featureId: web.features![0]!.featureId },
      verb: "calls", note: "Existing unverified assertion.", unverified: true,
      evidence: [{ projectId: api.projectId, reference: reference("Server.js", 1), capture: { state: "uncaptured" } }],
    } satisfies Connection;
    const approved = { ...old, connectionId: ConnectionIdSchema.parse("00000000000000000000000093"), verb: "triggers" as const };
    delete (approved as Partial<Connection>).unverified;
    await writeFile(map, mapWith([old, approved]));
    // Collection and approval both see the dirty checkout.
    await writeFile(join(web.path, "Client.ts"), clientSource().trimEnd() + "  \n");
    const { rows, body, approve } = await review(fixture);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ committable: true, ownershipConfirmed: false });
    const before = await snapshotBytes(tracked.slice(1));
    const moved = await moveWorkspace(workspace.id, join(root, "moved"));
    const newMap = workspaceMapPath(moved.location!);
    vi.mocked(atomicReplace).mockClear();
    const response = await approve({ candidateIds: [...body.candidateIds].reverse() });
    expect(response.status, await response.clone().text()).toBe(200);
    const saved = await readWorkspaceMapFile(moved.location!);
    expect(saved.status).toBe("ok");
    if (saved.status !== "ok") throw new Error("Expected a readable Workspace map");
    const { connections } = saved.file;
    expect(await response.json()).toEqual({
      approved: true, connectionIds: connections.slice(2).map(({ connectionId }) => connectionId), revision: saved.revision,
    });
    expect(connections.slice(0, 2)).toEqual([old, approved]);
    for (const [index, row] of rows.entries()) {
      const connection = connections[index + 2]!;
      expect(connection).toMatchObject({
        from: { kind: "feature", featureId: row.from.featureId }, to: { kind: "feature", featureId: row.to.featureId },
        verb: "calls", note: row.justification, evidence: [
          { capture: { state: "captured", snapshot: { clean: row.from.featureName !== "Place order" } } },
          { capture: { state: "captured" } },
        ],
      });
      expect(connection).not.toHaveProperty("unverified");
      expect(connection).not.toHaveProperty("ownershipConfirmed");
    }
    expect(vi.mocked(atomicReplace).mock.calls.map(([path]) => path)).toEqual([newMap]);
    expect(await snapshotBytes(tracked.slice(1))).toEqual(before);
    await expect(readFile(map)).rejects.toMatchObject({ code: "ENOENT" });
    const bytes = await readFile(newMap);
    expect((await approve()).status).toBe(404);
    expect(await readFile(newMap)).toEqual(bytes);
  });

  // Creates two Git histories, approves a Connection, and rereads Drift after a source edit.
  it("upgrades a legacy file, approves only the selected row and reads later Connection Drift", async () => {
    const fixture = await approvalShop({ two: true });
    const { rows, approve } = await review(fixture);
    expect(rows).toHaveLength(2);
    const client = rows.find(({ from }) => from.featureName === "Place order")!;
    const response = await approve({ candidateIds: [client.candidateId] });
    expect(response.status, await response.clone().text()).toBe(200);
    const { connectionIds } = await response.json();
    const saved = await readWorkspaceMapFile(fixture.workspace.location!);
    expect(saved).toMatchObject({ status: "ok", file: { schemaVersion: 4, connections: [{ connectionId: connectionIds[0] }] } });
    const members = await resolveWorkspaceMembers(fixture.workspace);
    const read = () => readWorkspaceMap(members, { member: null, feature: null }, fixture.workspace.location);
    expect((await read()).connections[0]?.verdict?.state).toBe("fresh");
    await writeFile(join(fixture.web.path, "Client.ts"), clientSource("/changed"));
    expect((await read()).connections[0]?.verdict?.state).toBe("stale");
  }, 15_000);

  it("captures both the FastAPI decorator and handler and detects decorator-only Drift", async () => {
    const source = '@app.get("/orders")\r\ndef orders():\r\n    return []\r\n';
    const handler: ReferenceAnchor = { kind: "symbol", path: "main.py", symbol: "orders" };
    const fixture = await approvalShop({ server: { file: "main.py", source, anchor: handler } });
    const { rows, approve } = await review(fixture);
    expect(rows[0]?.evidence[0]?.previews?.route).toBe('@app.get("/orders")');
    const response = await approve();
    expect(response.status, await response.clone().text()).toBe(200);
    const saved = await readWorkspaceMapFile(fixture.workspace.location!);
    if (saved.status !== "ok") throw new Error("Expected a readable Workspace map");
    expect(saved.file.connections).toHaveLength(1);
    const connection = saved.file.connections[0]!;
    const decorator = reference("main.py", 1);
    expect(connection.evidence.map(({ reference }) => reference)).toEqual([reference("Client.ts", 1), handler, decorator]);

    // Approval captured both checkouts at HEAD. Only the decorator changes.
    // Keep the real source reads and parser, and leave the two full map
    // reads (including Git history placement) to the integration case above.
    const members = await Promise.all((await resolveWorkspaceMembers(fixture.workspace)).map(readMapMember));
    const read = async () => (await judgeConnections(saved.file.connections, members, {
      openPlacement: async () => fixedPlacement(),
    }))[connection.connectionId];
    expect((await read())?.state).toBe("fresh");
    await writeFile(join(fixture.api.path, "main.py"), source.replace("/orders", "/other"));
    expect(await read()).toMatchObject({
      state: "stale",
      evidence: [{ status: "fresh" }, { reference: handler, status: "fresh" }, { reference: decorator, status: "stale" }],
    });
  });

  it("refuses both malformed UTF-8 sequences FFFD would otherwise equate", async () => {
    const fixture = await approvalShop();
    const { map, workspace } = fixture;
    const prefix = '{"schemaVersion":1,"externals":[{"key":"queue:fixture","kind":"queue","name":"Fixture","note":"';
    const suffix = '"}]}';
    const malformed = (byte: number) => Buffer.concat([Buffer.from(prefix), Buffer.from([byte]), Buffer.from(suffix)]);
    const first = malformed(0x80);
    const second = malformed(0x81);
    expect(first.toString("utf8")).toBe(second.toString("utf8"));
    await writeFile(map, first);
    await expect(prepareDiscoveryStart(workspace.id, signal())).rejects.toMatchObject({
      outcome: "conflict", message: expect.stringContaining("invalid UTF-8"),
    });
    expect(await readFile(map)).toEqual(first);

    await writeFile(map, first.toString("utf8"));
    const { approve, body } = await review(fixture);
    expect(body.seenWorkspaceRevision).toBe(workspaceMapRevision(second.toString("utf8")));
    const replace = await realReplace();
    vi.mocked(atomicReplace).mockImplementationOnce((path, text, options) => replace(path, text, {
      ...options,
      async beforeRename() {
        await writeFile(map, second);
        await options?.beforeRename?.();
      },
    }));
    const response = await approve();
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("invalid UTF-8");
    expect(await readFile(map)).toEqual(second);
  });

  it("fences a headless External write while approval reads the final revision past the TTL", async () => {
    const fixture = await approvalShop();
    const { body, approve } = await review(fixture);
    const { captured, resume } = await pauseFinalMapRead(fixture.map);
    const pending = approve();
    let contender: unknown;
    try {
      await Promise.race([captured, pending.then(() => { throw new Error("Approval did not reach the final read"); })]);
      let clock = Date.now() + 120_000;
      const now = vi.spyOn(Date, "now").mockImplementation(() => (clock += 20_000));
      try {
        contender = await agentChangeExternals(fixture.workspace.location!, body.seenWorkspaceRevision, { op: "add", ...QUEUE })
          .catch((error: unknown) => error);
      } finally {
        now.mockRestore();
      }
    } finally {
      resume();
    }
    const response = await pending;
    expect(contender).toMatchObject({ outcome: "busy" });
    expect(response.status, await response.clone().text()).toBe(200);
    const { revision, connectionIds } = await response.json();
    const written = await agentChangeExternals(fixture.workspace.location!, revision, { op: "add", ...QUEUE });
    expect(written.connections.map(({ connectionId }) => connectionId)).toEqual(connectionIds);
    expect(written.externals).toEqual([{ ...QUEUE, unverified: true }]);
  });

  it("checks the lease token after the final revision read", async () => {
    const fixture = await approvalShop();
    const { approve } = await review(fixture);
    const before = await readFile(fixture.map);
    const { captured, resume } = await pauseFinalMapRead(fixture.map);
    const pending = approve();
    try {
      await Promise.race([captured, pending.then(() => { throw new Error("Approval did not reach the final read"); })]);
      const locks = userStateLockDir("workspace");
      const [held] = await readdir(locks);
      const [record] = await readdir(join(locks, held!));
      const meta = join(locks, held!, record!);
      await writeFile(meta, JSON.stringify({ ...JSON.parse(await readFile(meta, "utf8")), token: randomUUID() }));
    } finally {
      resume();
    }
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("lock was lost");
    expect(await readFile(fixture.map)).toEqual(before);
  });

  it("allows unrelated Feature map revisions to change", async () => {
    const fixture = await approvalShop();
    const other = await member("unrelated", 3, {}, []);
    fixture.workspace = await updateWorkspace(fixture.workspace.id, { members: [fixture.web.path, fixture.api.path, other.path] });
    const { approve } = await review(fixture);
    const changedMap = serializeFeatureMap(testMap([testFeature("Unrelated Feature")]));
    await writeFile(featureMapPath(other.wiki), changedMap);
    const response = await approve();
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await readFile(featureMapPath(other.wiki), "utf8")).toBe(changedMap);
  });

  it.each([
    "definition", "missing save folder", "unregistered save location", "registry pairing",
    "Project id", "duplicate Project id", "relevant Feature map", "retired Feature", "missing Feature", "dirty source",
    "future schema", "corrupt schema", "approved conflict", "unverified conflict",
  ] as const)("refuses a stale %s without replacing the Workspace map", async (change) => {
    const fixture = await approvalShop();
    const { workspace, web, api, map } = fixture;
    const extra = await member("unrelated", 3, {});
    fixture.workspace = await updateWorkspace(workspace.id, { members: [web.path, api.path, extra.path] });
    const { rows, approve } = await review(fixture);
    expect(rows[0]?.committable).toBe(true);
    const client = web.features![0]!;
    switch (change) {
      case "definition": await updateWorkspace(workspace.id, { name: "Renamed" }); break;
      case "missing save folder": {
        const before = await readFile(map);
        await moveWorkspace(workspace.id, join(root, "new-location"));
        const gone = workspaceMapPath(join(root, "new-location"));
        const orphaned = join(root, "orphaned");
        await rename(join(root, "new-location"), orphaned);
        expect((await approve()).ok).toBe(false);
        await expect(readFile(gone)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await readFile(workspaceMapPath(orphaned))).toEqual(before);
        return;
      }
      case "unregistered save location": await deleteWorkspace(workspace.id); break;
      case "registry pairing": await removeProject(web.path); break;
      case "Project id": await writeFile(wikiPolicyPath(web.wiki), JSON.stringify({ project: { id: id(11) } })); break;
      case "duplicate Project id": await writeFile(wikiPolicyPath(extra.wiki), JSON.stringify({ project: { id: web.projectId } })); break;
      case "relevant Feature map": await writeFile(featureMapPath(web.wiki), serializeFeatureMap(testMap([{ ...client, name: "Changed" }]))); break;
      case "retired Feature": {
        const retired = { featureId: client.featureId, name: client.name, successors: [] };
        await writeFile(featureMapPath(web.wiki), serializeFeatureMap({ ...testMap([]), retiredFeatures: [retired] }));
        break;
      }
      case "missing Feature": await writeFile(featureMapPath(web.wiki), serializeFeatureMap(testMap([]))); break;
      case "dirty source": await writeFile(join(web.path, "Client.ts"), clientSource().trimEnd() + " \n"); break;
      case "future schema": await writeFile(map, '{"schemaVersion":99}'); break;
      case "corrupt schema": await writeFile(map, '{"schemaVersion":4,'); break;
      case "approved conflict": await writeFile(map, mapWith([heldConnection(rows[0]!)])); break;
      case "unverified conflict": await writeFile(map, mapWith([heldConnection(rows[0]!, true)])); break;
    }
    const before = await readFile(map);
    const response = await approve();
    expect(response.ok, await response.clone().text()).toBe(false);
    if (change === "duplicate Project id") expect(await response.text()).toContain("is ambiguous");
    expect(await readFile(map)).toEqual(before);
  });

  it("refuses empty, invalid, non-committable, duplicate, wrong-revision and caller-authored data", async () => {
    const fixture = await approvalShop({ two: true });
    const { approve, body, rows } = await review(fixture, {
      turn: (request) => decisions(...roster(request).map((row, i) => decide(row, i === 0 ? "connection" : "hand-over"))),
    });
    const before = await readFile(fixture.map);
    const first = rows[0]!.candidateId;
    for (const candidateIds of [[], ["invalid"], [`c_${"f".repeat(64)}`], [first, first], body.candidateIds]) {
      expect((await approve({ candidateIds })).status).toBe(400);
      expect(await readFile(fixture.map)).toEqual(before);
    }
    expect((await approve({ seenWorkspaceRevision: "none" })).status).toBe(409);
    expect((await decisionRequest(fixture.workspace.id, { ...body, from: "caller supplied" })).status).toBe(400);
    expect(await readFile(fixture.map)).toEqual(before);
  });

  it("refuses discarded, cancelled and expired proposals", async () => {
    const fixture = await approvalShop();
    const { workspace } = fixture;
    const before = await readFile(fixture.map);
    const discarded = await review(fixture);
    discardDiscoveryRun(workspace.id, discarded.body.runId);
    expect((await discarded.approve()).status).toBe(404);
    const { agent } = native([judge]);
    const started = start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent });
    cancelDiscoveryRun(workspace.id, started.id);
    expect((await finished(workspace.id)).phase).toBe("cancelled");
    expect((await discarded.approve({ runId: started.id })).status).toBe(409);
    const expired = await review(fixture);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + DEFAULT_RETENTION_TTL_MS + 1000);
    try {
      expect((await expired.approve()).status).toBe(404);
    } finally {
      now.mockRestore();
    }
    expect(await readFile(fixture.map)).toEqual(before);
  });

  it("rejects over capacity with every byte preserved", async () => {
    const fixture = await approvalShop();
    const { rows, body } = await review(fixture);
    discardDiscoveryRun(fixture.workspace.id, body.runId);
    const template = heldConnection(rows[0]!);
    const held = Array.from({ length: MAX_CONNECTIONS }, (_, index): Connection => ({
      ...template, connectionId: ConnectionIdSchema.parse(String(index).padStart(26, "0")),
      verb: "triggers",
    }));
    const before = mapWith(held);
    await writeFile(fixture.map, before);
    const response = await (await review(fixture)).approve();
    expect(response.status).toBe(400);
    expect(await response.text()).toContain(String(MAX_CONNECTIONS));
    expect(await readFile(fixture.map, "utf8")).toBe(before);
  });

  it.each([false, true])("does not append the first row if the last conflicts with a held key (unverified=%s)", async (unverified) => {
    const fixture = await approvalShop({ two: true });
    const { rows, body } = await review(fixture);
    expect(rows).toHaveLength(2);
    discardDiscoveryRun(fixture.workspace.id, body.runId);
    const before = mapWith([heldConnection(rows[1]!, unverified)]);
    await writeFile(fixture.map, before);
    const { approve } = await review(fixture, {
      // Simulate a collector that missed an existing key. Keep the revision
      // exact so the batch must fall through to the store's directed-key check.
      collect: async (input) => {
        const evidence = await collectWorkspaceRelationshipEvidence(input);
        if (evidence.workspaceMap.status === "ok") evidence.workspaceMap.connections = [];
        return evidence;
      },
    });
    vi.mocked(atomicReplace).mockClear();
    const response = await approve();
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("already has that Connection");
    expect(atomicReplace).not.toHaveBeenCalled();
    expect(await readFile(fixture.map, "utf8")).toBe(before);
  });

  it.each(["source", "definition", "map", "Feature map", "HEAD", "lease"] as const)("rechecks %s after staging and fails closed", async (target) => {
    const fixture = await approvalShop();
    const { approve } = await review(fixture);
    let expected = await readFile(fixture.map, "utf8");
    const replace = await realReplace();
    vi.mocked(atomicReplace).mockImplementationOnce((path, text, options) => replace(path, text, {
      ...options,
      async beforeRename() {
        switch (target) {
          case "source": await writeFile(join(fixture.web.path, "Client.ts"), clientSource() + "\n"); break;
          case "definition": {
            const file = definitionPath(fixture.workspace.location!);
            await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), name: "Edited externally" }));
            break;
          }
          case "map":
            expected = '{"schemaVersion":99}';
            await writeFile(fixture.map, expected);
            break;
          case "Feature map": await writeFile(featureMapPath(fixture.web.wiki), serializeFeatureMap(testMap([]))); break;
          case "HEAD": git(fixture.web.path, "commit", "-q", "--allow-empty", "-m", "Moved capture HEAD"); break;
          case "lease": {
            const locks = userStateLockDir("workspace");
            const [held] = await readdir(locks);
            const [record] = await readdir(join(locks, held!));
            await writeFile(join(locks, held!, record!), '{"token":"somebody-else"}');
            break;
          }
        }
        await options?.beforeRename?.();
      },
    }));
    expect((await approve()).status).toBe(409);
    expect(await readFile(fixture.map, "utf8")).toBe(expected);
    expect(await readdir(fixture.workspace.location!)).not.toContainEqual(expect.stringMatching(/\.tmp$/u));
  });

  it("refuses concurrent decisions and ignores a disconnected client", async () => {
    const fixture = await approvalShop();
    const { approve, body } = await review(fixture);
    const replace = await realReplace();
    const staged = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.mocked(atomicReplace).mockImplementationOnce((path, text, options) => replace(path, text, {
      ...options,
      async beforeRename() {
        staged.resolve();
        await release.promise;
        await options?.beforeRename?.();
      },
    }));
    const controller = new AbortController();
    const pending = approve({}, controller.signal);
    try {
      await Promise.race([staged.promise, pending.then(() => { throw new Error("Approval did not reach the rename"); })]);
      controller.abort();
      expect((await approve()).status).toBe(409);
      expect((await decisionRequest(fixture.workspace.id, { action: "discard", runId: body.runId })).status).toBe(409);
      expect(() => cancelDiscoveryRun(fixture.workspace.id, body.runId)).toThrow("being approved");
    } finally {
      release.resolve();
    }
    expect((await pending).status).toBe(200);
    expect((await approve()).status).toBe(404);
  });

  it.each([false, true])("reconciles a write failure without appending twice (renamed=%s)", async (renamed) => {
    const fixture = await approvalShop();
    const { approve } = await review(fixture);
    const before = await readFile(fixture.map);
    const replace = await realReplace();
    vi.mocked(atomicReplace).mockImplementationOnce((path, text, options) => replace(path, text, {
      ...options,
      ops: {
        writeFile, unlink, randomId: randomUUID,
        async sync(file) {
          const handle = await open(file, "r+");
          try {
            await handle.sync();
          } finally {
            await handle.close();
          }
        },
        async rename(from, to) {
          if (renamed) await rename(from, to);
          throw new Error("Injected rename error");
        },
      },
    }));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await approve()).status).toBe(renamed ? 200 : 500);
      if (renamed) {
        const after = await readFile(fixture.map);
        expect(after).not.toEqual(before);
        expect((await approve()).status).toBe(404);
        expect(await readFile(fixture.map)).toEqual(after);
      } else {
        expect(await readFile(fixture.map)).toEqual(before);
      }
    } finally {
      logged.mockRestore();
    }
  });
});

describe("Relationship Discovery Run", () => {
  it("keeps a local scan read-only, evaluates its sealed pairs and retries only missing decisions", async () => {
    const { workspace, tracked } = await approvalShop({ two: true });
    const before = await snapshotBytes(tracked);
    const input = await prepareDiscoveryStart(workspace.id, signal());
    const collect = vi.fn(collectWorkspaceRelationshipEvidence);
    const scan = start({ ...input, agent: null }, collect);
    const local = await finished(workspace.id);
    expect(local).toMatchObject({
      phase: "complete", usage: { calls: 0, requests: 0 },
      diagnostics: { mode: "local", evaluated: 0, validated: 0, unjudged: 2 },
      proposal: { pendingCount: 2 },
    });
    const [first, second] = local.proposal!.rows;
    expect(first).toMatchObject({ committable: false, decision: "undetermined", reason: expect.stringMatching(/local scan/i) });
    expect(first!.evidence[0]!.caller.line).toBe(1);
    expect(local).not.toHaveProperty("pending");
    expect(JSON.stringify(local)).not.toContain("fingerprint");
    const denied = await decisionRequest(workspace.id, {
      action: "approve", runId: scan.id, seenWorkspaceRevision: local.proposal!.workspaceRevision, candidateIds: [first!.candidateId],
    });
    expect(denied.ok).toBe(false);
    const { agent, model } = native([
      request => decisions(decide(roster(request)[0]!)),
      judge,
    ]);
    const evaluate = (id: string) => {
      const next = evaluateDiscoveryRun(input, id, agent);
      runs.set(workspace.id, next.id);
      return next;
    };
    const evaluating = evaluate(scan.id);
    expect(() => evaluate(scan.id)).toThrow(/current/);
    const partial = await finished(workspace.id);
    expect(partial.proposal!.rows[0]).toMatchObject({ candidateId: first!.candidateId, committable: true });
    expect(partial.proposal!.rows[1]).toMatchObject({ reason: expect.stringMatching(/omitted/) });
    expect(partial.proposal!.pendingCount).toBe(1);
    const retried = evaluate(evaluating.id);
    const complete = await finished(workspace.id);
    expect(complete).toMatchObject({
      usage: { requests: 2, providerInputTokens: 1000, providerOutputTokens: 160 },
      diagnostics: { mode: "native", evaluated: 2, validated: 2, unjudged: 0 },
      proposal: { pendingCount: 0 },
    });
    expect(complete.proposal!.rows[0]).toEqual(partial.proposal!.rows[0]);
    expect(complete.proposal!.rows[1]!.committable).toBe(true);
    expect(model.requests.map(req => roster(req).map(row => row.candidateId))).toEqual([
      [first!.candidateId, second!.candidateId], [second!.candidateId],
    ]);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(await snapshotBytes(tracked)).toEqual(before);
    expect(() => evaluate(retried.id)).toThrow(/no .*candidate/i);
  }, APPROVAL_TIMEOUT);

  it("retains a cancelled evaluation, counts the late charge and accepts a deliberate abstention only once", async () => {
    const { workspace, tracked } = await shop();
    const before = await snapshotBytes(tracked);
    const input = await prepareDiscoveryStart(workspace.id, signal());
    const scan = start({ ...input, agent: null });
    const local = await finished(workspace.id);
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const { agent, model } = native([
      async request => {
        reached.resolve();
        await resume.promise;
        return decisions(decide(roster(request)[0]!));
      },
      request => decisions(decide(roster(request)[0]!, "undetermined")),
    ]);
    const evaluation = evaluateDiscoveryRun(input, scan.id, agent);
    runs.set(workspace.id, evaluation.id);
    await reached.promise;
    expect(readDiscoveryProposal(workspace.id, evaluation.id)).toBeNull();
    cancelDiscoveryRun(workspace.id, evaluation.id);
    resume.resolve();
    const cancelled = await finished(workspace.id);
    expect(cancelled).toMatchObject({ phase: "cancelled", usage: { requests: 1, providerInputTokens: 500 } });
    expect(cancelled.proposal).toEqual(local.proposal);
    const retry = evaluateDiscoveryRun(input, evaluation.id, agent);
    runs.set(workspace.id, retry.id);
    expect(await finished(workspace.id)).toMatchObject({
      usage: { requests: 2, providerInputTokens: 1000 },
      proposal: { pendingCount: 0, rows: [{ decision: "undetermined", committable: false }] },
    });
    expect(() => evaluateDiscoveryRun(input, retry.id, agent)).toThrow(/no .*candidate/i);
    expect(model.requests).toHaveLength(2);
    expect(await snapshotBytes(tracked)).toEqual(before);
  });

  it("refuses stale or discarded scans before a paid request", async () => {
    const { workspace, map } = await shop();
    const { agent, model } = native([judge]);
    const scan = start({ ...await prepareDiscoveryStart(workspace.id, signal()), agent: null });
    await finished(workspace.id);
    await writeFile(map, mapWith([]));
    const input = await prepareDiscoveryStart(workspace.id, signal());
    expect(() => evaluateDiscoveryRun(input, scan.id, agent)).toThrow(/changed/i);
    expect(readDiscoveryRun(workspace.id)?.id).toBe(scan.id);
    discardDiscoveryRun(workspace.id, scan.id);
    expect(() => evaluateDiscoveryRun(input, scan.id, agent)).toThrow(/current/);
    expect(model.requests).toHaveLength(0);
  });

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
