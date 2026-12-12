import { randomBytes } from "node:crypto";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { run as cli } from "@/cli/main";
import * as agents from "@/lib/agents/resolve";
import { createNativeAgent } from "@/lib/agents/runtime/native-agent";
import { createCodewikiMcpServer } from "@/lib/mcp/server";
import { definitionPath } from "@/lib/projects/workspace-location";
import { discardDiscoveryRun, readDiscoveryRun } from "@/lib/wiki/relationship-discovery/run";
import { answer, createScriptedModel } from "@/test/agents";
import { discoveryFixture } from "@/test/discovery-transport";
import { scratchDir } from "@/test/scratch-dir";
import { LOCAL_TOKEN_ENV, LOCAL_TOKEN_HEADER } from "../../../../../../bin/local-auth.mjs";
import { GET, POST } from "./route";

const token = randomBytes(32).toString("base64url");
const base = "http://127.0.0.1:3131/api/workspaces/relationship-discovery/agent";
let root: string;
let fixture: Awaited<ReturnType<typeof discoveryFixture>>;
let info: string;
const record = { port: 3131, url: "http://localhost:3131", localToken: token };
const sent: unknown[] = [];

function call(...args: string[]) {
  let out = "";
  let err = "";
  return cli(["workspace-discovery", ...args], {
    cwd: root, env: process.env, interactive: false,
    stdout: s => { out += s; }, stderr: s => { err += s; },
  }).then(code => ({ code, out, err }));
}

async function tools<T>(readOnly: boolean, run: (client: Client) => Promise<T>) {
  const server = createCodewikiMcpServer({ authority: "direct", readOnly });
  const client = new Client({ name: "discovery-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

beforeEach(async () => {
  root = await scratchDir("discovery-transport-");
  const local = join(root, "local");
  vi.stubEnv("CODEWIKI_TEST_STATE_DIR", local);
  vi.stubEnv("CODEWIKI_TARGET", join(root, "unregistered"));
  vi.stubEnv(LOCAL_TOKEN_ENV, token);
  fixture = await discoveryFixture(root);
  vi.stubEnv("CODEWIKI_WORKSPACE_DIR", fixture.location);
  info = join(local, "server.json");
  await writeFile(info, JSON.stringify(record));
  sent.length = 0;
  // Connect the actual CLI and MCP clients to the route without a network listener.
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url.split("?")[0]).toBe(base);
    expect(init.redirect).toBe("error");
    const req = new Request(url, init);
    req.headers.set("host", new URL(url).host);
    if (req.method === "GET") {
      expect(req.headers.has(LOCAL_TOKEN_HEADER)).toBe(false);
      return GET(req);
    }
    sent.push(await req.clone().json());
    return POST(req);
  });
});

afterEach(async () => {
  const id = fixture.workspace.id;
  const current = readDiscoveryRun(id);
  if (current) {
    discardDiscoveryRun(id, current.id);
    await vi.waitFor(() => expect(readDiscoveryRun(id)).toBeNull());
  }
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("lets a read-only MCP client inspect the CLI's named proposal and leaves approval with the app", async () => {
  const result = await call("start", "--workspace", "saved", "--agent", "claude", "--json");
  expect(result.code, result.err).toBe(0);
  const { run, reviewUrl } = JSON.parse(result.out);
  expect(reviewUrl).toBe(record.url + "/w/" + fixture.workspace.id + "/map");
  expect(run.workspaceId).toBe(fixture.workspace.id);
  await vi.waitFor(() => expect(readDiscoveryRun(run.workspaceId)?.phase).toBe("complete"));
  const reply = await tools(true, async client => {
    const names = (await client.listTools()).tools.map(t => t.name);
    expect(names).toContain("get_workspace_discovery");
    expect(names).not.toContain("start_workspace_discovery");
    return client.callTool({ name: "get_workspace_discovery", arguments: { runId: run.id } });
  });
  expect(reply.isError).not.toBe(true);
  expect(reply.structuredContent).toMatchObject({ reviewUrl, run: {
    id: run.id, phase: "complete", step: "finished", usage: { calls: 0, requests: 0 },
    diagnostics: { mode: "pack-only" },
    proposal: { rows: [{ decision: "undetermined", evidence: [{ requestPath: "/orders" }] }] },
  } });
  for (const data of [result.out, reply, readDiscoveryRun(run.workspaceId)]) {
    const json = JSON.stringify(data);
    for (const key of [token, JSON.stringify(root).slice(1, -1), "agentScope", "dependencies", "projectPath"]) {
      expect(json).not.toContain(key);
    }
  }
  expect(JSON.stringify(sent)).not.toContain(JSON.stringify(root).slice(1, -1));
  expect(JSON.stringify(reply)).not.toContain("previews");
  expect((await call("start", "--agent", "codex")).code).not.toBe(0);
  expect(await readFile(fixture.map, "utf8")).toBe(fixture.original);
});

it("returns a metered native decision for review without exposing source previews or writing the map", async () => {
  const adapter = createScriptedModel([request => {
    const prompt = request.messages.find(message => message.role === "user")!.content!;
    const [row] = JSON.parse(prompt.split("\n").at(-1)!);
    return answer(JSON.stringify({ decisions: [{
      candidateId: row.candidateId, decision: "connection", evidenceIds: [row.evidence[0].id],
      justification: "The client and handler both use GET /orders.",
    }] }), { inputTokens: 500, outputTokens: 80 });
  }]);
  const agent = createNativeAgent({
    id: "deepseek", adapter,
    repositoryTools: {
      definitions: [], observe: () => ({ outcome: "error" }),
      createExecutor() { throw new Error("Discovery may only read the sealed evidence."); },
    },
  });
  const resolver = vi.spyOn(agents, "resolveAgent").mockResolvedValue({ ok: true, agent });
  try {
    const started = await call("start", "--agent", "deepseek", "--json");
    expect(started.code, started.err).toBe(0);
    const { run } = JSON.parse(started.out);
    expect(run.diagnostics.mode).toBe("native");
    await vi.waitFor(() => expect(readDiscoveryRun(fixture.workspace.id)?.phase).toBe("complete"), { timeout: 5000 });
    const reply = await tools(true, client =>
      client.callTool({ name: "get_workspace_discovery", arguments: { runId: run.id } }));
    expect(reply.structuredContent).toMatchObject({ run: {
      id: run.id, phase: "complete", diagnostics: { mode: "native", validated: 1 },
      usage: { requests: 1, providerInputTokens: 500, providerOutputTokens: 80 },
      proposal: { rows: [{ decision: "connection", committable: true, ownershipConfirmed: false }] },
    } });
    expect(JSON.stringify(reply)).not.toContain("previews");
    expect(await readFile(fixture.map, "utf8")).toBe(fixture.original);
  } finally {
    resolver.mockRestore();
  }
});

it("starts in a direct MCP session, then rejects wrong ids, copies and changed definitions on later reads", async () => {
  const reply = await tools(false, async client => {
    const names = (await client.listTools()).tools.map(t => t.name).filter(n => n.includes("discovery"));
    expect(names.sort()).toEqual(["get_workspace_discovery", "start_workspace_discovery"]);
    const invalid = await client.callTool({ name: "start_workspace_discovery", arguments: { agentId: "codex", approve: true } });
    expect(invalid.isError).toBe(true);
    expect(sent).toEqual([]);
    return client.callTool({ name: "start_workspace_discovery", arguments: { agentId: "codex" } });
  });
  const id = (reply.structuredContent as { run: { id: string } }).run.id;
  await vi.waitFor(() => expect(readDiscoveryRun(fixture.workspace.id)?.phase).toBe("complete"));
  expect((await call("read", "--run", id)).out).toContain("Place order");
  expect((await call("read", "--run", "superseded")).code).not.toBe(0);
  const copied = join(root, "copied");
  await cp(fixture.location, copied, { recursive: true });
  expect((await call("read", "--run", id, "--workspace", copied)).code).not.toBe(0);
  const file = definitionPath(fixture.location);
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), name: "Renamed" }));
  expect((await call("read", "--run", id)).code).not.toBe(0);
  expect(await readFile(fixture.map, "utf8")).toBe(fixture.original);
});

it("refuses copied ids, unauthenticated writes, browser origins and any attempt to approve", async () => {
  const copied = join(root, "copied");
  await cp(fixture.location, copied, { recursive: true });
  expect((await call("start", "--agent", "claude", "--workspace", copied)).code).not.toBe(0);
  expect(readDiscoveryRun(fixture.workspace.id)).toBeNull();
  expect(sent).toHaveLength(1);
  const post = async (headers: Record<string, string>, body = sent[0]) => (await POST(new Request(base, {
    method: "POST", headers: { host: "127.0.0.1:3131", ...headers }, body: JSON.stringify(body),
  }))).status;
  expect(await post({})).toBe(403);
  expect(await post({ origin: "http://127.0.0.1:3131", [LOCAL_TOKEN_HEADER]: token })).toBe(403);
  expect(await post({ [LOCAL_TOKEN_HEADER]: token }, { action: "approve" })).toBe(400);
  expect(await post({ [LOCAL_TOKEN_HEADER]: token }, { ...sent[0] as object, members: [] })).toBe(400);
  expect(readDiscoveryRun(fixture.workspace.id)).toBeNull();
  expect(await readFile(fixture.map, "utf8")).toBe(fixture.original);
});

it("never posts to an unexpected listener or a URL supplied by server.json", async () => {
  await writeFile(info, JSON.stringify({ ...record, url: "https://elsewhere.invalid" }));
  const absent = await call("start", "--agent", "claude");
  expect(absent.err).toMatch(/codewiki serve/);
  await writeFile(info, JSON.stringify({ ...record, localToken: "b".repeat(43) }));
  const mismatch = await call("start", "--agent", "codex");
  expect(mismatch.code).not.toBe(0);
  expect(mismatch.err).not.toContain(token);
  expect(mismatch.err).not.toContain("b".repeat(43));
  expect(sent).toEqual([]);
  expect(readDiscoveryRun(fixture.workspace.id)).toBeNull();
});

it("treats a lost or untrusted reply as uncertain and never replays a start", async () => {
  const dispatch = globalThis.fetch;
  let writes = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (init.method !== "POST") return dispatch(url, init);
    writes++;
    const response = await dispatch(url, init);
    expect(response.status).toBe(202);
    throw new Error("socket closed with " + token);
  });
  const failed = await call("start", "--agent", "claude");
  expect(failed.code).not.toBe(0);
  expect(failed.err).toContain("Check the Workspace Map");
  expect(failed.err).not.toContain(token);
  expect(writes).toBe(1);
  const id = fixture.workspace.id;
  await vi.waitFor(() => expect(readDiscoveryRun(id)?.phase).toBe("complete"));
  const run = readDiscoveryRun(id)!;
  for (const body of [
    { run: { ...run, workspaceId: "elsewhere" } },
    { run: { ...run, id: "another-run" } },
    { run: { ...run, proposal: { rows: [token] } } },
    { run, extra: "x".repeat(2 * 1024 * 1024) },
  ]) {
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      init.method === "POST" ? Response.json(body) : dispatch(url, init));
    const rejected = await call("read", "--run", run.id, "--json");
    expect(rejected.code).not.toBe(0);
    expect(rejected.out).toBe("");
    expect(rejected.err).not.toContain(token);
  }
  expect(await readFile(fixture.map, "utf8")).toBe(fixture.original);
});

it("has no run or model side effects when configuration is missing or stale", async () => {
  await rm(info);
  for (const argv of [
    ["start", "--agent", "claude"],
    ["read", "--run", "missing"],
    ["start", "--agent", "codex", "--workspace", "not-a-workspace"],
  ]) {
    const result = await call(...argv);
    expect(result.code).not.toBe(0);
    expect(result.out).toBe("");
  }
  expect(sent).toEqual([]);
  expect(readDiscoveryRun(fixture.workspace.id)).toBeNull();
});
