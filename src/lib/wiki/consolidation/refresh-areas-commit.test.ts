/**
 * Refresh Areas as one core operation (COD-173).
 *
 * Name validation, the live-source recheck against the reviewed token, the
 * structural write, and the Coverage the wiki ends up with are one sequence.
 * These cover it — what runs before what, and what a refusal costs — without
 * HTTP.
 *
 * Only the Coverage graph is faked: it reads the real repository, which a temp
 * fixture does not have. The plan builder, the write, and the Coverage
 * classification are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GitPort } from "@/lib/git";
import { stampingGit } from "@/test/stamping-git";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { buildRoutingMap } from "@/lib/wiki/store/routing-map";
import type { CoverageGraph } from "@/lib/wiki/coverage/coverage";
import { scratchDir } from "@/test/scratch-dir";

const coverage = vi.hoisted(() => ({ buildCoverageGraph: vi.fn() }));
vi.mock("@/lib/wiki/coverage/coverage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/coverage/coverage")>()),
  buildCoverageGraph: coverage.buildCoverageGraph,
}));

const { commitAreaRefresh } = await import("./refresh-areas-apply");
const { previewAreaRefresh } = await import("./refresh-areas-service");

/** An anchor on origin/main (I2), whose work tree is the test's cwd. */
let git: GitPort;

let cwd: string;
let wikiDir: string;

const areaPage = (files: string[]) =>
  [
    "---",
    "id: AREA_A",
    "title: Alpha",
    "type: overview",
    "role: area",
    "generated_at_sha: abc1234",
    "references:",
    ...files.flatMap((path) => ["  - kind: file", `    path: ${path}`]),
    "---",
    "",
    "The alpha subsystem.",
    "",
  ].join("\n");

/** One documented file and one unmapped neighbour that `assign` can claim. */
function graph(): CoverageGraph {
  return {
    report: {
      totals: { files: 2, documented: 0, mapped: 1, unmapped: 1 },
      areas: [],
      files: [
        { path: "src/a.ts", tier: "mapped", documentedBy: [], area: null },
        { path: "src/b.ts", tier: "unmapped", documentedBy: [], area: null },
      ],
      gaps: [
        { path: "src/a.ts", tier: "mapped", degree: 1, betweenness: 0, bridge: false, area: null },
        { path: "src/b.ts", tier: "unmapped", degree: 1, betweenness: 0, bridge: false, area: null },
      ],
    },
    edges: [{ from: "src/b.ts", to: "src/a.ts", weight: 1 }],
    map: buildRoutingMap([
      {
        id: "AREA_A",
        slug: "alpha",
        title: "Alpha",
        type: "overview",
        role: "area",
        parent: null,
        provenance: "structural",
        referencePaths: ["src/a.ts"],
      },
    ]),
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  cwd = await scratchDir("refresh-areas-commit-");
  git = stampingGit({ cwd }).git;
  wikiDir = join(cwd, ".codewiki");
  await mkdir(wikiDir, { recursive: true });
  await writeFile(join(wikiDir, "alpha.mdx"), areaPage(["src/a.ts"]), "utf8");
  coverage.buildCoverageGraph.mockResolvedValue(graph());
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

const preview = () => previewAreaRefresh({ target: { cwd, wikiDir }, strategy: "assign" });

describe("committing a reviewed proposal", () => {
  it("applies the plan the preview was reviewed under and reports the Coverage it produced", async () => {
    const proposal = await preview();
    expect(proposal.assignments.length).toBeGreaterThan(0);

    const committed = await commitAreaRefresh({
      authority: "human",
      cwd,
      wikiDir,
      strategy: "assign",
      token: proposal.token,
      names: proposal.namedNewAreas,
      git,
    });

    expect(committed.ok).toBe(true);
    if (!committed.ok) return;
    expect(committed.applied.assigned).toBe(proposal.assignments.length);
    expect(committed.beforeUnmapped).toBe(1);
    expect(committed.afterUnmapped).toBe(0);
    expect(committed.coverage.mapped).toBe(2);
    expect(committed.pageCount).toBe(1);

    // The write really landed: the Area now cites the file it claimed.
    const written = splitPage(await readFile(join(wikiDir, "alpha.mdx"), "utf8"))!;
    expect(written.frontmatter.references.map((ref) => ref.path).sort()).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
  });

  it("classifies the result from the graph it already validated, not a second read", async () => {
    const proposal = await preview();
    // Any read after the one the token is checked against sees a repository
    // that has grown one more, unmapped, file.
    const grown = graph();
    grown.report.files.push({ path: "src/c.ts", tier: "unmapped", documentedBy: [], area: null });
    coverage.buildCoverageGraph.mockResolvedValueOnce(graph()).mockResolvedValue(grown);

    const committed = await commitAreaRefresh({
      authority: "human",
      cwd,
      wikiDir,
      strategy: "assign",
      token: proposal.token,
      names: proposal.namedNewAreas,
      git,
    });

    expect(committed).toMatchObject({ ok: true, afterUnmapped: 0, coverage: { files: 2 } });
  });

  it("reads the token's graph through the git port the write is given", async () => {
    const proposal = await previewAreaRefresh({
      target: { cwd, wikiDir },
      strategy: "assign",
      git,
    });
    await commitAreaRefresh({
      authority: "human",
      cwd,
      wikiDir,
      strategy: "assign",
      token: proposal.token,
      names: proposal.namedNewAreas,
      git,
    });

    // Preview and commit both: a token judged under another port's view of
    // the repository would not vouch for the write.
    expect(coverage.buildCoverageGraph.mock.calls.map((call) => call[1])).toEqual([
      { git },
      { git },
    ]);
  });
});

describe("what a refusal costs", () => {
  it("refuses a proposal the repository has moved past, and writes nothing", async () => {
    const before = await readFile(join(wikiDir, "alpha.mdx"), "utf8");

    const committed = await commitAreaRefresh({
      authority: "human",
      cwd,
      wikiDir,
      strategy: "assign",
      token: "a-token-from-an-older-repository",
      names: [],
      git,
    });

    expect(committed).toMatchObject({ ok: false, reason: "stale-proposal" });
    expect(await readFile(join(wikiDir, "alpha.mdx"), "utf8")).toBe(before);
  });

  it("refuses a rejected title before it costs a Coverage graph", async () => {
    const committed = await commitAreaRefresh({
      authority: "human",
      cwd,
      wikiDir,
      strategy: "assign",
      token: "unused",
      names: [
        { key: "b", title: "How the beta area works", purpose: "Beta.", files: ["src/b.ts"] },
      ],
      git,
    });

    expect(committed).toMatchObject({ ok: false, reason: "invalid-names" });
    if (committed.ok || committed.reason !== "invalid-names") return;
    expect(committed.issues).toHaveLength(1);
    expect(coverage.buildCoverageGraph).not.toHaveBeenCalled();
  });
});
