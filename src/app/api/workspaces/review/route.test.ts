import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace, type Workspace } from "@/lib/projects/workspaces";
import { agentChangeConnections, agentChangeExternals, agentHandOverStore } from "@/lib/wiki/workspace/workspace-map-agent";
import { readWorkspaceMapState } from "@/lib/wiki/workspace/workspace-map-store";
import { POST } from "./route";

let home = "";
let work = "";
let workspace: Workspace;

const url = (id: string) => `http://localhost/api/workspaces/review?id=${encodeURIComponent(id)}`;
const review = (body: unknown, id = workspace.id) => POST(new Request(url(id), { method: "POST", body: JSON.stringify(body) }));
const saved = async () => JSON.parse(await readFile(join(workspace.location!, "workspace-map.json"), "utf8"));

beforeEach(async () => {
  home = await scratchDir("review-route-home-");
  work = await scratchDir("review-route-work-");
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

describe("/api/workspaces/review", () => {
  it("approves an Agent's External, clearing its mark, and rejects one by removing it with its Connections", async () => {
    const one = await agentChangeExternals(workspace.location!, "none", { op: "add", key: "sqs:orders", kind: "queue", name: "Orders" });
    const two = await agentChangeExternals(workspace.location!, one.revision, { op: "add", key: "stripe", kind: "third-party-api", name: "Stripe" });

    const approved = await review({ baseRevision: two.revision, decision: "approve", key: "sqs:orders" });
    expect(approved.status).toBe(200);
    const { revision } = (await approved.json()) as { revision: string };
    expect((await saved()).externals).toEqual([
      { key: "sqs:orders", kind: "queue", name: "Orders", note: "" },
      { key: "stripe", kind: "third-party-api", name: "Stripe", note: "", unverified: true },
    ]);

    const withConnection = await agentChangeConnections(
      workspace.location!,
      revision,
      { op: "add", connection: { from: { kind: "external", key: "sqs:orders" }, to: { kind: "external", key: "stripe" }, verb: "calls", evidence: [] } },
      { own: null },
    );
    const rejected = await review({ baseRevision: withConnection.revision, decision: "reject", key: "stripe" });
    expect(rejected.status).toBe(200);
    expect(await saved()).toMatchObject({ externals: [{ key: "sqs:orders" }], connections: [] });
  });

  it("says why an approval fails, and answers 409 for a stale revision", async () => {
    const external = await agentChangeExternals(workspace.location!, "none", { op: "add", key: "sqs:orders", kind: "queue", name: "Orders" });
    const written = await agentChangeConnections(
      workspace.location!,
      external.revision,
      {
        op: "add",
        connection: {
          from: { kind: "external", key: "sqs:orders" },
          to: { kind: "feature", projectId: "01J00000000000000000000001", featureId: "01J00000000000000000000002" },
          verb: "triggers",
          evidence: [],
        },
      },
      { own: null },
    );
    const failed = await review({ baseRevision: written.revision, decision: "approve", connectionId: written.connectionId });
    expect(failed.status).toBe(400);
    const { error } = (await failed.json()) as { error: string };
    expect(error).toContain("The External Orders (sqs:orders) is not verified yet; approve it first.");
    expect(error).toContain("No member of this Workspace has the Project id 01J00000000000000000000001 on this machine now.");

    const stale = await review({ baseRevision: external.revision, decision: "reject", connectionId: written.connectionId });
    expect(stale.status).toBe(409);
    expect((await saved()).connections).toHaveLength(1);
  });

  it("says why an Agent's Hand-over cannot be approved, and rejects it by removing it", async () => {
    const handOver = {
      from: { projectId: "01J00000000000000000000001", featureId: "01J00000000000000000000002" },
      to: { projectId: "01J00000000000000000000003", featureId: "01J00000000000000000000004" },
    };
    await agentHandOverStore({ location: async () => workspace.location!, projectId: handOver.from.projectId as never }).write([
      { at: "", from: handOver.from.featureId as never, to: handOver.to as never, unverified: true },
    ]);
    const { revision } = (await readWorkspaceMapState(workspace.location)) as { revision: string };

    const failed = await review({ baseRevision: revision, decision: "approve", ...handOver });
    expect(failed.status).toBe(400);
    const { error } = (await failed.json()) as { error: string };
    expect(error).toContain("No member of this Workspace has the Project id 01J00000000000000000000001 on this machine now.");
    expect(error).toContain("No member of this Workspace has the Project id 01J00000000000000000000003 on this machine now.");

    const rejected = await review({ baseRevision: revision, decision: "reject", ...handOver });
    expect(rejected.status).toBe(200);
    expect((await saved()).handOvers).toEqual([]);
  });
});
