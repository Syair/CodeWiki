import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { distBundle } from "../../../bin/dist-layout.mjs";

/** Shared attachment identity, independent of any feature tool allowlist. */
export const MCP_SERVER_KEY = "codewiki";
export const READONLY_MCP_AUTHORITY = "unattended" as const;

/* ------------------------------------------------------------------ */
/* CLI MCP attachment                                                  */
/* ------------------------------------------------------------------ */

/**
 * Author the per-invocation MCP config the claude transport attaches with
 * `--mcp-config` (ADR-0052). The spawned server is the Live endpoint itself,
 * pointed at this WikiTarget via its own env contract; `--strict-mcp-config`
 * keeps the user's own MCP servers out of the run. Returns the config path
 * and a cleanup that best-effort deletes it. Review (ADR-0070) attaches the
 * same read-only endpoint, pointed at its snapshot.
 */
export async function writeReadOnlyMcpConfig(target: {
  cwd: string;
  wikiDir: string;
  /** The CodeWiki app root (where dist/ and scripts/ live). */
  appRoot?: string;
}): Promise<{ configPath: string; cleanup: () => Promise<void> }> {
  const appRoot = target.appRoot ?? process.cwd();
  const bundled = distBundle(appRoot, "mcp");
  // Dev fallback: the sanctioned launcher builds the ESM bundle then runs it
  // (the server cannot run from source under tsx — see scripts/mcp-dev.mjs).
  const entry = existsSync(bundled) ? bundled : join(appRoot, "scripts", "mcp-dev.mjs");
  const config = {
    mcpServers: {
      [MCP_SERVER_KEY]: {
        command: process.execPath,
        args: [entry],
        env: {
          CODEWIKI_TARGET: target.cwd,
          CODEWIKI_WIKI_DIR: target.wikiDir,
          // Ask is read-only (ADR-0052): the endpoint registers no write tool
          // and persists no cache, rather than relying on the CLI allowlist
          // alone. Pinning Unattended keeps it from taking direct authority
          // whenever CI happens to be unset (ADR-0059), and matches the
          // authority the read tool texts are worded for.
          CODEWIKI_MCP_READONLY: "1",
          CODEWIKI_MCP_AUTHORITY: READONLY_MCP_AUTHORITY,
        },
      },
    },
  };
  const dir = join(tmpdir(), "codewiki-ask");
  await mkdir(dir, { recursive: true });
  const configPath = join(dir, `mcp-${randomBytes(8).toString("hex")}.json`);
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");
  return {
    configPath,
    cleanup: async () => {
      try {
        await unlink(configPath);
      } catch {
        // Best-effort: a leaked config is inert and tmp-cleaned eventually.
      }
    },
  };
}

