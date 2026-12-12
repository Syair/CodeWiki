/**
 * The published web app, started the way `bin/codewiki.mjs` starts it: the
 * installed package's dist/server.js, with cwd at dist/ and the target and
 * local token in its environment.
 *
 * Module-level tests import route handlers from src/, so they never see what
 * the standalone trace left out of the tarball. Every /api route once failed
 * on a clean install because Next's route runtime was missing (COD-328), and
 * only a request to the installed server can notice that.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import { DIST_DIR, distBundle } from "../../bin/dist-layout.mjs";
import { LOCAL_TOKEN_ENV, LOCAL_TOKEN_HEADER } from "../../bin/local-auth.mjs";
import { TEST_STATE_DIR_ENV } from "../../bin/user-state.mjs";

export type PackagedServer = {
  /** GET a path; a non-2xx status resolves, it does not throw. */
  get(path: string): Promise<Response>;
  /** POST JSON with the local token, as a non-browser caller must. */
  post(path: string, body: unknown, headers?: Record<string, string>): Promise<Response>;
  /** Everything the server printed, for a failure message. */
  log(): string;
  stop(): Promise<void>;
};

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => {
        if (address && typeof address === "object") resolvePort(address.port);
        else reject(new Error("no port assigned"));
      });
    });
  });
}

function exited(child: ChildProcess): Promise<void> {
  return child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((done) => child.once("exit", () => done()));
}

export async function startPackagedServer(
  installed: string,
  target: string,
  stateDir: string,
  node = process.execPath,
): Promise<PackagedServer> {
  const port = await freePort();
  const token = randomBytes(16).toString("base64url");
  const child = spawn(node, [distBundle(installed, "server")], {
    cwd: join(installed, DIST_DIR),
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      CODEWIKI_TARGET: target,
      [LOCAL_TOKEN_ENV]: token,
      [TEST_STATE_DIR_ENV]: stateDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += chunk));
  child.stderr?.on("data", (chunk) => (output += chunk));

  const base = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited(child);
  };
  // The launcher's own readiness rule: the first answer below 500.
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`packaged server exited before answering:\n${output}`);
    }
    try {
      if ((await fetch(base, { redirect: "manual" })).status < 500) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      await stop();
      throw new Error(`packaged server did not answer within 60s:\n${output}`);
    }
    await new Promise((wait) => setTimeout(wait, 250));
  }

  return {
    get: (path) => fetch(`${base}${path}`),
    post: (path, body, headers) => fetch(`${base}${path}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", [LOCAL_TOKEN_HEADER]: token },
      body: JSON.stringify(body),
    }),
    log: () => output,
    stop,
  };
}
