/**
 * Entry point for the `codewiki-mcp` stdio server.
 *
 * Spawned as a child process by an external agent (`command: "codewiki-mcp"`),
 * it talks JSON-RPC over stdin/stdout — so logging must go to stderr, never
 * stdout. esbuild bundles this file (with lib/wiki inlined, the Next runtime
 * excluded) to `dist/mcp/server.mjs`; the dev path (`pnpm mcp:dev`,
 * scripts/mcp-dev.mjs) builds and runs that same bundle — running from source
 * under tsx breaks the save_page compile gate on ESM-only estree-walker.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createCodewikiMcpServer } from "@/lib/mcp/server";
import { boundedStdioInput } from "@/lib/mcp/stdio-frames";
import { defaultImpactToolArguments } from "@/lib/mcp/tools/workspace-impact-tools";

async function main(): Promise<void> {
  const server = createCodewikiMcpServer();
  const input = boundedStdioInput();
  const transport = new StdioServerTransport(input);
  transport.onmessage = defaultImpactToolArguments;
  input.once("error", (error) => {
    process.exitCode = 1;
    console.error(`codewiki-mcp: ${error.message}`);
    process.stdin.destroy();
    void server.close().catch(() => {});
  });
  await server.connect(transport);
  process.stdin.pipe(input);
  // Connected; the transport now owns the process lifetime over stdio.
}

main().catch((err) => {
  console.error("codewiki-mcp: fatal:", err);
  process.exit(1);
});
