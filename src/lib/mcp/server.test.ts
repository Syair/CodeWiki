import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WIKI_DIR } from "@/lib/wiki/read";
import { createCodewikiMcpServer } from "./server";

async function page(dir: string, slug: string, title: string, type = "flow") {
  const src = ["---", `id: ${slug.toUpperCase()}`, `title: ${title}`, `type: ${type}`, "generated_at_sha: abc1234", "---", "", `# ${title}`, "", "Body text.", ""].join("\n");
  await writeFile(join(dir, WIKI_DIR, `${slug}.mdx`), src, "utf8");
}

async function connect(opts: { readOnly?: boolean } = {}) {
  const server = createCodewikiMcpServer(opts);
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return { server, client };
}

describe("createCodewikiMcpServer", () => {
  let cwd: string;
  const prevTarget = process.env.CODEWIKI_TARGET;
  const prevAgent = process.env.CODEWIKI_AGENT;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "mcp-server-"));
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    process.env.CODEWIKI_TARGET = cwd;
    delete process.env.CODEWIKI_AGENT;
    await page(cwd, "login-flow", "Login flow");
    await page(cwd, "retry-logic", "Retry logic");
  });
  afterEach(async () => {
    process.env.CODEWIKI_TARGET = prevTarget;
    process.env.CODEWIKI_AGENT = prevAgent;
    await rm(cwd, { recursive: true, force: true });
  });

  it("exposes the read tools plus expand by default", async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["expand", "find_related", "get_page", "get_routing_map"]);
  });

  it("omits expand in read-only mode", async () => {
    const { client } = await connect({ readOnly: true });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("expand");
    expect(names).toContain("find_related");
  });

  it("find_related returns structured matches", async () => {
    const { client } = await connect();
    const res = await client.callTool({ name: "find_related", arguments: { query: "login" } });
    expect(res.isError).toBeFalsy();
    const related = (res.structuredContent as { related: { slug: string }[] }).related;
    expect(related.some((r) => r.slug === "login-flow")).toBe(true);
  });

  it("get_page returns a page, and errors on a miss", async () => {
    const { client } = await connect();
    const ok = await client.callTool({ name: "get_page", arguments: { ref: "login-flow" } });
    expect(ok.isError).toBeFalsy();
    expect((ok.structuredContent as { title: string }).title).toBe("Login flow");

    const miss = await client.callTool({ name: "get_page", arguments: { ref: "nope" } });
    expect(miss.isError).toBe(true);
  });

  it("get_routing_map returns the map", async () => {
    const { client } = await connect();
    const res = await client.callTool({ name: "get_routing_map", arguments: {} });
    expect(res.isError).toBeFalsy();
    const map = res.structuredContent as { version: number; pages: unknown[] };
    expect(map.version).toBe(2);
    expect(map.pages.length).toBe(2);
  });

  it("serves the routing-map resource", async () => {
    const { client } = await connect();
    const res = await client.readResource({ uri: "codewiki://routing-map" });
    expect(res.contents[0].mimeType).toBe("application/json");
    const map = JSON.parse((res.contents[0] as { text: string }).text);
    expect(map.pages).toHaveLength(2);
  });

  it("serves a page resource by slug", async () => {
    const { client } = await connect();
    const res = await client.readResource({ uri: "codewiki://page/retry-logic" });
    expect((res.contents[0] as { text: string }).text).toContain("Body text.");
  });

  it("expand errors clearly when CODEWIKI_AGENT is unset", async () => {
    const { client } = await connect();
    const res = await client.callTool({
      name: "expand",
      arguments: { concept: "some uncovered concept" },
    });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("CODEWIKI_AGENT");
  });
});
