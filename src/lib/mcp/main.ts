/**
 * Entry point for the `codewiki-mcp` stdio server (ADR-0020).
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

export async function main(): Promise<void> {
  const server = createCodewikiMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Connected; the transport now owns the process lifetime over stdio.
}

main().catch((err) => {
  console.error("codewiki-mcp: fatal:", err);
  process.exit(1);
});
