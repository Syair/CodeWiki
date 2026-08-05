/**
 * COD-41 — live, non-destructive validation of the ADR-0022 code-graph
 * bootstrap. Snapshots the repo into a temp git dir (so nothing touches the
 * real .codewiki), then drives a REAL agent through the authoritative fresh-wiki
 * bootstrap (code-graph partition → naming → overview roots), asserting the
 * acceptance criteria: areas in band, topic-noun titles, and overview roots.
 *
 * The only part not exercised here is generatePage's MDX compile (the existing,
 * separately-tested Next RSC path). Run with:
 *
 *   npx tsx scripts/validate-area-bootstrap.ts [sourceRepo]
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createCliAgent, detectAgents } from "@/lib/agents";
import { bootstrapCodeGraph } from "@/lib/wiki/code-graph/area-outline";
import { flagRunbookTitle } from "@/lib/wiki/title-rule";

const run = promisify(execFile);

async function snapshot(source: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cod41-"));
  // Tracked files at HEAD → temp dir, then a fresh git repo with no wiki.
  await run("bash", [
    "-c",
    `git -C "${source}" archive HEAD | tar -x -C "${dir}" && cd "${dir}" && rm -rf .codewiki && git init -q && git add -A && git -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q -m snap`,
  ]);
  return dir;
}

(async () => {
  const source = process.argv[2] ?? process.cwd();
  const target = await snapshot(source);
  console.log(`snapshot of ${source} → ${target}`);

  const detected = await detectAgents();
  const agent =
    detected.find((a) => a.id === "claude" && a.available) ??
    detected.find((a) => a.available);
  if (!agent) throw new Error("No agent available on PATH");
  console.log(`agent: ${agent.id}`);

  const cliAgent = createCliAgent(agent);

  const survey =
    "# Survey: CodeWiki\nA Notion-style wiki generator for codebases — subsystems span wiki generation, drift detection, the reader UI, local CLI agents, the project registry, catch-up, and the code-graph bootstrap.";

  let ok = true;
  const checkTitle = (t: string) => {
    const bad = flagRunbookTitle(t);
    if (bad) ok = false;
    return bad ? "<< RUNBOOK" : "ok";
  };

  console.log("\n=== Round 1: partition + naming ===");
  const r1 = await bootstrapCodeGraph({ cwd: target, wikiDir: join(target, ".codewiki"), survey, agent: cliAgent, partition: { minClusterSize: 3, maxAreas: 12 } });
  if (!r1.ok) throw new Error(`Round 1 failed: ${r1.error}`);
  console.log(`areas=${r1.areas.length} files=${r1.fileCount}`);
  for (const p of r1.pages) console.log(`  [${p.type}] "${p.title}" (${p.candidate_references.length} files) ${checkTitle(p.title)}`);
  if (!(r1.areas.length >= 3 && r1.areas.length <= 12)) ok = false;
  if (!r1.pages.every((p) => p.type === "overview")) ok = false;

  await rm(target, { recursive: true, force: true });
  console.log(`\nCOD-41 ${ok ? "PASS" : "FAIL"}`);
  process.exit(ok ? 0 : 2);
})();
