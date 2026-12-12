// Run against the commit being sent. A developer may have other edits, a
// running dev server and a dist/ that their CLI is currently using.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const pnpm = process.env.npm_execpath;
if (!pnpm) throw new Error("Run pnpm verify:push from the repository root.");
const shards = Number(git("config", "--get", "--default", "1", "codewiki.e2eShards"));
if (!Number.isInteger(shards) || shards < 1 || shards > 4) throw new Error("Set codewiki.e2eShards to 1–4.");
const port = Number(process.env.CODEWIKI_E2E_PORT ?? 3210);
const packagedNode = process.env.CODEWIKI_PACKAGED_NODE ||
  git("config", "--get", "--default", "", "codewiki.packagedNode") || process.execPath;

async function inSnapshot(commit, check) {
  const cwd = await mkdtemp(join(tmpdir(), "cw-check-"));
  try {
    git("clone", "--quiet", "--no-hardlinks", "--no-checkout", ".", cwd);
    git("-C", cwd, "checkout", "--quiet", "--detach", commit);
    const run = async (args, env = {}) => {
      const child = spawn(process.execPath, [pnpm, ...args], {
        cwd, stdio: ["ignore", "inherit", "inherit"],
        env: { ...process.env, CI: "true", ...env },
      });
      const [status, signal] = await once(child, "close");
      if (status !== 0) throw new Error(`pnpm ${args.join(" ")} failed (${signal ?? status})`);
    };
    await run(["install", "--frozen-lockfile", "--prefer-offline"]);
    await check(run);
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function verify(commit) {
  const runtime = execFileSync(packagedNode, ["--version"], { encoding: "utf8" }).trim();
  console.log(`Checking ${commit} locally (Node ${process.version}, packaged Node ${runtime}, ${shards} browser shards)`);
  // The unit tests rebuild the MCP bundle, so finish them before packing
  // dist/. The browser gets an independent checkout and Next server.
  const checks = await Promise.allSettled([
    inSnapshot(commit, async run => {
      await run(["check:bin-eol"]);
      await run(["typecheck:compat"]);
      await run(["verify"]);
      await run(["build:dist"]);
      await run([
        "test", "scripts/discovery-standalone.test.ts", "scripts/impact-standalone.test.ts",
        "scripts/model-endpoint-standalone.test.ts", "scripts/packaging.test.ts",
      ], { CODEWIKI_REQUIRE_STANDALONE: "1", CODEWIKI_PACKAGED_NODE: packagedNode });
    }),
    ...Array.from({ length: shards }, (_, i) => inSnapshot(commit, run => run([
      "test:e2e", `--shard=${i + 1}/${shards}`, "--reporter=list",
      `--output=${join(process.cwd(), "test-results", `push-${i + 1}`)}`,
    ], { CODEWIKI_E2E_PORT: String(port + i) }))),
  ]);
  for (const check of checks) if (check.status === "rejected") throw check.reason;
}

// A long pre-push hook can outlive the connection to the remote. Allow
// verification before connecting, once per push, scoped to this worktree.
const receipt = git("rev-parse", "--git-path", "codewiki-verified-push");
let prepared;
try {
  const tip = await readFile(receipt, "utf8");
  await unlink(receipt);
  prepared = tip;
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
if (process.argv[2] === "--hook") {
  for (const commit of new Set(process.argv.slice(3))) {
    if (commit === prepared) console.log(`Local checks already passed for ${commit}`);
    else await verify(commit);
  }
} else {
  const commit = git("rev-parse", "HEAD");
  await verify(commit);
  await writeFile(receipt, commit, { flag: "wx" });
  console.log(`Local checks passed for ${commit}. Ready to push.`);
}
