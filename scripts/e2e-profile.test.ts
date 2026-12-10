import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join, normalize } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { hermeticEnv } from "@/test/hermetic-git";
import { scratchDir } from "@/test/scratch-dir";

const run = promisify(execFile);
const profileModule = new URL("../e2e/profile.mjs", import.meta.url).href;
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
