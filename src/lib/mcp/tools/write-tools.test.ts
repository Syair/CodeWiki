import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { REVALIDATION_FORBIDDEN } from "@/lib/wiki/publish/caller-authority";

const ops = vi.hoisted(() => ({ revalidatePageOp: vi.fn() }));

vi.mock("@/lib/mcp/operations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mcp/operations")>()),
  revalidatePageOp: ops.revalidatePageOp,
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
    expect(ops.revalidatePageOp).toHaveBeenCalledWith("auth", undefined);
  });
});
