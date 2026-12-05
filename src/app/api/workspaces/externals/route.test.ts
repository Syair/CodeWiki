import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace, type Workspace } from "@/lib/projects/workspaces";
import { DELETE, GET, PATCH, POST } from "./route";

let home = "";
let work = "";
let workspace: Workspace;

const ORDER_SYNC = { key: "n8n:order-sync", kind: "workflow", name: "Order sync", note: "" };

const url = (id: string) => `http://localhost/api/workspaces/externals?id=${encodeURIComponent(id)}`;
const send = (method: string, body: unknown, id = workspace.id): Request =>
  new Request(url(id), { method, body: JSON.stringify(body) });

beforeEach(async () => {
  home = await scratchDir("externals-route-home-");
  work = await scratchDir("externals-route-work-");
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

describe("/api/workspaces/externals", () => {
  it("adds, edits and removes an External, each built on the revision it read", async () => {
    const empty = await (await GET(new Request(url(workspace.id)))).json();
    expect(empty).toEqual({ status: "ok", externals: [], connections: [], handOvers: [], revision: "none" });

    const added = await POST(send("POST", { baseRevision: "none", ...ORDER_SYNC }));
    expect(added.status).toBe(200);
    const { revision } = (await added.json()) as { revision: string };
    const saved = JSON.parse(await readFile(join(workspace.location!, "workspace-map.json"), "utf8"));
    expect(saved).toEqual({ schemaVersion: 4, externals: [ORDER_SYNC], connections: [], handOvers: [] });

    const edited = await PATCH(send("PATCH", { baseRevision: revision, key: ORDER_SYNC.key, kind: "queue", name: "Orders", note: "SQS" }));
    expect(edited.status).toBe(200);
    const next = (await edited.json()) as { revision: string };

    const removed = await DELETE(send("DELETE", { baseRevision: next.revision, key: ORDER_SYNC.key }));
    expect(await removed.json()).toMatchObject({ externals: [] });
  });

  it("answers 409 with the reason for a taken key and for a stale revision", async () => {
    const { revision } = (await (await POST(send("POST", { baseRevision: "none", ...ORDER_SYNC }))).json()) as { revision: string };

    const taken = await POST(send("POST", { baseRevision: revision, ...ORDER_SYNC }));
    expect(taken.status).toBe(409);
    expect(((await taken.json()) as { error: string }).error).toContain("already has an External with the key n8n:order-sync");

    const stale = await DELETE(send("DELETE", { baseRevision: "none", key: ORDER_SYNC.key }));
    expect(stale.status).toBe(409);
  });

  it("answers 400 for a key outside the rule, and 404 for a Workspace that is not there", async () => {
    const bad = await POST(send("POST", { baseRevision: "none", ...ORDER_SYNC, key: "Order Sync" }));
    expect(bad.status).toBe(400);
    const missing = await GET(new Request(url("no-such-workspace")));
    expect(missing.status).toBe(404);
  });
});
