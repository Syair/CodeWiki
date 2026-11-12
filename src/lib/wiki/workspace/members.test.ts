import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Project } from "@/lib/projects/registry";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { commit, hermeticScratch, scratchGit, type HermeticScratch } from "@/test/scratch-clones";
import { readMemberStatus, readMemberStatuses } from "./members";

/**
 * Real repositories, because the subject is what git says about each
 * member's checkout: its Trunk basis and whether HEAD is on the trunk.
 */
let scratch: HermeticScratch;

const PAGE = [
  "---",
  "id: SAMPLE",
  "title: Sample",
  "type: module",
  "generated_at_sha: abc1234",
  "references: []",
  "---",
  "",
  "# Sample",
  "",
].join("\n");

function memberAt(path: string, name: string): ResolvedMember {
  const project: Project = { path, canonicalPath: path, name, addedAt: "2026-11-10T00:00:00.000Z" };
  return { identity: path, project };
}

/** A repository on `main` with one commit; `wiki` commits one Page into `.codewiki/`. */
async function repository(name: string, opts: { wiki: boolean }): Promise<{ path: string; sha: string }> {
  const path = join(scratch.dir, name);
  await mkdir(path, { recursive: true });
  await scratchGit(path, "init", "--quiet");
  const sha = await commit(
    path,
    { "src/index.ts": "export const one = 1;\n", ...(opts.wiki ? { ".codewiki/sample.mdx": PAGE } : {}) },
    "first",
    1_700_000_000,
  );
  return { path, sha };
}

beforeAll(async () => {
  scratch = await hermeticScratch();
});

afterAll(async () => {
  await scratch.cleanup();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("readMemberStatus", () => {
  it("names the member's own Trunk basis and reads a trunk checkout as on the trunk", async () => {
    scratch.stubForCodeUnderTest();
    const { path, sha } = await repository("frontend", { wiki: true });

    const status = await readMemberStatus(memberAt(path, "frontend"));

    expect(status).toEqual({
      identity: path,
      name: "frontend",
      path,
      gap: null,
      pages: 1,
      trunkBasis: `main@${sha.slice(0, 12)}`,
      basisFailure: null,
      head: sha.slice(0, 12),
      offTrunk: false,
    });
  });

  it("marks a checkout whose HEAD is on a branch commit as off the trunk", async () => {
    scratch.stubForCodeUnderTest();
    const { path, sha } = await repository("backend", { wiki: true });
    await scratchGit(path, "checkout", "--quiet", "-b", "feature");
    const branchSha = await commit(path, { "src/extra.ts": "export const two = 2;\n" }, "branch work", 1_700_000_100);

    const status = await readMemberStatus(memberAt(path, "backend"));

    // The basis is still the trunk's tip; only HEAD moved off it.
    expect(status.trunkBasis).toBe(`main@${sha.slice(0, 12)}`);
    expect(status.head).toBe(branchSha.slice(0, 12));
    expect(status.offTrunk).toBe(true);
    expect(status.gap).toBeNull();
  });

  it("shows the checkout of a member that has no wiki yet, beside the gap", async () => {
    scratch.stubForCodeUnderTest();
    const { path, sha } = await repository("worker", { wiki: false });

    const status = await readMemberStatus(memberAt(path, "worker"));

    expect(status.gap).toEqual({
      kind: "wiki-missing",
      message: `No wiki generated yet at ${join(path, ".codewiki")}`,
    });
    expect(status.pages).toBeNull();
    expect(status.trunkBasis).toBe(`main@${sha.slice(0, 12)}`);
  });

  it("reads no git for a member whose source root is gone or whose project is unregistered", async () => {
    scratch.stubForCodeUnderTest();
    const { path } = await repository("moved", { wiki: true });
    await rm(path, { recursive: true, force: true });
    const unregistered: ResolvedMember = { identity: join(scratch.dir, "old-repo"), project: null };

    const [gone, removed] = await readMemberStatuses([memberAt(path, "moved"), unregistered]);

    expect(gone).toMatchObject({
      gap: { kind: "source-missing", message: `Source root not found: ${path}` },
      trunkBasis: null,
      basisFailure: null,
      head: null,
      offTrunk: null,
      pages: null,
    });
    expect(removed).toMatchObject({
      name: "old-repo",
      path: join(scratch.dir, "old-repo"),
      gap: { kind: "not-registered" },
      trunkBasis: null,
    });
  });

  it("says why a member outside any repository has no Trunk basis", async () => {
    scratch.stubForCodeUnderTest();
    const path = join(scratch.dir, "plain");
    await mkdir(join(path, ".codewiki"), { recursive: true });

    const status = await readMemberStatus(memberAt(path, "plain"));

    expect(status.gap).toBeNull();
    expect(status.trunkBasis).toBeNull();
    expect(status.basisFailure).toMatch(/Not a git repository|No trunk found/);
    expect(status.offTrunk).toBeNull();
  });
});
