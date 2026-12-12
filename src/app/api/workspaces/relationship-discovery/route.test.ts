import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace, type Workspace } from "@/lib/projects/workspaces";
import { workspaceMapPath } from "@/lib/wiki/workspace/workspace-map-store";
import { resolveAgent } from "@/lib/agents/resolve";
import { createFakeAgent } from "@/test/agents";
import { scratchDir } from "@/test/scratch-dir";

vi.mock("@/lib/agents/resolve", async (original) => ({
  ...await original<typeof import("@/lib/agents/resolve")>(),
  resolveAgent: vi.fn(async () => ({ ok: true, agent: createFakeAgent({ respond: "", toolChannel: null }) })),
}));

import { POST as decide } from "./decision/route";
import { DELETE, GET, POST } from "./route";

let root: string;
let workspace: Workspace;
const base = (id = workspace.id) => `http://localhost/api/workspaces/relationship-discovery?id=${encodeURIComponent(id)}`;
const post = (url: string, body: unknown) => new Request(url, { method: "POST", body: JSON.stringify(body) });
const discard = (runId: string, action = "discard") => decide(post(base().replace("?id", "/decision?id"), { action, runId }));

beforeEach(async () => {
  root = await scratchDir("discovery-route-");
  vi.stubEnv("HOME", join(root, "home"));
  vi.stubEnv("USERPROFILE", join(root, "home"));
  const path = join(root, "web");
  await mkdir(path);
  await addProject({ path });
  workspace = await createWorkspace({ name: "Shop", members: [path], location: join(root, "saved") });
});
afterEach(async () => {
  const { run } = await (await GET(new Request(base()))).json();
  if (run) await discard(run.id);
  await vi.waitFor(async () => expect(await (await GET(new Request(base()))).json()).toEqual({ run: null }));
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("starts, polls, refuses to replace a proposal, and discards only the named run", async () => {
  expect(await (await GET(new Request(base()))).json()).toEqual({ run: null });
  const started = await POST(post(base(), { agentId: "fixture" }));
  expect(started.status).toBe(202);
  const { id } = await started.json();
  await vi.waitFor(async () => {
    const { run } = await (await GET(new Request(base()))).json();
    expect(run).toMatchObject({ id, phase: "complete", proposal: { rows: [] } });
    expect(run.diagnostics.gaps).toContainEqual({ kind: "missing-feature-map", member: "web" });
    expect(JSON.stringify(run)).not.toContain(JSON.stringify(root).slice(1, -1));
  });
  expect((await POST(post(base(), { agentId: "fixture" }))).status).toBe(409);
  expect((await discard("old-id")).status).toBe(404);
  expect((await discard(id, "approve")).status).toBe(400);
  expect((await discard(id)).status).toBe(200);
  expect(await (await GET(new Request(base()))).json()).toEqual({ run: null });
});

it("requires a specific current run id for cancellation", async () => {
  const { id } = await (await POST(post(base(), { agentId: "fixture" }))).json();
  const cancel = (query: string) => DELETE(new Request(base() + query, { method: "DELETE" }));
  expect((await cancel("")).status).toBe(400);
  expect((await cancel("&runId=another-run")).status).toBe(404);
  expect((await cancel("&runId=" + encodeURIComponent(id))).status).toBe(200);
});

it("scans locally without a selected Agent, rejects mixed input and requires an API for evaluation", async () => {
  vi.mocked(resolveAgent).mockClear();
  expect((await POST(post(base(), { mode: "local", agentId: "fixture" }))).status).toBe(400);
  const started = await POST(post(base(), { mode: "local" }));
  expect(started.status).toBe(202);
  const { id } = await started.json();
  await vi.waitFor(async () => {
    const { run } = await (await GET(new Request(base()))).json();
    expect(run).toMatchObject({ phase: "complete", diagnostics: { mode: "local" }, usage: { calls: 0, requests: 0 } });
  });
  const evaluation = { mode: "evaluate", runId: id, agentId: "claude" };
  expect((await POST(post(base(), evaluation))).status).toBe(400);
  expect((await POST(post(base(), { ...evaluation, agentId: "deepseek", rows: [] }))).status).toBe(400);
  expect(vi.mocked(resolveAgent)).not.toHaveBeenCalled();
});

it("returns a pack-only run for a CLI selection without probing or resolving a CLI Agent", async () => {
  vi.mocked(resolveAgent).mockClear();
  const started = await POST(post(base(), { agentId: "claude" }));
  expect(started.status).toBe(202);
  await vi.waitFor(async () => {
    const { run } = await (await GET(new Request(base()))).json();
    expect(run).toMatchObject({ phase: "complete", diagnostics: { mode: "pack-only" }, usage: { requests: 0 } });
  });
  expect(resolveAgent).not.toHaveBeenCalled();
});

it("rejects callers' path authority and refuses corrupt or unsupported Workspace files", async () => {
  expect((await POST(post(base(), { agentId: "fixture", members: [root] }))).status).toBe(400);
  expect((await POST(post(base("absent"), { agentId: "fixture" }))).status).toBe(404);
  for (const content of ['{"schemaVersion":999}', '{"schemaVersion":4,']) {
    await writeFile(workspaceMapPath(workspace.location!), content);
    const response = await POST(post(base(), { agentId: "fixture" }));
    expect(response.status).toBe(409);
    expect(JSON.stringify(await response.json())).not.toContain(JSON.stringify(root).slice(1, -1));
    expect(await (await GET(new Request(base()))).json()).toEqual({ run: null });
  }
});
