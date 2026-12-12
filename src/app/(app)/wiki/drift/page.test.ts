/**
 * The drift dashboard route reads HEAD, Lag and the basis label from the one
 * Evidence placement its sweep opened, so the rows, the cache key
 * they were served under, the Lag figures and the header name one set of
 * refs. A second read of HEAD, or a Lag pass that resolved its own trunk, could
 * each land on a commit the others never saw.
 *
 * The route runs whole over a real temp wiki. Two seams are stubbed: the app's
 * WikiTarget (it reads the machine-local project registry) and git, through
 * the fake GitPort, so a clone's history is declared rather than built.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GitPort } from "@/lib/git";
import { answered } from "@/lib/git-internal";
import { createFakeGit, type FakeCommitGraph } from "@/test/fake-git";
import { scratchDir } from "@/test/scratch-dir";
import { writePage } from "@/test/page-file";

const state = vi.hoisted(() => ({
  target: { cwd: "", wikiDir: "" },
  git: null as unknown as GitPort,
}));

vi.mock("@/lib/wiki/store/target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/store/target")>()),
  resolveAppWikiTarget: async () => state.target,
}));
vi.mock("@/lib/git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/git")>();
  // Every method reads the case's fake at call time.
  const systemGit = new Proxy({} as GitPort, {
    get: (_, method: keyof GitPort) => state.git[method],
  });
  return { ...actual, systemGit };
});

const { default: Route } = await import("./page");
const DriftPage = async (props: Parameters<typeof Route>[0]) => (await Route(props))?.props.children;
const { _resetPlacementMemoForTests } = await import("@/lib/wiki/placement/evidence-placement");
const { _resetTrunkOrderCacheForTests } = await import("@/lib/wiki/freshness/lag-trunk");

const c1 = "c1".repeat(20);
const c2 = "c2".repeat(20);
const c3 = "c3".repeat(20);
const CITED = "src/a.ts";

/** c1 ─ c2 ─ c3, each touching the cited file; main and HEAD at c3. */
function clone(): FakeCommitGraph {
  return {
    commits: [
      { sha: c1, files: [CITED], committedAt: 1_000 },
      { sha: c2, parents: [c1], files: [CITED], committedAt: 2_000 },
      { sha: c3, parents: [c2], files: [CITED], committedAt: 3_000 },
    ],
    refs: { "refs/heads/main": c3 },
    head: c3,
    gitVersion: "git version 2.45.0",
  };
}

function git(graph: FakeCommitGraph | null): GitPort {
  return createFakeGit({
    ...(graph ? { graph } : {}),
    changedFiles: [],
    dirtyFiles: [],
    files: [CITED],
  });
}

type DashboardProps = {
  headSha: string | null;
  trunk: { label: string } | null;
  basisFailure: string | null;
  pages: { slug: string; verdict: { lag: { kind: string; commits?: number } } }[];
};

async function dashboardProps(): Promise<DashboardProps> {
  return ((await DriftPage({ params: Promise.resolve({}) })) as { props: DashboardProps }).props;
}

beforeEach(async () => {
  _resetPlacementMemoForTests();
  _resetTrunkOrderCacheForTests();
  vi.stubEnv("CODEWIKI_TRUNK_REMOTE", "");
  const cwd = await scratchDir("drift-route-");
  state.target = { cwd, wikiDir: join(cwd, ".codewiki") };
  await mkdir(join(cwd, "src"), { recursive: true });
  await writeFile(join(cwd, CITED), "export const a = 1;\n", "utf8");
  await writePage(
    "alpha",
    [
      "---",
      "id: ALPHA",
      "title: Alpha",
      "type: module",
      `generated_at_sha: ${c1}`,
      "references:",
      "  - kind: file",
      `    path: ${CITED}`,
      "---",
      "",
      "# Alpha",
      "",
    ].join("\n"),
    { wikiDir: state.target.wikiDir },
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(state.target.cwd, { recursive: true, force: true });
});

describe("DriftPage", () => {
  it("takes HEAD, Lag and the basis label from the placement the sweep opened", async () => {
    // A second rev-parse would see a newer commit than the one placement read.
    state.git = { ...git(clone()), headSha: async () => answered("f".repeat(40)) };

    const props = await dashboardProps();

    expect(props.headSha).toBe(c3.slice(0, 12));
    expect(props.trunk?.label).toBe(`main@${c3.slice(0, 12)}`);
    expect(props.basisFailure).toBeNull();
    expect(props.pages).toEqual([
      expect.objectContaining({
        slug: "alpha",
        // c2 and c3 touched the cited file after the anchor, c1.
        verdict: expect.objectContaining({ lag: expect.objectContaining({ kind: "known", commits: 2 }) }),
      }),
    ]);
  });

  it("counts no Lag and names no HEAD or basis when git cannot answer", async () => {
    state.git = git(null);

    const props = await dashboardProps();

    expect(props).toMatchObject({ headSha: null, trunk: null });
    expect(props.pages.every((page) => page.verdict.lag.kind !== "known")).toBe(true);
  });

  it("hands the strip why there is no basis, in Lag's own words", async () => {
    // A CODEWIKI_TRUNK_REMOTE naming a remote this clone lacks: the fix is to
    // correct the variable, which "no Trunk history" alone would never say.
    vi.stubEnv("CODEWIKI_TRUNK_REMOTE", "upstream");
    state.git = git(clone());

    const props = await dashboardProps();

    expect(props.trunk).toBeNull();
    expect(props.basisFailure).toContain(
      'CODEWIKI_TRUNK_REMOTE names the remote "upstream", but this clone has no refs/remotes/upstream/main.',
    );
  });
});
