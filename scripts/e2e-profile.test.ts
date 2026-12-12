import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { join, normalize } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { hermeticEnv } from "@/test/hermetic-git";
import { scratchDir } from "@/test/scratch-dir";

const run = promisify(execFile);
const profileModule = new URL("../e2e/profile.mjs", import.meta.url).href;
const stateModule = new URL("../bin/user-state.mjs", import.meta.url).href;
const setup = `import { isolateE2eState } from ${JSON.stringify(profileModule)}; const profile = isolateE2eState();`;
const nodeArgs = (body: string) => ["--input-type=module", "--eval", `${setup}\n${body}`];

let scratch: string;
let tempEnv: NodeJS.ProcessEnv;

beforeEach(async () => {
  scratch = await scratchDir("cw-profile-test-");
  tempEnv = { ...process.env, TEMP: scratch, TMP: scratch, TMPDIR: scratch };
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

it("preserves absolute and home-relative Git settings in runner subprocesses", async () => {
  const home = join(scratch, "home");
  const checkout = join(home, "checkout");
  await mkdir(checkout, { recursive: true });
  const globalFile = join(home, "global.gitconfig");
  const excludes = join(home, "ignore");
  await writeFile(globalFile, [
    "[include]",
    "  path = ~/.git-settings",
    "[safe]",
    "  directory = ~/checkout",
    "[core]",
    `  excludesFile = ${JSON.stringify(excludes)}`,
  ].join("\n"));
  await writeFile(join(home, ".git-settings"), "[core]\n  autocrlf = false\n");
  const env = { ...hermeticEnv(globalFile), TEMP: scratch, TMP: scratch, TMPDIR: scratch, HOME: home, USERPROFILE: home };
  await run("git", ["init", "--quiet", checkout], { cwd: scratch, env });

  const { stdout } = await run(process.execPath, nodeArgs(`
    import { execFileSync } from "node:child_process";
    const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
    console.log(JSON.stringify({
      excludes: git("config", "--get", "core.excludesFile"),
      autocrlf: git("config", "--get", "core.autocrlf"),
      checkout: git("rev-parse", "--show-toplevel"),
    }));
  `), { cwd: checkout, env });

  const settings = JSON.parse(stdout);
  expect(normalize(settings.excludes)).toBe(normalize(excludes));
  expect(settings.autocrlf).toBe("false");
  expect(normalize(settings.checkout)).toBe(normalize(checkout));
});

it("keeps a live runner's profile and reaps it after a forced stop", async () => {
  const owner = spawn(process.execPath, nodeArgs("console.log(profile); setInterval(() => {}, 60_000);"), {
    env: tempEnv,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(owner, "exit");
  const lines = createInterface({ input: owner.stdout });
  const runAndExit = async () => (await run(process.execPath, nodeArgs("console.log(profile);"), { env: tempEnv })).stdout.trim();

  try {
    const profile = await Promise.race([
      once(lines, "line").then(([line]) => line as string),
      exited.then(() => { throw new Error("The profile owner exited before reporting its directory."); }),
    ]);
    const marker = join(profile, "config.json");
    await writeFile(marker, "{}");
    const normalProfile = await runAndExit();
    await expect(stat(normalProfile)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(marker)).isFile()).toBe(true);

    owner.kill("SIGKILL");
    await exited;
    expect((await stat(marker)).isFile()).toBe(true);

    await runAndExit();
    await expect(stat(profile)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    lines.close();
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    await exited;
  }
});

it("tracks a state reader without installing a preload in unrelated Node children", async () => {
  const { stdout } = await run(process.execPath, nodeArgs(`
    import { execFileSync } from "node:child_process";
    import { readdirSync } from "node:fs";
    import { join } from "node:path";
    const node = (...args) => execFileSync(process.execPath, args, { encoding: "utf8" }).trim();
    const users = join(profile, ".users");
    const options = process.env.NODE_OPTIONS;
    const unrelated = node("--eval", "console.log(process.pid)");
    const beforeStateRead = readdirSync(users);
    const stateReader = node("--input-type=module", "--eval", ${JSON.stringify(
      `import { userStateDir } from ${JSON.stringify(stateModule)}; userStateDir(); userStateDir(); console.log(process.pid);`,
    )});
    console.log(JSON.stringify({ unrelated, beforeStateRead, stateReader, users: readdirSync(users), options }));
  `), { env: tempEnv });
  const result = JSON.parse(stdout);
  expect(result.options).toBe(tempEnv.NODE_OPTIONS);
  expect(result.beforeStateRead).toEqual([]);
  expect(result.users).toEqual([result.stateReader]);
  expect(result.users).not.toContain(result.unrelated);
});

it("keeps state for an HTTP server that survives a runner-only stop", async () => {
  const server = `
    import { createServer } from "node:http";
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    import { userStateDir } from ${JSON.stringify(stateModule)};
    const registry = join(userStateDir(), "config.json");
    const http = createServer((_request, response) => {
      try {
        response.end(readFileSync(registry));
      } catch {
        response.writeHead(500).end("missing registry");
      }
    });
    http.listen(0, "127.0.0.1", () => process.send(http.address().port, () => process.disconnect()));
  `;
  const owner = spawn(process.execPath, nodeArgs(`
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    writeFileSync(join(profile, "config.json"), "{}");
    const server = spawn(process.execPath, ["--input-type=module", "--eval", ${JSON.stringify(server)}], {
      detached: true, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    server.on("message", port => console.log(JSON.stringify({ profile, pid: server.pid, port })));
    server.on("exit", code => process.exit(code ?? 1));
  `), { env: tempEnv, stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(owner, "exit");
  const lines = createInterface({ input: owner.stdout });
  let serverPid: number | undefined;
  try {
    const line = await Promise.race([
      once(lines, "line").then(([value]) => value as string),
      exited.then(() => { throw new Error("The runner exited before the HTTP server was ready."); }),
    ]);
    const { profile, pid, port } = JSON.parse(line) as { profile: string; pid: number; port: number };
    serverPid = pid;
    // The OS can assign a port that Fetch refuses. Each probe should open
    // a fresh HTTP connection to the child, even after its parent exits.
    const readRegistry = () => new Promise<string>((resolve, reject) => {
      get({ host: "127.0.0.1", port, agent: false }, response => {
        text(response).then(resolve, reject);
      }).on("error", reject);
    });
    expect(await readRegistry()).toBe("{}");

    owner.kill("SIGKILL");
    await exited;
    await run(process.execPath, nodeArgs(""), { env: tempEnv });
    expect(await readRegistry()).toBe("{}");
    expect((await stat(profile)).isDirectory()).toBe(true);

    process.kill(pid, "SIGKILL");
    await expect.poll(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
      }
    }).toBe(true);
    serverPid = undefined;
    await run(process.execPath, nodeArgs(""), { env: tempEnv });
    await expect(stat(profile)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    lines.close();
    if (serverPid !== undefined) {
      try {
        process.kill(serverPid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    await exited;
  }
});
