import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace, type Workspace } from "@/lib/projects/workspaces";
import { POST as addExternal } from "../externals/route";
import { DELETE, GET, POST } from "./route";

let home = "";
let work = "";
let workspace: Workspace;

const url = (path: string, id: string) => `http://localhost/api/workspaces/${path}?id=${encodeURIComponent(id)}`;
const send = (path: string, method: string, body: unknown, id = workspace.id): Request =>
  new Request(url(path, id), { method, body: JSON.stringify(body) });

beforeEach(async () => {
  home = await scratchDir("connections-route-home-");
  work = await scratchDir("connections-route-work-");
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

describe("/api/workspaces/connections", () => {
  it("reads the Connections with the Externals and the revision", async () => {
    const read = await (await GET(new Request(url("connections", workspace.id)))).json();
    expect(read).toEqual({ status: "ok", externals: [], connections: [], handOvers: [], revision: "none" });
  });

  it("adds a Connection between two Externals, with an id CodeWiki mints, and removes it by that id", async () => {
    let { revision } = (await (
      await addExternal(send("externals", "POST", { baseRevision: "none", key: "n8n:order-sync", kind: "workflow", name: "Order sync" }))
    ).json()) as { revision: string };
    ({ revision } = (await (
      await addExternal(send("externals", "POST", { baseRevision: revision, key: "erp", kind: "service", name: "ERP" }))
    ).json()) as { revision: string });

    const added = await POST(
      send("connections", "POST", {
        baseRevision: revision,
        connection: {
          from: { kind: "external", key: "n8n:order-sync" },
          to: { kind: "external", key: "erp" },
          verb: "calls",
          note: "Pushes each order on.",
          evidence: [],
        },
      }),
    );
    expect(added.status).toBe(200);
    const written = (await added.json()) as { revision: string; connections: { connectionId: string }[] };
    const saved = JSON.parse(await readFile(join(workspace.location!, "workspace-map.json"), "utf8"));
    expect(saved.connections).toEqual([
      {
        connectionId: written.connections[0]!.connectionId,
        from: { kind: "external", key: "n8n:order-sync" },
        to: { kind: "external", key: "erp" },
        verb: "calls",
        note: "Pushes each order on.",
        evidence: [],
      },
    ]);

    const removed = await DELETE(
      send("connections", "DELETE", { baseRevision: written.revision, connectionId: written.connections[0]!.connectionId }),
    );
    expect(await removed.json()).toMatchObject({ connections: [] });
  });

  it("answers 400 for an end that names no External, refuses a caller's id, and 404 for a Connection that is not there", async () => {
    const unknown = await POST(
      send("connections", "POST", {
        baseRevision: "none",
        connection: { from: { kind: "external", key: "stripe" }, to: { kind: "external", key: "erp" }, verb: "calls", evidence: [] },
      }),
    );
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as { error: string }).error).toContain("No External has the key stripe");

    const withId = await POST(
      send("connections", "POST", {
        baseRevision: "none",
        connection: { connectionId: "01M9CN00000000000000000C01", from: {}, to: {}, verb: "calls", evidence: [] },
      }),
    );
    expect(withId.status).toBe(400);

    const missing = await DELETE(send("connections", "DELETE", { baseRevision: "none", connectionId: "01M9CN00000000000000000C01" }));
    expect(missing.status).toBe(404);
  });
});
