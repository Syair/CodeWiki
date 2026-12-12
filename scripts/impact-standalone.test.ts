import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { request, type OutgoingHttpHeaders } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scratchDir } from "@/test/scratch-dir";
import { LOCAL_TOKEN_ENV, LOCAL_TOKEN_HEADER } from "../bin/local-auth.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const entry = join(dist, "server.js");
const stamp = join(dist, ".codewiki-build.json");
const inputs = [
  "src/proxy.ts", "src/lib/http/request-origin.ts", "src/app/api/http-errors.ts", "src/lib/util/bounded-text.ts",
  "src/app/api/workspaces/impact/route.ts", "src/app/api/workspaces/impact/detail/route.ts",
];
const fresh = existsSync(entry) && existsSync(stamp) &&
  inputs.every((input) => statSync(join(root, input)).mtimeMs <= statSync(stamp).mtimeMs);

const summary = "/api/workspaces/impact";
const detail = summary + "/detail";
const token = "workspace-impact-standalone-fixture";

// Run against a built artifact. The local distribution check requires it, while source-only
// test runs can omit it and avoid rebuilding or overwriting shared dist files.
describe.skipIf(!fresh && process.env.CODEWIKI_REQUIRE_STANDALONE !== "1")("packaged Workspace impact upload boundaries", () => {
  let server: ChildProcess | undefined;
  let stopped: Promise<unknown> | undefined;
  let home: string;
  let url: string;

  beforeAll(async () => {
    expect(fresh, "Run pnpm build:dist before testing the packaged server").toBe(true);
    home = await scratchDir("impact-standalone-");
    const listener = createServer().listen(0, "127.0.0.1");
    await once(listener, "listening");
    const { port } = listener.address() as AddressInfo;
    await new Promise<void>((done) => listener.close(() => done()));
    url = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, [entry], {
      cwd: dist,
      env: {
        ...process.env, HOME: home, USERPROFILE: home, CODEWIKI_TARGET: home,
        PORT: String(port), HOSTNAME: "127.0.0.1", [LOCAL_TOKEN_ENV]: token,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    stopped = once(server, "exit");
    let logs = "";
    server.stdout?.on("data", (chunk) => { logs += String(chunk); });
    server.stderr?.on("data", (chunk) => { logs += String(chunk); });
    for (let attempt = 0; attempt < 50 && server.exitCode === null; attempt++) {
      const response = await fetch(url + summary, { signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (response?.status === 405) return;
      await delay(100);
    }
    throw new Error("The packaged server did not start. " + logs);
  }, 15000);

  afterAll(async () => {
    if (server) server.kill();
    await stopped;
    if (home) await rm(home, { recursive: true, force: true });
  });

  function upload(path: string, chunk: string, finishAfter: number, headers: OutgoingHttpHeaders = {}) {
    return new Promise<{ status: number; sentFinalChunk: boolean }>((resolve, reject) => {
      let sentFinalChunk = false;
      const req = request(url + path, {
        method: "POST",
        headers: { "content-type": "application/json", "transfer-encoding": "chunked", ...headers },
      }, (response) => {
        const status = response.statusCode!;
        response.resume();
        response.once("end", () => {
          clearTimeout(finish);
          req.destroy();
          resolve({ status, sentFinalChunk });
        });
        response.once("error", reject);
      });
      const finish = setTimeout(() => {
        sentFinalChunk = true;
        req.end("}");
      }, finishAfter);
      req.on("error", (error) => {
        clearTimeout(finish);
        reject(error);
      });
      req.setTimeout(14000, () => req.destroy(new Error("No response from the packaged server")));
      req.write(chunk);
    });
  }

  it("times out a stalled summary before the final upload chunk", async () => {
    const result = await upload(summary, "{", 11250, { [LOCAL_TOKEN_HEADER]: token });
    expect(result).toEqual({ status: 408, sentFinalChunk: false });
  }, 15000);

  it("refuses a detail upload over 16 KiB before the final chunk", async () => {
    const result = await upload(detail, " ".repeat(17 * 1024), 1500, { [LOCAL_TOKEN_HEADER]: token });
    expect(result).toEqual({ status: 413, sentFinalChunk: false });
  });

  it.each([summary, detail])("refuses cross-origin and tokenless uploads before reading the body at %s", async (path) => {
    const [foreign, tokenless] = await Promise.all([
      upload(path, "{", 1500, { origin: "https://example.invalid", [LOCAL_TOKEN_HEADER]: token }),
      upload(path, "{", 1500),
    ]);
    expect(foreign).toEqual({ status: 403, sentFinalChunk: false });
    expect(tokenless).toEqual({ status: 403, sentFinalChunk: false });
  });

  it("keeps Proxy's token guard on neighboring API paths", async () => {
    for (const path of ["/api/workspaces", summary + "/neighbor"]) {
      const response = await fetch(url + path, { method: "POST", body: "{}" });
      expect(response.status).toBe(403);
      await response.body?.cancel();
    }
  });
});
