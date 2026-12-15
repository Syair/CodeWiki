/**
 * Compare public V1 JSON on the *same* physical checkouts. Independent replays
 * salt identities differently, which can change ties at the one-item budget.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { TEST_STATE_DIR_ENV } from "../../bin/user-state.mjs";
import { bundleForNode, root, vendorRuntime } from "../../scripts/node-bundle.mjs";

const baseline = "d64c61e0c97185a8d4ffc995ad91c17ab07c56b1";
const output = join(root, "bench", "local", "workspace-impact-progressive");
const digest = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const load = path => import(pathToFileURL(path).href);
await mkdir(output, { recursive: true });
const dir = await mkdtemp(join(output, "compare-"));
const prior = process.env[TEST_STATE_DIR_ENV];
const rows = [];

async function bundle(build, name, source) {
  const entry = join(dir, name + ".ts");
  const outfile = join(dir, "cli", name + ".mjs");
  await writeFile(entry, source);
  await build({ entry, outfile });
  return load(outfile);
}

try {
  // The archive has no Git metadata and never becomes a checkout.
  const original = join(dir, "original");
  const archive = join(dir, "baseline.tar");
  await mkdir(original);
  execFileSync("git", ["archive", "--output", archive, baseline, "src", "scripts", "bin", "package.json", "tsconfig.json"],
    { cwd: root, windowsHide: true });
  execFileSync("tar", ["-xf", archive, "-C", original], { windowsHide: true });
  const oldBuild = await load(join(original, "scripts", "node-bundle.mjs"));
  await vendorRuntime(join(dir, "node_modules"), "compare-v1");
  const api = 'export { summarizeWorkspaceImpactAt, explainWorkspaceImpact } from "@/lib/wiki/workspace-impact";';
  const before = await bundle(oldBuild.bundleForNode, "before", api);
  const after = await bundle(bundleForNode, "after", api);
  const { cases, materialize, studyInput, budgets } = await bundle(bundleForNode, "fixtures", [
    'export { cases, materialize } from "../../../../scripts/impact-study/fixtures";',
    'export { studyInput } from "../../../../scripts/impact-study/experiment-fixture";',
    'export { budgets } from "../../../../scripts/impact-study/impact";',
  ].join("\n"));
  for (const spec of cases) {
    const f = await materialize(spec);
    process.env[TEST_STATE_DIR_ENV] = f.state;
    try {
      for (const [budget, limits] of Object.entries(budgets)) for (const tokens of [false, true]) {
        const request = {
          version: 1, member: f.member, input: studyInput(f, spec), limits,
          ...(tokens && { include: ["checkoutTokens"] }),
        };
        const read = async (writer, reader) => {
          const summary = await writer.summarizeWorkspaceImpactAt(f.workspace, request);
          assert.ok(summary.context && summary.items.length);
          assert.equal(summary.members.every(m => !!m.checkoutToken), tokens);
          const ids = summary.items.slice(0, limits.detailItems).map(item => item.id);
          const detail = await reader.explainWorkspaceImpact({ version: 1, context: summary.context, ids },
            { workspaceLocation: f.workspace });
          return { summary: digest(summary), detail: digest(detail) };
        };
        // Each engine must be able to replay the artifact written by its peer.
        const forward = await read(before, after);
        const reverse = await read(after, before);
        assert.deepEqual(reverse, forward);
        rows.push({ case: spec.id, budget, tokens, ...forward });
      }
    } finally {
      if (prior === undefined) delete process.env[TEST_STATE_DIR_ENV];
      else process.env[TEST_STATE_DIR_ENV] = prior;
      await f.dispose();
    }
  }
  assert.equal(rows.length, 18);
  await writeFile(join(output, "v1-comparison.json"), JSON.stringify({ baseline, rows }, null, 2) + "\n");
  console.log(rows.length, "identical V1 summary/detail pairs with bidirectional replay");
} finally {
  assert.equal(dirname(await realpath(dir)), await realpath(resolve(output)));
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
