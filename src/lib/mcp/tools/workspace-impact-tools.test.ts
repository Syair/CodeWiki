import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCodewikiMcpServer } from "@/lib/mcp/server";
import { WorkspaceImpactSummarySchema } from "@/lib/wiki/workspace-impact/schema";
import * as impactSnapshot from "@/lib/wiki/workspace-impact/snapshot";
import { scratchDir } from "@/test/scratch-dir";
import { createImpactTransportFixture, transportRoute } from "@/test/workspace-impact-transport";

const summary = "get_workspace_impact";
const detail = "get_workspace_impact_detail";
const request = (member: string) => ({
  version: 1, member, input: { kind: "seeds", seeds: [{ kind: "file", path: transportRoute }] },
});

async function withClient(run: (client: Client) => Promise<void>) {
  const server = createCodewikiMcpServer({ authority: "direct", readOnly: true });
  const client = new Client({ name: "workspace-impact-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

describe("Workspace impact tool requests", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("tells both tools' callers to configure CODEWIKI_WORKSPACE_DIR when it is unset", async () => {
    vi.stubEnv("CODEWIKI_WORKSPACE_DIR", undefined);
    await withClient(async (client) => {
      for (const [name, args] of [
        [summary, request("00000000000000000000000001")],
        [detail, {
          version: 1,
          context: { version: 1, workspaceId: "orders", memberId: "im_" + "0".repeat(64), analysisId: "ia_" + "0".repeat(64) },
          ids: ["ii_" + "0".repeat(64)],
        }],
      ] as const) {
        const result = await client.callTool({ name, arguments: args });
        expect(result).toMatchObject({
          isError: true, content: [{ text: expect.stringContaining("Set CODEWIKI_WORKSPACE_DIR") }],
          _meta: { "codewiki/workspace-impact-error": { version: 1, code: "configuration" } },
        });
      }
    });
  });

  it("propagates MCP cancellation into the core summary and detail reads", async () => {
    const root = await scratchDir("impact-mcp-cancel-");
    try {
      const home = join(root, "home");
      await mkdir(home);
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      const fixture = await createImpactTransportFixture(root);
      vi.stubEnv("CODEWIKI_WORKSPACE_DIR", fixture.location);
      await withClient(async (client) => {
        const first = await client.callTool({ name: summary, arguments: request(fixture.member) });
        const saved = WorkspaceImpactSummarySchema.parse(first.structuredContent);
        for (const [name, args] of [
          [summary, request(fixture.member)],
          [detail, { version: 1, context: saved.context, ids: [saved.items[0]!.id] }],
        ] as const) {
          const started = Promise.withResolvers<AbortSignal>();
          const read = vi.spyOn(impactSnapshot, "readExact").mockImplementationOnce(async (_root, _path, _limit, signal) => {
            started.resolve(signal);
            await delay(2000, undefined, { signal });
            throw new Error("Expected the tool request to interrupt the read");
          });
          const controller = new AbortController();
          try {
            const pending = client.callTool({ name, arguments: args }, undefined, { signal: controller.signal, timeout: 5000 });
            const signal = await Promise.race([started.promise, pending.then(() => {
              throw new Error("The tool completed before reading impact evidence");
            })]);
            expect(signal.aborted).toBe(false);
            controller.abort(new Error("Fixture client cancelled"));
            await expect(pending).rejects.toBeDefined();
            await vi.waitFor(() => expect(signal.aborted).toBe(true));
          } finally {
            read.mockRestore();
          }
        }
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});
