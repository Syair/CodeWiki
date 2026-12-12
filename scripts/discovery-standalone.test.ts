import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it, vi } from "vitest";
import { discoveryFixture } from "@/test/discovery-transport";
import { scratchDir } from "@/test/scratch-dir";
import { LOCAL_TOKEN_ENV } from "../bin/local-auth.mjs";
import { writeServerInfoFile } from "../bin/server-info.mjs";

// A separate CLI process and a read-only stdio session must reach the very
// proposal the app can review, across separately bundled Next routes.
it.skipIf(process.env.CODEWIKI_REQUIRE_STANDALONE !== "1")(
  "shares a pack-only Discovery Run across the shipped CLI, MCP and browser routes", async () => {
    const root = await scratchDir("cw-discovery-standalone-");
    const home = join(root, "state");
    const target = join(root, "web");
    const token = randomBytes(32).toString("base64url");
    const node = process.env.CODEWIKI_PACKAGED_NODE ?? process.execPath;
    const client = new Client({ name: "discovery-smoke", version: "1" });
    vi.stubEnv("CODEWIKI_TEST_STATE_DIR", home);
    vi.stubEnv("CODEWIKI_TARGET", target);
    const dist = resolve("dist");
    const listener = createServer().listen(0, "127.0.0.1");
    await once(listener, "listening");
    const { port } = listener.address() as AddressInfo;
    await new Promise<void>(done => listener.close(() => done()));
    const url = "http://127.0.0.1:" + port;
    const server = spawn(process.execPath, [join(dist, "server.js")], {
      cwd: dist, windowsHide: true, stdio: "ignore",
      env: { ...process.env, [LOCAL_TOKEN_ENV]: token, PORT: String(port), HOSTNAME: "127.0.0.1" },
    });
    const stopped = once(server, "exit");
    try {
      const { location, workspace, original, map } = await discoveryFixture(root);
      const route = url + "/api/workspaces/relationship-discovery";
      const query = "?id=" + encodeURIComponent(workspace.id);
      await vi.waitFor(async () => {
        const response = await fetch(route + query, { signal: AbortSignal.timeout(1000) });
        expect(await response.json()).toEqual({ run: null });
      }, { timeout: 15_000, interval: 150 });
      await writeServerInfoFile(join(home, "server.json"), {
        port, url: "http://localhost:" + port, pid: server.pid, localToken: token,
      });
      const bin = resolve("bin/codewiki.mjs");
      const { stdout } = await promisify(execFile)(node, [
        bin, "workspace-discovery", "start", "--workspace", location, "--agent", "claude", "--json",
      ], { cwd: root, timeout: 25_000, windowsHide: true });
      const { run } = JSON.parse(stdout);
      expect(run.workspaceId).toBe(workspace.id);
      await vi.waitFor(async () => {
        const response = await fetch(route + query);
        expect(await response.json()).toMatchObject({ run: { id: run.id, phase: "complete" } });
      }, { timeout: 15_000, interval: 150 });
      await client.connect(new StdioClientTransport({
        command: node, args: [resolve("bin/codewiki-mcp.mjs")], cwd: root,
        env: { CODEWIKI_TARGET: target, CODEWIKI_TEST_STATE_DIR: home,
          CODEWIKI_WORKSPACE_DIR: location, CODEWIKI_MCP_READONLY: "1" },
      }));
      const read = () => client.callTool({ name: "get_workspace_discovery", arguments: { runId: run.id } });
      const result = await read();
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        run: { id: run.id, phase: "complete", usage: { requests: 0 }, diagnostics: { mode: "pack-only" },
          proposal: { rows: [{ committable: false, evidence: [{ requestPath: "/orders" }] }] } },
      });
      expect(JSON.stringify(result)).not.toContain(token);
      expect(await readFile(map, "utf8")).toBe(original);
      const discarded = await fetch(route + "/decision" + query, {
        method: "POST", headers: { Origin: url, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "discard", runId: run.id }),
      });
      expect(discarded.ok).toBe(true);
      expect((await read()).isError).toBe(true);
      expect(await readFile(map, "utf8")).toBe(original);
    } finally {
      await client.close();
      server.kill();
      await stopped;
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 4 });
    }
  }, 90_000,
);
