import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { scratchDir } from "@/test/scratch-dir";
import { maxCalls, studyServer, studyToolList, type Access, type Arm, type Inventory } from "./tools";

const paths = ["caller/index.js"];
const source = "export const value = 1";

function access(arm: Arm, inventory: Inventory, log: string): Access {
  return {
    files: { [paths[0]]: source }, issued: [], log, workspace: "", state: "",
    experiment: {
      inventory, arm, query: { member: "provider", input: { kind: "seeds", seeds: [{ kind: "file", path: "index.js" }] } },
    },
  };
}

async function exercise(config: Access, run: (client: Client) => Promise<void>) {
  const server = studyServer(config);
  const client = new Client({ name: "offline-reader", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    await run(client);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

describe("study capability boundaries", () => {
  it("offers optional discovery only to open readers and the optional query only to D", async () => {
    const names = async (arm: Arm, inventory: Inventory) =>
      (await studyToolList(access(arm, inventory, ""))).map(t => t.name).sort();
    expect(await names("A", "listed")).toEqual(["find", "read"]);
    expect(await names("A", "open")).toEqual(["find", "list", "read"]);
    expect(await names("C", "listed")).toEqual(["expand", "find", "read"]);
    expect(await names("D", "open")).toEqual(["expand", "find", "hint", "list", "read"]);
    const list = await studyToolList(access("D", "open", ""));
    expect(JSON.stringify(list)).not.toMatch(/gold|witness|caller\/index|workspaceLocation|"snapshot"|checkoutTokens|provider/);
    expect(list.find(t => t.name === "hint")?.inputSchema.properties).toHaveProperty("signals");
  });

  it("refuses arbitrary input and pre-query expansion without logging rejected text or source", async () => {
    const root = await scratchDir("cw-study-tools-");
    try {
      const config = access("D", "open", join(root, "reads"));
      await exercise(config, async client => {
        const request = async (name: string, args: Record<string, unknown>) =>
          client.callTool({ name, arguments: args });
        for (const path of ["../gold.ts", "constructor", "__proto__", "reader/test.js"]) {
          expect((await request("read", { paths: [path] })).isError).toBe(true);
        }
        expect((await request("hint", { mode: "auto", workspace: "../gold.ts" })).isError).toBe(true);
        expect((await request("expand", { ids: ["forged"] })).isError).toBe(true);
        expect((await request("read", { paths })).isError).toBe(false);
        expect((await request("find", { literal: "value" })).isError).toBe(false);
      });
      const log = await readFile(config.log, "utf8");
      expect(log.trim().split("\n")).toHaveLength(8);
      expect(log).not.toMatch(/gold|forged|constructor|__proto__|reader\/test|value/);
      expect(log).toContain(paths[0]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["A", "B", "C", "D"] as const)("charges automatic, failed and repeated calls on %s across restarts", async arm => {
    const root = await scratchDir("cw-study-tools-");
    try {
      const config = access(arm, "listed", join(root, "reads"));
      const used = arm === "B" || arm === "C" ? 1 : 0;
      await exercise(config, async client => {
        const invalid = await client.callTool({ name: "read", arguments: { paths: [] } });
        expect(invalid.isError).toBe(true);
        for (let i = 1 + used; i < maxCalls; i++) {
          const response = await client.callTool({ name: "read", arguments: { paths } });
          expect(response.isError).toBe(false);
        }
      });
      await exercise(config, async client => {
        const last = await client.callTool({ name: "find", arguments: { literal: "value" } });
        expect(last.isError).toBe(true);
        expect(JSON.stringify(last.content)).toContain("unresolved scope");
      });
      const records = (await readFile(config.log, "utf8")).trim().split("\n");
      expect(records).toHaveLength(maxCalls + 1 - used);
      expect(JSON.parse(records.at(-1)!)).toMatchObject({ failure: "budget", error: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
