import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpAuthority } from "@/lib/mcp/authority";

const ops = vi.hoisted(() => ({ featureMapOp: vi.fn(), editFeatureMapOp: vi.fn() }));

vi.mock("@/lib/wiki/operations/feature-map-ops", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/operations/feature-map-ops")>()),
  featureMapOp: ops.featureMapOp,
  editFeatureMapOp: ops.editFeatureMapOp,
}));
vi.mock("@/lib/wiki/store/target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/store/target")>()),
  resolveAgentWikiTarget: async (cwd: string | undefined) => ({ cwd: cwd ?? "/repo", wikiDir: "/repo/.codewiki" }),
}));

import { registerReadTools } from "./read-tools";
import { registerWriteTools } from "./write-tools";

const TARGET = { cwd: "/repo", wikiDir: "/repo/.codewiki" };

afterEach(() => {
  vi.clearAllMocks();
});

async function client(authority: McpAuthority) {
  const server = new McpServer({ name: "codewiki-test", version: "0.0.0" });
  registerReadTools(server, {}, { authority });
  registerWriteTools(server, { authority });
  const connected = new Client({ name: "test", version: "0.0.0" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), connected.connect(clientT)]);
  return connected;
}

const DIFF = {
  features: [
    {
      kind: "changed",
      item: "feature:x",
      featureId: "x",
      name: "Sign in",
      fields: [],
      evidence: { added: [], removed: [] },
      reverified: true,
      links: { added: ["Hands over to “Search the wiki”"], removed: [] },
    },
  ],
  featureDomains: [],
  appScope: null,
  checkedScope: { added: [], removed: [] },
  unknowns: { added: [], removed: [] },
};

describe("the Feature map on the Live endpoint", () => {
  it("reads one Feature with where it hands over to and where it is reached from", async () => {
    ops.featureMapOp.mockResolvedValue({
      status: "ok",
      revision: "sha256:abc",
      feature: {
        featureId: "x",
        name: "Sign in",
        userGoal: "Get in.",
        handsOverTo: [
          { featureId: "y", name: "Search the wiki" },
          { projectId: "P", featureId: "z", unverified: true },
        ],
        reachedFrom: [{ featureId: "w", name: "Open a codebase" }],
      },
    });
    const result = await (await client("direct")).callTool({
      name: "get_feature_map",
      arguments: { feature: "Sign in" },
    });

    expect(ops.featureMapOp).toHaveBeenCalledWith(TARGET, { feature: "Sign in" });
    expect(result.isError).toBeFalsy();
    expect((result.content as { text: string }[])[0]!.text).toBe(
      "Sign in (x) — Get in.\nHands over to: Search the wiki; z of project P (unverified)\n" +
        "Reached from: Open a codebase\nMap revision: sha256:abc",
    );
  });

  it("reports a wiki with no map as could-not-complete, in the op's words", async () => {
    ops.featureMapOp.mockResolvedValue({ status: "missing", message: "There is no Feature map." });
    const result = await (await client("unattended")).callTool({ name: "get_feature_map", arguments: {} });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "There is no Feature map." }]);
  });

  it("edits as the direct change-author, and says a dry run wrote nothing", async () => {
    ops.editFeatureMapOp.mockResolvedValue({ status: "preview", revision: "sha256:abc", diff: DIFF });
    const edit = { baseRevision: "sha256:abc", change: [{ featureId: "x", handsOverTo: [{ feature: "y" }] }] };
    const result = await (await client("direct")).callTool({
      name: "edit_feature_map",
      arguments: { edit, dryRun: true },
    });

    expect(ops.editFeatureMapOp).toHaveBeenCalledWith(TARGET, edit, { authority: "direct", dryRun: true });
    expect((result.content as { text: string }[])[0]!.text).toBe(
      "Dry run: nothing was written. The edit would make these changes:\n~ Sign in\n    + Hands over to “Search the wiki”",
    );
    expect(result.structuredContent).toMatchObject({ status: "preview" });
  });

  it("returns a refused edit as could-not-complete with every problem", async () => {
    ops.editFeatureMapOp.mockResolvedValue({
      status: "refused",
      code: "invalid",
      message: "The edit does not fit the map. Nothing was written.",
      problems: ["change[0].featureId: the map holds no Feature with the id q."],
    });
    const result = await (await client("direct")).callTool({
      name: "edit_feature_map",
      arguments: { edit: { baseRevision: "r" } },
    });

    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0]!.text).toBe(
      "The edit does not fit the map. Nothing was written.\n- change[0].featureId: the map holds no Feature with the id q.",
    );
  });

  it("is not on an Unattended endpoint's list: an Unattended run never writes the map", async () => {
    const { tools } = await (await client("unattended")).listTools();
    const names = tools.map((tool) => tool.name);

    expect(names).toContain("get_feature_map");
    expect(names).not.toContain("edit_feature_map");
  });
});
