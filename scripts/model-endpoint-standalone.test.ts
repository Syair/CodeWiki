import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scratchDir } from "@/test/scratch-dir";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const entry = join(dist, "server.js");
const stamp = join(dist, ".codewiki-build.json");
const inputs = [
  "src/lib/agents/test-endpoint.ts", "src/lib/agents/detect-cache.ts", "src/lib/agents/resolve.ts", "src/app/api/agents/route.ts",
];
const fresh = existsSync(entry) && existsSync(stamp) &&
  inputs.every((input) => statSync(join(root, input)).mtimeMs <= statSync(stamp).mtimeMs);

async function* files(dir: string): AsyncGenerator<string> {
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) yield* files(path);
    else if (item.name.endsWith(".js")) yield path;
  }
}

/**
 * The e2e profile points the DeepSeek API Agent at a local stub with a fake
 * key (COD-312). The packaged server must ignore that even when every input
 * the development server honours is present: a test state directory holding
 * the endpoint file, the launcher's `CODEWIKI_E2E=1`, and no real key. Only
 * `next dev` defines `__CODEWIKI_TEST_ENDPOINTS__` true. Run against a built
 * artifact, as `impact-standalone.test.ts` is.
 */
describe.skipIf(!fresh && process.env.CODEWIKI_REQUIRE_STANDALONE !== "1")("the packaged server and the e2e model endpoint", () => {
  let server: ChildProcess | undefined;
  let stopped: Promise<unknown> | undefined;
  let home: string;
  let url: string;

  beforeAll(async () => {
    expect(fresh, "Run pnpm build:dist before testing the packaged server").toBe(true);
    home = await scratchDir("model-endpoint-standalone-");
    const state = join(home, "state");
    await mkdir(state, { recursive: true });
    await writeFile(join(state, "test-model-endpoints.json"), JSON.stringify({
      deepseek: { baseUrl: "http://127.0.0.1:9", apiKey: "codewiki-e2e-standalone" },
    }));
    const listener = createServer().listen(0, "127.0.0.1");
    await once(listener, "listening");
    const { port } = listener.address() as AddressInfo;
    await new Promise<void>((done) => listener.close(() => done()));
    url = `http://127.0.0.1:${port}`;
    const env: NodeJS.ProcessEnv = {
      ...process.env, HOME: home, USERPROFILE: home, CODEWIKI_TARGET: home, CODEWIKI_TEST_STATE_DIR: state, CODEWIKI_E2E: "1",
      PORT: String(port), HOSTNAME: "127.0.0.1",
    };
    delete env.DEEPSEEK_API_KEY;
    server = spawn(process.execPath, [entry], { cwd: dist, env, stdio: ["ignore", "pipe", "pipe"] });
    stopped = once(server, "exit");
    let logs = "";
    server.stdout?.on("data", (chunk) => { logs += String(chunk); });
    server.stderr?.on("data", (chunk) => { logs += String(chunk); });
    for (let attempt = 0; attempt < 50 && server.exitCode === null; attempt++) {
      const response = await fetch(url + "/api/agents", { signal: AbortSignal.timeout(1000) }).catch(() => null);
      await response?.body?.cancel();
      if (response?.ok) return;
      await delay(100);
    }
    throw new Error("The packaged server did not start. " + logs);
  }, 15000);

  afterAll(async () => {
    if (server) server.kill();
    await stopped;
    if (home) await rm(home, { recursive: true, force: true });
  });

  it("reports the API Agent unavailable instead of pointing it at the stub", async () => {
    const response = await fetch(url + "/api/agents?rescan=1");
    const { agents } = (await response.json()) as { agents: { id: string; available: boolean; api?: { credentialSource: string | null } }[] };
    expect(agents.find(({ id }) => id === "deepseek")).toMatchObject({ available: false, api: { credentialSource: null } });
  });

  // Reads every chunk of the packaged server.
  it("ships no server code that names the endpoint file", { timeout: 30_000 }, async () => {
    const naming: string[] = [];
    for await (const file of files(join(dist, ".next", "server"))) {
      if ((await readFile(file, "utf8")).includes("test-model-endpoints.json")) naming.push(file);
    }
    expect(naming).toEqual([]);
  });
});
