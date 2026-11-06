import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { REVALIDATION_FORBIDDEN } from "@/lib/wiki/publication/caller-authority";
import { PageRevisionConflict } from "@/lib/wiki/publication/publication-errors";

const ops = vi.hoisted(() => ({ revalidatePageOp: vi.fn(), repairCrossLinkOp: vi.fn() }));

vi.mock("@/lib/wiki/operations/operations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/operations/operations")>()),
  revalidatePageOp: ops.revalidatePageOp,
  repairCrossLinkOp: ops.repairCrossLinkOp,
}));
vi.mock("@/lib/wiki/store/target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/store/target")>()),
  resolveAgentWikiTarget: async (cwd: string | undefined) => ({ cwd: cwd ?? "/repo", wikiDir: "/repo/.codewiki" }),
}));

import { registerWriteTools } from "./write-tools";

afterEach(() => {
  vi.clearAllMocks();
});

async function directClient() {
  const server = new McpServer({ name: "codewiki-test", version: "0.0.0" });
  registerWriteTools(server, { authority: "direct" });
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return client;
}

/**
 * A forbidden Revalidation reads the same on every surface (ADR-0059): the
 * Live endpoint's revalidate_page prints the bytes the reader's dialog
 * prints, from the one constant both import, so neither can drift into
 * words the other no longer says.
 */
describe("revalidate_page's forbidden result", () => {
  it("prints the one forbidden-Revalidation wording the reader prints", async () => {
    ops.revalidatePageOp.mockResolvedValue({ status: "forbidden" });
    const client = await directClient();

    const result = await client.callTool({ name: "revalidate_page", arguments: { ref: "auth" } });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: REVALIDATION_FORBIDDEN }]);
    expect(ops.revalidatePageOp).toHaveBeenCalledWith(
      { cwd: "/repo", wikiDir: "/repo/.codewiki" },
      "auth",
      { authority: "direct" },
    );
  });
});

/**
 * A thrown refusal reads as the caller's on every transport: the Page that
 * moved under a repair is a 409 with this message over HTTP, and the same
 * words here, never an "Unexpected error".
 */
describe("a refusal thrown by a write", () => {
  it("reports a Page that moved under the write in its own words", async () => {
    const moved = new PageRevisionConflict("auth");
    ops.repairCrossLinkOp.mockRejectedValue(moved);
    const client = await directClient();

    const result = await client.callTool({
      name: "repair_crosslink",
      arguments: { slug: "auth", from: "Old", to: "New" },
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: moved.message }]);
  });
});

/**
 * ADR-0020's result convention: an expected outcome the caller branches on is
 * a normal result with a `status`, and `isError` is for "could not complete".
 * repair_crosslink's description tells the Agent to branch on
 * "no-such-target" and "no-such-link", so both must come back as statuses.
 */
describe("repair_crosslink's not-found outcomes", () => {
  it.each([
    [{ status: "no-such-target", title: "Missing" }],
    [{ status: "no-such-link", from: "Old" }],
  ])("returns %o as a branchable status", async (outcome) => {
    ops.repairCrossLinkOp.mockResolvedValue(outcome);
    const client = await directClient();

    const result = await client.callTool({
      name: "repair_crosslink",
      arguments: { slug: "auth", from: "Old", to: "Missing" },
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(outcome);
  });

  it("still reports a Page that does not exist as could-not-complete", async () => {
    ops.repairCrossLinkOp.mockResolvedValue({ status: "not-found", slug: "nope" });
    const client = await directClient();

    const result = await client.callTool({
      name: "repair_crosslink",
      arguments: { slug: "nope", from: "Old", to: null },
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });

  it("describes only statuses its output schema declares", async () => {
    const client = await directClient();
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "repair_crosslink")!;
    const declared = (tool.outputSchema?.properties?.status as { enum: string[] }).enum;

    const described = [...(tool.description ?? "").matchAll(/"([a-z-]+)"/g)].map((match) => match[1]);
    expect(described).toEqual(expect.arrayContaining(["no-such-target", "no-such-link"]));
    for (const status of described) expect(declared).toContain(status);
  });
});
