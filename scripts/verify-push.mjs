// Run against the commit being sent. A developer may have other edits, a
// running dev server and a dist/ that their CLI is currently using.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const pnpm = process.env.npm_execpath;
if (!pnpm) throw new Error("Run pnpm verify:push from the repository root.");
const shards = Number(git("config", "--get", "--default", "1", "codewiki.e2eShards"));
if (!Number.isInteger(shards) || shards < 1 || shards > 4) throw new Error("Set codewiki.e2eShards to 1–4.");
const port = Number(process.env.CODEWIKI_E2E_PORT ?? 3210);
const tempRoot = resolve(git("config", "--get", "--default", tmpdir(), "codewiki.checkTemp"));
const packagedNode = process.env.CODEWIKI_PACKAGED_NODE ||
  git("config", "--get", "--default", "", "codewiki.packagedNode") || process.execPath;

async function inSnapshot(root, commit, check) {
  // A test's scratch files must live outside the checkout being tested.
  const temp = await mkdtemp(join(root, "job-"));
  const cwd = join(temp, "repo");
  git("clone", "--quiet", "--no-hardlinks", "--no-checkout", ".", cwd);
  // A local clone copies the objects but only advertises local branches.
  // A checkout made directly on a topic may only have origin/main.
  if (!git("-C", cwd, "branch", "--remotes", "--list", "origin/main")) {
    git("-C", cwd, "update-ref", "refs/remotes/origin/main", git("rev-parse", "--verify", "refs/remotes/origin/main"));
  }
  git("-C", cwd, "checkout", "--quiet", "--detach", commit);
  const run = async (args, env = {}) => {
    const child = spawn(process.execPath, [pnpm, ...args], {
      cwd, stdio: ["ignore", "inherit", "inherit"],
      env: { ...process.env, CI: "true", TMPDIR: temp, TEMP: temp, TMP: temp, ...env },
    });
    const [status, signal] = await once(child, "close");
    if (status !== 0) throw new Error(`pnpm ${args.join(" ")} failed (${signal ?? status})`);
  };
  await run(["install", "--frozen-lockfile", "--prefer-offline"]);
  await check(run);
}

async function checkSource(run) {
  await run(["check:bin-eol"]);
  await run(["typecheck:compat"]);
  // Unit tests rebuild the MCP bundle. Finish them before packing dist/.
  await run(["verify"]);
  await run(["build:dist"]);
  await run([
    "test", "scripts/discovery-standalone.test.ts", "scripts/impact-standalone.test.ts",
    "scripts/model-endpoint-standalone.test.ts", "scripts/packaging.test.ts",
  ], { CODEWIKI_REQUIRE_STANDALONE: "1", CODEWIKI_PACKAGED_NODE: packagedNode });
}

function checkBrowser(index) {
  const output = join(process.cwd(), "test-results", `push-${index + 1}`);
  return run => run(["test:e2e", `--shard=${index + 1}/${shards}`, `--output=${output}`], {
    CODEWIKI_E2E_PORT: String(port + index),
  });
}

async function verify(commit) {
  if (git("rev-parse", "--is-shallow-repository") === "true") {
    throw new Error("The wiki checks need full history. Run git fetch --unshallow first.");
  }
  const runtime = execFileSync(packagedNode, ["--version"], { encoding: "utf8" }).trim();
  console.log(`Checking ${commit} locally (Node ${process.version}, packaged Node ${runtime}, ${shards} browser shards)`);
  const checks = [checkSource, ...Array.from({ length: shards }, (_, i) => checkBrowser(i))];
  const root = await mkdtemp(join(tempRoot, "cw-check-"));
  try {
    const results = await Promise.allSettled(checks.map(check => inSnapshot(root, commit, check)));
    const failures = results.filter(result => result.status === "rejected");
    if (failures.length) throw new AggregateError(failures.map(failure => failure.reason), "Local checks failed");
  } finally {
    // Deleting a whole dependency tree competes with Git and file-lock tests
    // on Windows. Wait until every process is done, including on failure.
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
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
