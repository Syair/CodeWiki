import { spawnSync } from "node:child_process";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { createHermeticGit, hermeticEnv } from "@/test/hermetic-git";
import { scratchDir } from "@/test/scratch-dir";

it("blocks a real branch push when its local checks fail, but never tests branch deletion", async () => {
  const root = await scratchDir("cw-push-");
  const { git, gitOk, dispose } = await createHermeticGit();
  const repo = join(root, "source");
  const remote = join(root, "remote.git");
  try {
    await gitOk(root, "init", "-q", "-b", "main", repo);
    await gitOk(root, "init", "-q", "--bare", remote);
    await gitOk(repo, "commit", "--allow-empty", "-m", "base");
    await gitOk(repo, "push", remote, "HEAD:refs/heads/topic");
    const base = (await gitOk(repo, "rev-parse", "HEAD")).trim();
    await gitOk(repo, "commit", "--allow-empty", "-m", "next");
    const tip = (await gitOk(repo, "rev-parse", "HEAD")).trim();
    await gitOk(repo, "config", "core.hooksPath", resolve(".githooks"));
    await writeFile(join(repo, "package.json"), JSON.stringify({
      private: true,
      scripts: { "verify:push": "node reject.cjs" },
    }));
    await writeFile(join(repo, "reject.cjs"), `
      require("node:fs").writeFileSync("checked", JSON.stringify(process.argv.slice(2)));
      process.exitCode = 1;
    `);

    const push = await git(repo, "push", remote, "HEAD:refs/heads/topic");
    expect(push.code).not.toBe(0);
    expect(JSON.parse(await readFile(join(repo, "checked"), "utf8"))).toEqual(["--hook", tip]);
    expect((await gitOk(remote, "rev-parse", "refs/heads/topic")).trim()).toBe(base);
    await gitOk(repo, "push", remote, ":refs/heads/topic");
  } finally {
    await dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30_000);

it("checks the committed tree with full history and requires the browser and packaged tests", async () => {
  const root = await scratchDir("cw-verify-");
  const { gitOk, dispose } = await createHermeticGit();
  const repo = join(root, "source");
  const log = join(root, "checks.jsonl");
  try {
    await gitOk(root, "init", "-q", "-b", "main", repo);
    await gitOk(repo, "commit", "--allow-empty", "-m", "base");
    const main = (await gitOk(repo, "rev-parse", "HEAD")).trim();
    await gitOk(repo, "update-ref", "refs/remotes/origin/main", main);
    await gitOk(repo, "branch", "-m", "topic");
    await writeFile(join(repo, "file"), "committed");
    await gitOk(repo, "add", "file");
    await gitOk(repo, "commit", "-m", "next");
    const tip = (await gitOk(repo, "rev-parse", "HEAD")).trim();
    await writeFile(join(repo, "file"), "editing");
    await gitOk(repo, "config", "codewiki.e2eShards", "2");
    await gitOk(repo, "config", "codewiki.packagedNode", process.execPath);
    await gitOk(repo, "config", "codewiki.checkTemp", root);

    // Substitute only the package manager. Git still creates and checks out
    // the snapshot and the runner has to deal with the real child exit codes.
    const pnpm = join(root, "pnpm.cjs");
    await writeFile(pnpm, `
      const fs = require("node:fs");
      const git = (...args) => require("node:child_process").execFileSync("git", args, { encoding: "utf8" }).trim();
      fs.appendFileSync(process.env.CHECK_LOG, JSON.stringify({
        command: process.argv.slice(2).join(" "), cwd: process.cwd(), ci: process.env.CI,
        history: process.argv[2] === "install" ? git("rev-list", "HEAD") : undefined,
        main: process.argv[2] === "install" ? git("rev-parse", "--verify", "origin/main") : undefined,
        content: fs.readFileSync("file", "utf8"), standalone: process.env.CODEWIKI_REQUIRE_STANDALONE,
        port: process.env.CODEWIKI_E2E_PORT,
        node: process.env.CODEWIKI_PACKAGED_NODE,
        temp: require("node:os").tmpdir(),
      }) + "\\n");
      if (process.argv[2] === process.env.FAIL_STEP) process.exitCode = 1;
    `);
    const env = hermeticEnv(join(root, "empty.gitconfig"));
    for (const key of Object.keys(env)) {
      if (["npm_execpath", "codewiki_packaged_node"].includes(key.toLowerCase())) delete env[key];
    }
    const run = (args: string[], fail = "") => spawnSync(process.execPath, [resolve("scripts/verify-push.mjs"), ...args], {
      cwd: repo, encoding: "utf8",
      env: { ...env, npm_execpath: pnpm, CHECK_LOG: log, FAIL_STEP: fail },
    });
    const result = run([]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const checks = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    for (const check of checks) {
      expect(check).toMatchObject({ content: "committed", ci: "true" });
      if (check.command.startsWith("install ")) {
        expect(check.history.split(/\r?\n/)).toEqual([tip, main]);
        expect(check.main).toBe(main);
      }
      expect(check.temp.startsWith(join(root, "cw-check-"))).toBe(true);
      expect(existsSync(check.temp)).toBe(false);
      expect(existsSync(check.cwd)).toBe(false);
    }
    expect(checks.map(check => check.command)).toEqual(expect.arrayContaining([
      expect.stringContaining("install --frozen-lockfile"), "check:bin-eol", "typecheck:compat", "verify",
      "build:dist", expect.stringMatching(/^test:e2e\b/),
    ]));
    const browsers = checks.filter(check => check.command.startsWith("test:e2e "));
    expect(browsers.map(check => check.command.match(/--shard=(\d+\/\d+)/)?.[1]).sort()).toEqual(["1/2", "2/2"]);
    expect(new Set(browsers.map(check => check.port)).size).toBe(2);
    expect(new Set(browsers.map(check => check.cwd)).size).toBe(2);
    expect(new Set(browsers.map(check => check.command.split("--output=")[1])).size).toBe(2);
    const packaged = checks.find(check => check.command.startsWith("test "));
    expect(packaged.standalone).toBe("1");
    expect(packaged.node).toBe(process.execPath);
    expect(checks.indexOf(packaged)).toBeGreaterThan(checks.findIndex(check => check.command === "build:dist"));
    for (const name of ["discovery-standalone", "impact-standalone", "model-endpoint-standalone", "packaging"]) {
      expect(packaged.command).toContain(`scripts/${name}.test.ts`);
    }
    expect(await readFile(join(repo, "file"), "utf8")).toBe("editing");

    // Preparing a push should pay for it once. Even a second push of the
    // same commit must run the checks again and surface a failing browser.
    await writeFile(log, "");
    const prepared = run(["--hook", tip], "test:e2e");
    expect(prepared.status, prepared.stdout + prepared.stderr).toBe(0);
    expect(await readFile(log, "utf8")).toBe("");
    const retry = run(["--hook", tip], "test:e2e");
    expect(retry.status).not.toBe(0);
    expect(retry.stderr).toContain("test:e2e");
    expect((await readdir(root)).filter(name => name.startsWith("cw-check-"))).toEqual([]);
  } finally {
    await dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30_000);
