import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect } from "vitest";

export async function expectMermaidSave(bin: string, target: string, node = process.execPath) {
  const wiki = join(target, ".codewiki");
  await mkdir(wiki, { recursive: true });
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(target, "empty.gitconfig"),
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: target, env, stdio: "pipe" });
  git("init", "-q", "--initial-branch=main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "init");

  const client = new Client({ name: "mermaid-bundle-smoke", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: node,
    args: [bin],
    cwd: target,
    env: {
      ...env,
      CODEWIKI_TARGET: target,
      CODEWIKI_WIKI_DIR: wiki,
      CODEWIKI_MCP_AUTHORITY: "direct",
      CODEWIKI_MCP_READONLY: "0",
      CODEWIKI_TEST_STATE_DIR: join(target, "state"),
    },
  });
  const savePage = (title: string, diagram: string) => client.callTool({
    name: "save_page",
    arguments: { title, type: "flow", body: `# ${title}\n\nRequests move from A to B.\n\n${diagram}\n` },
  });
  const chart = '<Mermaid title="Request path" chart={`flowchart LR\n  A --> B`} />';
  try {
    await client.connect(transport);
    const saved = await savePage("Request routing", chart);
    expect(saved.structuredContent, JSON.stringify(saved)).toMatchObject({
      status: "created",
      page: { slug: "request-routing" },
    });
    expect(await readFile(join(wiki, "request-routing.mdx"), "utf8")).toContain(chart);

    const refused = await savePage("Invalid routing", chart.replace("A --> B", "A -- broken"));
    expect(refused.structuredContent).toMatchObject({
      status: "invalid",
      errors: [expect.stringMatching(/Mermaid "Request path": Parse error on line/i)],
    });
    expect(existsSync(join(wiki, "invalid-routing.mdx"))).toBe(false);
  } finally {
    await client.close().catch(() => {});
  }
}
