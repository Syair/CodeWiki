import { appendFileSync, readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { detail, type summary } from "./impact";
import type { Fixture } from "./fixtures";

// The Agent gets literal search and reads over this snapshot only. It
// cannot choose a filesystem path, shell command, repository or revision.
type Access = Pick<Fixture, "state" | "workspace" | "files"> & {
  context?: ReturnType<typeof summary>["context"];
  issued: string[];
  log: string;
};
export const maxCalls = 12;
export const tools = ["read", "find", "detail"];

export function studyServer(access: Access) {
  const server = new McpServer({ name: "study", version: "1" });
  let calls = 0;
  function run(tool: string, input: string[], generate: () => unknown) {
    const start = performance.now();
    let text: string;
    let error = false;
    try {
      if (++calls > maxCalls) throw new Error("Limit");
      text = JSON.stringify(generate());
    } catch {
      error = true;
      text = calls > maxCalls ? "Tool budget exhausted. Return your answer now." : "Invalid or unavailable selection.";
    }
    appendFileSync(access.log, JSON.stringify({
      tool, input, error, ms: Math.round(performance.now() - start), bytes: Buffer.byteLength(text),
    }) + "\n");
    return { content: [{ type: "text" as const, text }], isError: error };
  }
  server.registerTool("read", {
    description: "Read up to three files from the supplied inventory. Use paths exactly as listed.",
    inputSchema: { paths: z.array(z.string().max(128)).min(1).max(3) },
  }, ({ paths }) => run("read", paths, () => Object.fromEntries(paths.map(path => {
    if (!Object.hasOwn(access.files, path)) throw new Error("Not in inventory");
    return [path, access.files[path]];
  }))));
  server.registerTool("find", {
    description: "Find a case-sensitive literal in all source files and manifests. Returns matching lines by path.",
    inputSchema: { literal: z.string().min(1).max(80) },
  }, ({ literal }) => run("find", [literal], () => Object.entries(access.files).flatMap(([file, text]) =>
    text.split("\n").filter(line => line.includes(literal)).map(line => ({ file, line })),
  )));
  if (access.context) {
    server.registerTool("detail", {
      description: "Expand one to five item or evidence ids from your CodeWiki summary for more evidence.",
      inputSchema: { ids: z.array(z.string().max(128)).min(1).max(5) },
    }, ({ ids }) => run("detail", ids, () => {
      if (ids.some(id => !access.issued.includes(id))) throw new Error("Unknown id");
      return detail(access, access.context!, ids).view;
    }));
  }
  return server;
}

export async function serve(path: string) {
  const access: Access = JSON.parse(readFileSync(path, "utf8"));
  await studyServer(access).connect(new StdioServerTransport());
}
