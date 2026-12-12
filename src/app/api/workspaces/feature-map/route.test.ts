import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import { createFakeAgent } from "@/test/agents";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace, type Workspace } from "@/lib/projects/workspaces";
import { isRunInFlight } from "@/lib/runs/run-model";
import {
  clearWorkspaceMapRuns,
  type WorkspaceMapRunSnapshot,
} from "@/lib/wiki/map-generation/workspace-run";

vi.mock("@/lib/wiki/operations/project-agent", () => ({
  requireProjectAgent: vi.fn(async () => createFakeAgent({ respond: "" })),
}));

import { DELETE, GET, POST } from "./route";

let home = "";
let work = "";
let workspace: Workspace;

const url = (id: string) => `http://localhost/api/workspaces/feature-map?id=${encodeURIComponent(id)}`;
const start = (id: string, members: string[]) =>
  POST(new Request(url(id), { method: "POST", body: JSON.stringify({ agentId: "fake", members }) }));

async function project(name: string): Promise<string> {
  const path = join(work, name);
  await mkdir(join(path, ".codewiki"), { recursive: true });
  await addProject({ path });
  return path;
}

beforeEach(async () => {
  home = await scratchDir("workspace-map-route-home-");
  work = await scratchDir("workspace-map-route-work-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CODEWIKI_TARGET", work);
  const web = await project("web");
  const api = await project("api");
  workspace = await createWorkspace({ name: "Shop", members: [web, api], location: join(work, "shop-workspace") });
});

afterEach(async () => {
  clearWorkspaceMapRuns();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
});

describe("/api/workspaces/feature-map", () => {
  it("refuses a workspace that does not exist", async () => {
    expect((await start("no-such-workspace", ["x"])).status).toBe(404);
  });

  it("refuses a member the workspace does not hold", async () => {
    const response = await start(workspace.id, [join(work, "elsewhere")]);
    expect(response.status).toBe(400);
  });

  it("reads no run before one starts", async () => {
    expect(await (await GET(new Request(url(workspace.id)))).json()).toEqual({ run: null });
  });

  it("runs the picked members in the workspace's order, and names each one's gap", async () => {
    const response = await start(workspace.id, [...workspace.members].reverse());
    expect(response.status).toBe(202);

    let run: WorkspaceMapRunSnapshot | null = null;
    for (let i = 0; i < 400; i++) {
      run = ((await (await GET(new Request(url(workspace.id)))).json()) as { run: WorkspaceMapRunSnapshot }).run;
      if (run && !isRunInFlight(run.phase)) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(run?.members.map((member) => member.name)).toEqual(["web", "api"]);
    // Neither fixture wiki has a Project id, and none was minted.
    expect(run?.members.map((member) => member.skip?.kind)).toEqual(["no-project-id", "no-project-id"]);
  });

  it("requires the selected run for cancellation", async () => {
    expect((await DELETE(new Request(url(workspace.id), { method: "DELETE" }))).status).toBe(400);
    const response = await DELETE(new Request(url(workspace.id) + "&runId=old", { method: "DELETE" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ run: null });
  });
});
