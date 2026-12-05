import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace, type Workspace } from "@/lib/projects/workspaces";
import { GET, POST } from "./route";

let home = "";
let work = "";
let workspace: Workspace;

const url = (id: string) => `http://localhost/api/workspaces/hand-overs?id=${encodeURIComponent(id)}`;

beforeEach(async () => {
  home = await scratchDir("hand-overs-route-home-");
  work = await scratchDir("hand-overs-route-work-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CODEWIKI_TARGET", work);
  const shop = join(work, "shop");
  await mkdir(shop, { recursive: true });
  await addProject({ path: shop });
  workspace = await createWorkspace({ name: "Shop", members: [shop], location: join(work, "saved") });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
});

describe("/api/workspaces/hand-overs", () => {
  it("reads the plan without writing, and moves nothing that is not there", async () => {
    const plan = await GET(new Request(url(workspace.id)));
    expect(plan.status).toBe(200);
    const body = (await plan.json()) as { moves: unknown[]; unplaced: unknown[]; basis: unknown; problem: string | null };
    expect(body).toEqual({ moves: [], unplaced: [], basis: { workspace: "none", members: {} }, problem: null });
    expect(await stat(join(workspace.location!, "workspace-map.json")).then(() => true, () => false)).toBe(false);

    const moved = await POST(new Request(url(workspace.id), { method: "POST", body: JSON.stringify({ basis: body.basis }) }));
    expect(moved.status).toBe(200);
    expect(await moved.json()).toEqual({ moved: 0, revision: "none", left: [] });
  });

  it("refuses a confirmation of a plan read at another revision, and a request that names no Workspace", async () => {
    const stale = await POST(
      new Request(url(workspace.id), { method: "POST", body: JSON.stringify({ basis: { workspace: "sha256:old", members: {} } }) }),
    );
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: string }).error).toContain("Nothing was moved");
    expect((await GET(new Request(url("")))).status).toBe(400);
  });
});
