import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCodewikiMcpServer } from "@/lib/mcp/server";
import { scratchDir } from "@/test/scratch-dir";

/**
 * The Workspace map's tools on the Live endpoint (COD-289), from the source.
 * The packaged bundle runs the same calls in scripts/mcp-bundle.test.ts. The
 * save location is a folder with a `workspace.json` and no registry behind
 * it, as the endpoint sees one; the home dir, where its lock lives, is a
 * throwaway.
 */
let dir = "";
let saved = "";

beforeEach(async () => {
  dir = await scratchDir("codewiki-mcp-workspace-");
  saved = join(dir, "saved");
  await mkdir(saved);
  await mkdir(join(dir, "repo", ".codewiki"), { recursive: true });
  await writeFile(
    join(saved, "workspace.json"),
    JSON.stringify({ version: 1, id: "ws1", name: "Shop", members: [], createdAt: "2026-12-04T00:00:00.000Z" }),
  );
  vi.stubEnv("HOME", join(dir, "home"));
  vi.stubEnv("USERPROFILE", join(dir, "home"));
  vi.stubEnv("CODEWIKI_TARGET", join(dir, "repo"));
  vi.stubEnv("CODEWIKI_WIKI_DIR", undefined);
  vi.stubEnv("CODEWIKI_WORKSPACE_DIR", saved);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function connect(readOnly = false) {
  const server = createCodewikiMcpServer({ authority: "direct", readOnly });
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return client;
}

type Structured = Record<string, unknown>;
const call = async (client: Client, name: string, args: Structured = {}) =>
  (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[]; structuredContent?: Structured };

describe("the Workspace map on the Live endpoint", () => {
  it("says the Workspace is not configured when CODEWIKI_WORKSPACE_DIR is unset, and changes nothing", async () => {
    vi.stubEnv("CODEWIKI_WORKSPACE_DIR", undefined);
    const client = await connect();
    for (const [name, args] of [
      ["get_workspace_map", {}],
      ["edit_workspace_external", { baseRevision: "none", op: "add", key: "stripe", kind: "third-party-api", name: "Stripe" }],
    ] as const) {
      const result = await call(client, name, args);
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain("No Workspace is configured. Set CODEWIKI_WORKSPACE_DIR");
    }
  });

  it("refuses a path that is not a save location", async () => {
    vi.stubEnv("CODEWIKI_WORKSPACE_DIR", join(dir, "repo"));
    const result = await call(await connect(), "get_workspace_map");
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("CODEWIKI_WORKSPACE_DIR does not name a Workspace save location");
  });

  it("reads the map, and adds an External and a Connection marked unverified, with the id CodeWiki mints", async () => {
    const client = await connect();
    const empty = await call(client, "get_workspace_map");
    expect(empty.structuredContent).toMatchObject({ status: "ok", revision: "none", ownProjectId: null, externals: [], connections: [] });

    const external = await call(client, "edit_workspace_external", {
      baseRevision: "none",
      op: "add",
      key: "n8n:order-sync",
      kind: "workflow",
      name: "Order sync",
      note: "Posts each order to the fulfilment API.",
    });
    expect(external.isError).toBeUndefined();
    expect(external.content[0]!.text).toContain("marked unverified");
    const afterExternal = external.structuredContent!.revision as string;

    // The caller never names the id of a Connection it adds.
    const named = await call(client, "edit_workspace_connection", {
      baseRevision: afterExternal,
      op: "add",
      connectionId: "01J00000000000000000000000",
      from: { external: "n8n:order-sync" },
      to: { projectId: "01J00000000000000000000001", featureId: "01J00000000000000000000002" },
      verb: "triggers",
    });
    expect(named.isError).toBe(true);

    const connection = await call(client, "edit_workspace_connection", {
      baseRevision: afterExternal,
      op: "add",
      from: { external: "n8n:order-sync" },
      to: { projectId: "01J00000000000000000000001", featureId: "01J00000000000000000000002" },
      verb: "triggers",
      evidence: [{ projectId: "01J00000000000000000000001", path: "src/orders.ts", symbol: "createOrder" }],
    });
    expect(connection.isError).toBeUndefined();
    const { connectionId, revision } = connection.structuredContent as { connectionId: string; revision: string };
    expect(connectionId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);

    const read = await call(client, "get_workspace_map");
    expect(read.structuredContent).toMatchObject({
      revision,
      unverified: { externals: 1, connections: 1 },
      connections: [
        {
          connectionId,
          unverified: true,
          evidence: [{ reference: { kind: "symbol", path: "src/orders.ts", symbol: "createOrder" }, capture: { state: "uncaptured" } }],
        },
      ],
    });
    expect(read.content[0]!.text).toContain(`${connectionId}  Order sync triggers Feature 01J00000000000000000000002`);
    const file = JSON.parse(await readFile(join(saved, "workspace-map.json"), "utf8"));
    expect(file).toMatchObject({ schemaVersion: 4, externals: [{ unverified: true }], connections: [{ unverified: true }] });

    // Built on an older revision, a write is refused.
    const stale = await call(client, "edit_workspace_external", { baseRevision: afterExternal, op: "remove", key: "n8n:order-sync" });
    expect(stale.isError).toBe(true);
    expect(stale.content[0]!.text).toContain("changed since this change was made");

    const removed = await call(client, "edit_workspace_external", { baseRevision: revision, op: "remove", key: "n8n:order-sync" });
    expect(removed.structuredContent).toMatchObject({ status: "written", removedConnections: [connectionId] });
  });

  it("refuses to remove what a person approved, and lets an edit put it back up for review", async () => {
    // What the app leaves once a person approved the External: no mark.
    await writeFile(
      join(saved, "workspace-map.json"),
      `${JSON.stringify({ schemaVersion: 3, externals: [{ key: "stripe", kind: "third-party-api", name: "Stripe", note: "" }], connections: [] }, null, 2)}\n`,
    );
    const client = await connect();
    const { revision } = (await call(client, "get_workspace_map")).structuredContent as { revision: string };
    const refused = await call(client, "edit_workspace_external", { baseRevision: revision, op: "remove", key: "stripe" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("a person removes it, in the app");
    expect(JSON.parse(await readFile(join(saved, "workspace-map.json"), "utf8")).externals).toHaveLength(1);

    const edited = await call(client, "edit_workspace_external", { baseRevision: revision, op: "edit", key: "stripe", note: "Payments." });
    expect(edited.isError).toBeUndefined();
    const next = edited.structuredContent!.revision as string;
    expect(JSON.parse(await readFile(join(saved, "workspace-map.json"), "utf8")).externals[0]).toMatchObject({ unverified: true });
    const removed = await call(client, "edit_workspace_external", { baseRevision: next, op: "remove", key: "stripe" });
    expect(removed.isError).toBeUndefined();
  });

  it("keeps the read and hides the writes under CODEWIKI_MCP_READONLY", async () => {
    const names = (await (await connect(true)).listTools()).tools.map((tool) => tool.name);
    expect(names).toContain("get_workspace_map");
    expect(names).not.toContain("edit_workspace_external");
    expect(names).not.toContain("edit_workspace_connection");
  });
});
