import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { scratchDir } from "@/test/scratch-dir";
import { maxCalls, studyServer } from "./tools";

it("restricts the independent reader to the snapshot, including search and the call budget", async () => {
  const root = await scratchDir("cw-study-tools-");
  const server = studyServer({
    log: join(root, "log"), files: { "repo/file.js": "export const n = 4;" },
    state: root, workspace: root, issued: [],
  });
  const client = new Client({ name: "reader", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    const names = (await client.listTools()).tools.map(tool => tool.name).sort();
    expect(names).toEqual(["find", "read"]);
    const read = (file: string) => client.callTool({ name: "read", arguments: { paths: [file] } });
    expect((await read("../gold.ts")).isError).toBe(true);
    expect((await read("constructor")).isError).toBe(true);
    const found = await client.callTool({ name: "find", arguments: { literal: "export" } });
    expect(JSON.stringify(found.content)).toContain("repo/file.js");
    for (let i = 3; i < maxCalls; i++) expect((await read("repo/file.js")).isError).toBe(false);
    expect((await read("repo/file.js")).isError).toBe(true);
  } finally {
    await Promise.all([client.close(), server.close()]);
    await rm(root, { recursive: true, force: true });
  }
});
