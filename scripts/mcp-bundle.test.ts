/**
 * Smoke test for the artifact users actually run.
 *
 * `src/lib/mcp/server.test.ts` exercises the server through an in-memory
 * transport against the TypeScript sources. That proves the logic and nothing
 * about the shipped bundle: three separate packaging regressions reached npm
 * past a green suite — a bundle that was never emitted, a vendored tree-sitter
 * directory the runtime probe no longer looked in, and bin shebangs that no
 * POSIX host could execute.
 *
 * So this one builds the esbuild bundle, spawns `bin/codewiki-mcp.mjs` as a
 * real child process over real stdio, and asks it for its tools the way an
 * external agent would. If the bundle is missing, unloadable, or answers
 * differently from the source, this fails.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MCP_READ_TOOL_NAMES, MCP_TOOL_NAMES, MCP_UNATTENDED_TOOL_NAMES } from "@/lib/mcp/tool-names";
import { DIST_DIR, locateBundle } from "../bin/dist-layout.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bin = join(root, "bin", "codewiki-mcp.mjs");
const bundle = join(root, "dist", "mcp", "server.mjs");

// The full pipeline needs a `next build`; `--mcp-only` narrows the build to the
// MCP artifacts, which is the whole surface this test is about.
const BUILD_TIMEOUT_MS = 180_000;

let cwd: string;

/**
 * The spawn environment. The authority is set after `...process.env`, so it
 * overrides whatever the runner exports: GitHub Actions sets CI=true, under
 * which a bundle left to its default runs Unattended.
 */
function spawnEnv(authority: "direct" | "unattended"): Record<string, string> {
  return {
    ...process.env,
    CODEWIKI_TARGET: cwd,
    CODEWIKI_MCP_AUTHORITY: authority,
  } as Record<string, string>;
}

describe("the packaged codewiki-mcp", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [join(root, "scripts", "build-mcp.mjs"), "--mcp-only"], {
      cwd: root,
      stdio: "pipe",
    });
  }, BUILD_TIMEOUT_MS);

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), "codewiki-mcp-bundle-"));
    await mkdir(join(cwd, ".codewiki"), { recursive: true });
    await writeFile(
      join(cwd, ".codewiki", "alpha.mdx"),
      ["---", "id: ALPHA", "title: Alpha", "type: flow", "generated_at_sha: abc1234", "---", "", "# Alpha", "", "Body text.", ""].join("\n"),
      "utf8",
    );
  });

  afterAll(async () => {
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  it("emits a bundle and the tree-sitter runtime beside it", () => {
    expect(existsSync(bundle)).toBe(true);
    // The probe in lib/code/treesitter resolves grammars relative to the
    // bundle. When these disagree the server still starts and simply never
    // resolves a symbol — a silent degradation, which is why it shipped.
    expect(existsSync(join(root, "dist", "node_modules", "web-tree-sitter"))).toBe(true);
  });

  it("starts over stdio and lists the same tools the source server exposes", async () => {
    const client = new Client({ name: "bundle-smoke", version: "0.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin],
      cwd,
      env: spawnEnv("direct"),
    });

    try {
      await client.connect(transport);
      const names = (await client.listTools()).tools.map((t) => t.name).sort();
      // The same declaration src/lib/mcp/server.test.ts asserts against, so a
      // tool added to the source can't pass there and go unnoticed here. If
      // this disagrees, the bundle is not the server this repo tests.
      expect(names).toEqual([...MCP_TOOL_NAMES]);
    } finally {
      await client.close().catch(() => {});
    }
  }, 60_000);

  it("drops revalidate_page when spawned Unattended, through the real env parser", async () => {
    const client = new Client({ name: "bundle-smoke", version: "0.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin],
      cwd,
      env: spawnEnv("unattended"),
    });

    try {
      await client.connect(transport);
      const names = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(names).toEqual([...MCP_UNATTENDED_TOOL_NAMES]);
      expect(names).not.toContain("revalidate_page");
    } finally {
      await client.close().catch(() => {});
    }
  }, 60_000);

  it("is the entry Ask spawns from the published server's cwd, and starts read-only there", async () => {
    // Ask's claude transport attaches the bundle by path, found from the web
    // server's cwd: <pkg>/dist in a published install (bin/codewiki.mjs).
    const distDir = join(root, DIST_DIR);
    const entry = locateBundle(distDir, "mcp");
    expect(entry).toBe(bundle);

    const client = new Client({ name: "bundle-smoke", version: "0.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry!],
      cwd: distDir,
      env: { ...spawnEnv("unattended"), CODEWIKI_MCP_READONLY: "1" },
    });

    try {
      await client.connect(transport);
      const names = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(names).toEqual([...MCP_READ_TOOL_NAMES].sort());
    } finally {
      await client.close().catch(() => {});
    }
  }, 60_000);

  it("serves a real page through the bundle, not just a handshake", async () => {
    // tools/list only proves the module loaded. Reading a page proves the
    // inlined lib/wiki subgraph works in the bundled form too.
    const client = new Client({ name: "bundle-smoke", version: "0.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin],
      cwd,
      env: spawnEnv("direct"),
    });

    try {
      await client.connect(transport);
      const out = await client.callTool({ name: "get_page", arguments: { ref: "alpha" } });
      expect(JSON.stringify(out)).toContain("Body text.");
      expect(out).not.toMatchObject({ isError: true });
    } finally {
      await client.close().catch(() => {});
    }
  }, 60_000);

  it("reads and writes a Workspace map at CODEWIKI_WORKSPACE_DIR, marking what it writes unverified", async () => {
    // A save location as the app leaves one, reached by its path alone. The
    // home dir, where its lock lives, is the scratch dir's, never the user's.
    const saved = join(cwd, "saved");
    await mkdir(saved, { recursive: true });
    await writeFile(
      join(saved, "workspace.json"),
      JSON.stringify({ version: 1, id: "ws1", name: "Shop", members: [], createdAt: "2026-12-04T00:00:00.000Z" }),
    );
    const home = join(cwd, "home");
    const client = new Client({ name: "bundle-smoke", version: "0.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin],
      cwd,
      env: { ...spawnEnv("direct"), HOME: home, USERPROFILE: home, CODEWIKI_WORKSPACE_DIR: saved },
    });

    try {
      await client.connect(transport);
      const read = (await client.callTool({ name: "get_workspace_map", arguments: {} })) as { structuredContent?: { revision: string } };
      expect(read).not.toMatchObject({ isError: true });
      const added = (await client.callTool({
        name: "edit_workspace_external",
        arguments: { baseRevision: read.structuredContent!.revision, op: "add", key: "sqs:orders", kind: "queue", name: "Orders" },
      })) as { structuredContent?: { revision: string } };
      expect(added).not.toMatchObject({ isError: true });
      const connection = (await client.callTool({
        name: "edit_workspace_connection",
        arguments: {
          baseRevision: added.structuredContent!.revision,
          op: "add",
          from: { external: "sqs:orders" },
          to: { projectId: "01J00000000000000000000001", featureId: "01J00000000000000000000002" },
          verb: "triggers",
        },
      })) as { structuredContent?: { connectionId: string } };
      expect(connection).not.toMatchObject({ isError: true });
      const file = JSON.parse(await readFile(join(saved, "workspace-map.json"), "utf8"));
      expect(file).toMatchObject({
        schemaVersion: 4,
        externals: [{ key: "sqs:orders", unverified: true }],
        connections: [{ connectionId: connection.structuredContent!.connectionId, unverified: true }],
      });

      // Once a person approved the External (the app drops the mark), the endpoint will not remove it.
      await writeFile(
        join(saved, "workspace-map.json"),
        `${JSON.stringify({ schemaVersion: 3, externals: [{ key: "stripe", kind: "third-party-api", name: "Stripe", note: "" }], connections: [] }, null, 2)}\n`,
      );
      const approved = (await client.callTool({ name: "get_workspace_map", arguments: {} })) as { structuredContent?: { revision: string } };
      const refused = (await client.callTool({
        name: "edit_workspace_external",
        arguments: { baseRevision: approved.structuredContent!.revision, op: "remove", key: "stripe" },
      })) as { isError?: boolean; content: { text: string }[] };
      expect(refused.isError).toBe(true);
      expect(refused.content[0]!.text).toContain("a person removes it, in the app");
    } finally {
      await client.close().catch(() => {});
    }
  }, 60_000);

});
