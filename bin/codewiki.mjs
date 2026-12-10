#!/usr/bin/env node
/**
 * `npx codewiki [path]` — the distribution shim.
 *
 * Its first argument may instead name a headless command (`codewiki status`,
 * `codewiki index rebuild`, …), which runs the CLI bundle at dist/cli/cli.mjs
 * and exits; see bin/cli-commands.mjs for the reserved names. `codewiki serve
 * [path]` is the explicit spelling of the launcher below.
 *
 * Finds a free port, starts the bundled standalone Next.js server with the
 * target codebase path in env, waits until it answers, then opens the
 * default browser. The server bundle is assembled into dist/ at publish
 * time by scripts/prepare-standalone.mjs.
 *
 * Flags:
 *   [path]      target codebase to document (default: current directory)
 *   --port N    first port to try (default: 3000; falls back to next free)
 *   --no-open   print the URL instead of opening a browser
 *               (also suppressed by CODEWIKI_NO_OPEN=1, or on Linux when
 *                neither DISPLAY nor WAYLAND_DISPLAY is set)
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { userStateDir } from "./user-state.mjs";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { clearOwnedServerInfoFile, writeServerInfoFile } from "./server-info.mjs";
import { collisionMessage, runHeadless } from "./cli-commands.mjs";
import { RESERVED_COMMAND_NAMES } from "./command-names.mjs";
import { nodeFloorFailure } from "./node-floor.mjs";
import { bundleMissingMessage, DIST_DIR, distBundle } from "./dist-layout.mjs";
import { LOCAL_TOKEN_ENV } from "./local-auth.mjs";
import { insideGitWorkTree, shouldOpenBrowser } from "./launch-environment.mjs";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function fail(message) {
  console.error(`codewiki: ${message}`);
  process.exit(1);
}

// ---- node floor ------------------------------------------------------

// Below the floor (bin/node-floor.mjs) dist/server.js crashes on boot, which
// waitForReady() can only report as the useless "server exited before
// becoming ready", so name the real cause here.
const belowFloor = nodeFloorFailure();
if (belowFloor) fail(belowFloor);

let stateDir;
try {
  stateDir = userStateDir();
} catch (error) {
  fail(error.message);
}

// ---- headless commands -----------------------------------------------

// `codewiki <command>` runs the headless CLI (P6); anything
// else, and `codewiki serve …`, is the web launcher below. The reserved
// names are checked before any launcher flag is parsed, so `codewiki status
// --json` never reads as an unknown launcher flag.
let argv = process.argv.slice(2);
if (argv.length > 0 && RESERVED_COMMAND_NAMES.includes(argv[0])) {
  const collision = collisionMessage(argv);
  if (collision) fail(collision);
  if (argv[0] === "serve") {
    argv = argv.slice(1);
  } else {
    const status = await runHeadless(argv, fail);
    // A bounded JSON response can still exceed the pipe buffer on a slow reader.
    await Promise.all([process.stdout, process.stderr].map((stream) => new Promise((done) => stream.write("", done))));
    // The bundle may leave handles open (a git child it timed out, a lock
    // timer); a finished command ends the process rather than waiting on them.
    process.exit(status);
  }
}

// ---- argv ------------------------------------------------------------

let targetArg = null;
let portArg = null;
let noOpenFlag = false;

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--no-open") noOpenFlag = true;
  else if (a === "--port") {
    portArg = Number(argv[++i]);
    if (!Number.isInteger(portArg) || portArg < 1 || portArg > 65535) {
      fail("--port expects an integer between 1 and 65535");
    }
  } else if (a === "--help" || a === "-h") {
    console.log(
      "Usage: codewiki [serve] [path] [--port N] [--no-open]\n" +
        "       codewiki <command> [options]\n\n" +
        `Commands: ${RESERVED_COMMAND_NAMES.filter((name) => name !== "serve").join(", ")}\n` +
        "Run `codewiki help` for what each one does.",
    );
    process.exit(0);
  } else if (a.startsWith("-")) {
    fail(`unknown flag ${a} (try --help)`);
  } else if (targetArg === null) {
    targetArg = a;
  } else {
    fail("only one target path may be given");
  }
}

const explicitTarget = targetArg !== null;
const target = resolve(targetArg ?? process.cwd());

if (!existsSync(target) || !statSync(target).isDirectory()) {
  fail(`target is not a directory: ${target}`);
}
if (!insideGitWorkTree(target)) {
  // Git is a v1 hard requirement — drift detection and
  // generated_at_sha stamps need it. Warn loudly but let the reader run.
  console.warn(
    `codewiki: warning — ${target} is not a git repository; freshness tracking will be degraded.`,
  );
}

const serverJs = distBundle(pkgRoot, "server");
if (!existsSync(serverJs)) fail(bundleMissingMessage("server", serverJs));

// ---- free port -------------------------------------------------------

function probePort(port) {
  return new Promise((resolvePromise) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", () => resolvePromise(false));
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolvePromise(true));
    });
  });
}

async function findFreePort(start) {
  for (let port = start; port < start + 100; port++) {
    if (await probePort(port)) return port;
  }
  fail(`no free port found in ${start}-${start + 99}`);
}

// ---- run -------------------------------------------------------------

const port = await findFreePort(portArg ?? 3000);
const url = `http://localhost:${port}`;
const localToken = randomBytes(32).toString("base64url");
const serverInfoOwner = randomBytes(16).toString("base64url");

const child = spawn(process.execPath, [serverJs], {
  cwd: join(pkgRoot, DIST_DIR),
  env: {
    ...process.env,
    NODE_ENV: "production",
    PORT: String(port),
    HOSTNAME: "127.0.0.1",
    CODEWIKI_TARGET: target,
    [LOCAL_TOKEN_ENV]: localToken,
  },
  stdio: "inherit",
});

child.on("exit", (code, signal) => {
  clearServerInfo();
  process.exit(signal ? 1 : (code ?? 0));
});
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    child.kill(sig);
  });
}

async function waitForReady() {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) fail("server exited before becoming ready");
    try {
      const res = await fetch(url, { redirect: "manual" });
      if (res.status < 500) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  fail("server did not become ready within 30s");
}

/**
 * An explicitly-passed path must win even when the registry already has a
 * current project (the env var only seeds an *empty* registry). Register
 * and select it through the running server so registry logic stays in one
 * place.
 */
async function selectTarget() {
  if (!explicitTarget) return;
  try {
    const { selectExplicitTarget } = await import("./select-target.mjs");
    await selectExplicitTarget({ url, target, localToken });
  } catch (error) {
    child.kill();
    fail(
      `could not select the target project: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function openBrowser() {
  const opts = { stdio: "ignore", detached: true };
  let opener;
  if (process.platform === "win32") {
    opener = spawn("cmd", ["/c", "start", "", url], opts);
  } else if (process.platform === "darwin") {
    opener = spawn("open", [url], opts);
  } else {
    opener = spawn("xdg-open", [url], opts);
  }
  opener.on("error", () => {});
  opener.unref();
}

// Advertise the live server so an Agent skill can find the running instance
// and its local token (README, "~/.codewiki/server.json"). The record was
// added for the expand endpoint, since retired; nothing in this repository
// reads it now, but it is a documented record of the published CLI, so it
// stays until that contract is withdrawn. One global file: the server
// resolves the project per request.
const serverInfoPath = join(stateDir, "server.json");
async function writeServerInfo() {
  try {
    await writeServerInfoFile(
      serverInfoPath,
      {
        url,
        port,
        pid: child.pid,
        target,
        localToken,
        ownerToken: serverInfoOwner,
        startedAt: new Date().toISOString(),
      },
    );
  } catch {
    // best-effort — discovery is a convenience, not load-bearing for the reader
  }
}
function clearServerInfo() {
  clearOwnedServerInfoFile(serverInfoPath, serverInfoOwner);
}
process.on("exit", clearServerInfo);

await waitForReady();
await writeServerInfo();
await selectTarget();
console.log(`\n  CodeWiki reading ${target}`);
console.log(`  ${url}\n`);
if (shouldOpenBrowser({ noOpenFlag, env: process.env, platform: process.platform })) {
  openBrowser();
}
