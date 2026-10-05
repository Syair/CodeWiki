import { exec as execCb } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeAgent } from "@/lib/agents";
import { bootstrapCodeGraph } from "./area-outline";
import { WIKI_DIR } from "../read";

const exec = promisify(execCb);

/**
 * End-to-end Round-1 integration (ADR-0022): a real on-disk git repo →
 * listTrackedFiles → import extraction → Louvain partition → naming → overview
 * ProposedPages + persisted artifact. The only stand-in is the LLM (a fake
 * invoke that names whatever Areas the partition produced) — exactly the seam
 * COD-41 exercises live. Non-destructive: operates entirely in a temp dir.
 */

async function git(cwd: string, args: string): Promise<void> {
  await exec(
    `git -c user.email=t@t -c user.name=t -c commit.gpgsign=false ${args}`,
    { cwd },
  );
}

/** Two clusters: a/* import each other, b/* import each other; one weak bridge. */
async function makeRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cw-area-e2e-"));
  await mkdir(join(dir, "src/a"), { recursive: true });
  await mkdir(join(dir, "src/b"), { recursive: true });
  const files: Record<string, string> = {
    "src/a/one.ts": `import { two } from "./two";\nimport { three } from "./three";\nexport const one = two + three;`,
    "src/a/two.ts": `import { three } from "./three";\nexport const two = three;`,
    "src/a/three.ts": `export const three = 3;`,
    "src/b/p.ts": `import { q } from "./q";\nimport { r } from "./r";\nexport const p = q + r;`,
    "src/b/q.ts": `import { r } from "./r";\nexport const q = r;`,
    "src/b/r.ts": `export const r = 3;`,
  };
  for (const [rel, src] of Object.entries(files)) {
    await writeFile(join(dir, rel), src, "utf8");
  }
  await git(dir, "init -q");
  await git(dir, "add -A");
  await git(dir, 'commit -q -m "init"');
  return dir;
}

/** Names every Area the prompt lists (parses the "### Area N" headers). */
const fakeNamer = createFakeAgent({
  respond: (prompt) => {
    const ids = [...prompt.matchAll(/### Area (\d+)/g)].map((m) => Number(m[1]));
    const areas = ids.map((id) => ({
      id,
      title: `Subsystem ${id}`,
      purpose: `Files of subsystem ${id}.`,
    }));
    return "```json\n" + JSON.stringify({ areas }) + "\n```";
  },
});

// A real repository per case, whose init and commit and whose tracked-file
// walk a loaded Windows runner can stretch past vitest's default 5s test and
// 10s hook timeouts (1-4s here under a full suite).
describe("bootstrapCodeGraph (end-to-end, fake LLM)", { timeout: 20_000 }, () => {
  let dir: string;
  beforeEach(async () => {
    dir = await makeRepo();
  }, 20_000);
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("partitions a real repo, names Areas, and emits overview roots", async () => {
    const result = await bootstrapCodeGraph({
      cwd: dir,
      wikiDir: join(dir, WIKI_DIR),
      survey: "# Survey\nA tiny two-subsystem repo.",
      agent: fakeNamer,
      partition: { minClusterSize: 2, maxAreas: 12 },
      now: new Date("2026-06-23T00:00:00.000Z"),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Two clusters → two Areas → two overview ProposedPages.
    expect(result.areas.length).toBe(2);
    expect(result.pages.length).toBe(2);
    expect(result.pages.every((p) => p.type === "overview")).toBe(true);
    // Each overview cites real files from its cluster.
    for (const p of result.pages) {
      expect(p.candidate_references.length).toBeGreaterThan(0);
      expect(p.candidate_references.every((r) => r.path.startsWith("src/"))).toBe(true);
    }

    // The authoritative artifact was persisted.
    const artifact = JSON.parse(
      await readFile(join(dir, ".codewiki", ".clusters.json"), "utf8"),
    );
    expect(artifact.version).toBe(1);
    expect(artifact.fileCount).toBe(6);
    expect(artifact.areas).toHaveLength(2);

    // The cross-cutting signals (COD-54) reached the naming prompt: three.ts and
    // r.ts are each imported by their two siblings, so they rank as load-bearing.
    const namingPrompt = fakeNamer.calls.at(-1)?.prompt ?? "";
    expect(namingPrompt).toContain("Load-bearing files");
    expect(namingPrompt).toMatch(/src\/[ab]\/(three|r)\.ts \(imported by 2\)/);
  });

  it("fails explicitly when Go/Rust files produce no resolvable imports", async () => {
    const nativeDir = await mkdtemp(join(tmpdir(), "cw-area-native-"));
    try {
      await writeFile(join(nativeDir, "main.go"), "package main\n", "utf8");
      await writeFile(join(nativeDir, "lib.rs"), "pub fn run() {}\n", "utf8");
      await git(nativeDir, "init -q");
      await git(nativeDir, "add -A");
      await git(nativeDir, 'commit -q -m "init"');

      const result = await bootstrapCodeGraph({
        cwd: nativeDir,
        wikiDir: join(nativeDir, WIKI_DIR),
        survey: "# Survey\nA native repo with no supported import edges.",
        agent: fakeNamer,
        now: new Date("2026-06-23T00:00:00.000Z"),
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toContain("no-resolvable-imports");
    } finally {
      await rm(nativeDir, { recursive: true, force: true });
    }
  });

  it("accepts a connected graph even when partitioning leaves one Area", async () => {
    const result = await bootstrapCodeGraph({
      cwd: dir,
      wikiDir: join(dir, WIKI_DIR),
      survey: "# Survey\nA connected repository.",
      agent: fakeNamer,
      partition: { minClusterSize: 3, maxAreas: 1 },
      now: new Date("2026-06-23T00:00:00.000Z"),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.areas).toHaveLength(1);
    expect(result.pages).toHaveLength(1);
  });
});
