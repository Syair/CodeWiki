#!/usr/bin/env node
/**
 * `codewiki-mcp` — the live agent endpoint (ADR-0020).
 *
 * A stdio MCP server an external agent registers as `command: "codewiki-mcp"`.
 * It exposes the wiki's read surface (routing map + pages) and the expand /
 * find-related operations, operating on the codebase named by CODEWIKI_TARGET
 * (or the current directory). See the bundle entry at src/lib/mcp/main.ts.
 *
 * This shim just loads the esbuild bundle, which runs the server on import.
 */

import "../dist/mcp/server.mjs";
