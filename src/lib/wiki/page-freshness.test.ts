/**
 * Freshness for the Agent-facing reads (ADR-0041 amendment).
 *
 * What is worth pinning: the verdict is the reader banner's verdict (same
 * composition, same words), it names the References that moved, it never
 * fails a read, and it never writes, because the Live endpoint may be read-only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeGit, TRUNK_REMOTE_ENV, type FakeCommitGraph, type GitPort, type TrunkCommit } from "@/lib/git";
import { captureReferenceHashes, checkPageDrift } from "@/lib/drift";
import { splitPage } from "@/lib/drift/frontmatter";
import { _resetPlacementMemoForTests, openEvidencePlacement } from "./evidence-placement";
import { freshnessVerdict } from "./freshness-verdict";
import { _resetTrunkOrderCacheForTests } from "./lag-trunk";
import { lagUnknown } from "./lag";
import { pageFreshness, pageLag } from "./page-freshness";
import { resolveFreshnessThresholds } from "./policy";
import type { Frontmatter } from "./schema";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 0, 1);

/** Newest-first. The Page is anchored at `eeee000`; two later commits touch its file. */
const history: TrunkCommit[] = [
  { sha: "aaaa000000000000000000000000000000000000", committedAt: T0 + 20 * DAY, files: ["src/auth.ts"] },
  { sha: "bbbb000000000000000000000000000000000000", committedAt: T0 + 15 * DAY, files: ["docs/readme.md"] },
  { sha: "cccc000000000000000000000000000000000000", committedAt: T0 + 10 * DAY, files: ["src/auth.ts"] },
  { sha: "eeee000000000000000000000000000000000000", committedAt: T0, files: ["src/auth.ts"] },
];

/**
 * That history as a clone with main checked out at its tip: placement reads
 * the Trunk basis from it, and Lag walks the basis (ADR-0059).
 */
const graph: FakeCommitGraph = {
  commits: history.map((commit, index) => ({
    ...commit,
    ...(history[index + 1] ? { parents: [history[index + 1].sha] } : {}),
  })),
  refs: { "refs/heads/main": history[0].sha },
  head: history[0].sha,
  gitVersion: "git version 2.45.0",
};

const AUTH = `export function login(user: string): boolean {
  return user.length > 0;
}

export function logout(): void {}

export function session(): string {
  return "s";
}
`;

let cwd: string;
let wikiDir: string;
let git: GitPort;

beforeEach(async () => {
  _resetTrunkOrderCacheForTests();
  _resetPlacementMemoForTests();
  vi.stubEnv(TRUNK_REMOTE_ENV, "");
  cwd = await mkdtemp(join(tmpdir(), "page-freshness-"));
  wikiDir = join(cwd, ".codewiki");
  await mkdir(join(cwd, "src"), { recursive: true });
  await mkdir(wikiDir, { recursive: true });
  await writeFile(join(cwd, "src", "auth.ts"), AUTH, "utf8");
  git = createFakeGit({ graph, files: ["src/auth.ts"] });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});

/** A content Page citing three symbols, with hashes captured from the current file. */
async function authPage(symbols = ["login", "logout", "session"], anchor = "eeee000"): Promise<Frontmatter> {
  const source = [
    "---",
    "id: PAGE_AUTH",
    "title: Auth",
    "type: flow",
    `generated_at_sha: ${anchor}`,
    symbols.length ? "references:" : "references: []",
    ...symbols.flatMap((symbol) => ["  - kind: symbol", "    path: src/auth.ts", `    symbol: ${symbol}`]),
    "---",
    "",
    "Auth prose.",
    "",
  ].join("\n");
  const split = splitPage(await captureReferenceHashes(source, cwd));
  if (!split) throw new Error("fixture page does not parse");
  return split.frontmatter;
}

const freshness = (frontmatter: Frontmatter) =>
  pageFreshness({ cwd, wikiDir }, { key: "auth", frontmatter }, { git });

describe("pageFreshness", () => {
  it("reports an unchanged Page with its Lag and no changed References", async () => {
    const result = await freshness(await authPage());
    expect(result).toMatchObject({
      state: "fresh",
      tone: "none",
      headline: "Up to date",
      recommended: null,
      lagCommits: 2,
      references: 3,
      changed: [],
    });
    expect(result.lag).toContain("2 commits");
  });

  it("names the symbol whose body changed, with the reader's verdict", async () => {
    const frontmatter = await authPage();
    await writeFile(join(cwd, "src", "auth.ts"), AUTH.replace("user.length > 0", "user.trim().length > 0"), "utf8");

    const result = await freshness(frontmatter);
    expect(result.state).toBe("stale");
    expect(result.changed).toEqual([
      expect.objectContaining({ path: "src/auth.ts", symbol: "login", status: "stale" }),
    ]);

    // Parity: the reader composes checkPageDrift + pageLag + thresholds into
    // freshnessVerdict; the Agent-facing read must say exactly the same thing.
    const placement = await openEvidencePlacement({ cwd, wikiDir }, { git });
    const drift = await checkPageDrift(frontmatter, { cwd, placement }, { git });
    const reader = freshnessVerdict(
      { drift: drift.state, lag: await pageLag(placement, "auth", frontmatter, { git }), refs: drift.refs },
      await resolveFreshnessThresholds(wikiDir),
    );
    expect(result).toMatchObject({
      headline: reader.headline,
      reason: reader.reason,
      recommended: reader.recommended,
      tone: reader.tone,
    });
  });

  it("reports a deleted symbol as Broken, recommending investigation", async () => {
    const frontmatter = await authPage();
    await writeFile(join(cwd, "src", "auth.ts"), AUTH.replace("export function logout(): void {}\n", ""), "utf8");

    const result = await freshness(frontmatter);
    expect(result).toMatchObject({ state: "broken", tone: "alert", recommended: "investigate" });
    expect(result.changed).toEqual([
      expect.objectContaining({ symbol: "logout", status: "broken" }),
    ]);
  });

  it("counts Lag from the Revalidation stamp, so the revalidate advice can clear", async () => {
    // Generated off-trunk: no Lag number, and the verdict says to revalidate.
    const generated = await authPage(undefined, "f00dfeed");
    expect(await freshness(generated)).toMatchObject({
      state: "fresh",
      lagCommits: null,
      recommended: "revalidate",
    });

    // Revalidated on trunk at cccc000: only aaaa000 has touched src/auth.ts since.
    const revalidated = await freshness({ ...generated, verified_at_sha: "cccc000" });
    expect(revalidated).toMatchObject({ state: "fresh", lagCommits: 1, recommended: null });
  });

  it("keeps a citation it could not compare out of changed", async () => {
    // Two declarations named run: the symbol is ambiguous, so drift cannot
    // compare it. That is not evidence the code changed.
    await writeFile(
      join(cwd, "src", "dup.ts"),
      ["class A {", "  run(): number {", "    return 1;", "  }", "}", "", "class B {", "  run(): number {", "    return 2;", "  }", "}", ""].join(
        "\n",
      ),
      "utf8",
    );
    const frontmatter = {
      ...(await authPage()),
      generated_at_sha: "aaaa000",
      references: [{ kind: "symbol" as const, path: "src/dup.ts", symbol: "run" }],
    };
    const result = await pageFreshness(
      { cwd, wikiDir },
      { key: "dup", frontmatter },
      { git: createFakeGit({ graph, files: ["src/auth.ts", "src/dup.ts"] }) },
    );
    expect(result.state).toBe("unknown");
    expect(result.changed).toEqual([]);
    expect(result.unchecked).toEqual([
      expect.objectContaining({ path: "src/dup.ts", symbol: "run" }),
    ]);
  });

  it("counts zero References so a quiet verdict is never read as checked", async () => {
    const result = await freshness(await authPage([]));
    expect(result.references).toBe(0);
    expect(result.changed).toEqual([]);
  });

  it("keeps the Drift answer and withholds a Lag number where there is no trunk history", async () => {
    const result = await pageFreshness(
      { cwd, wikiDir },
      { key: "auth", frontmatter: await authPage() },
      { git: createFakeGit({}) },
    );
    expect(result).toMatchObject({ state: "fresh", lagCommits: null, headline: "Lag cannot be measured for this Page" });
    // No trunk found is not a configuration error: Lag keeps its long-standing words.
    expect(result.lag).toBe(lagUnknown("no-trunk", { configError: null }).reason);
  });

  it("counts Lag on the placement the drift check read, never a trunk of its own", async () => {
    // A placement read before main moved on: Lag is counted at the tip it
    // read, as the drift check was, not at the one main names now.
    const placement = await openEvidencePlacement({ cwd, wikiDir }, { git });
    const moved = createFakeGit({
      graph: {
        ...graph,
        commits: [
          { sha: "ffff000000000000000000000000000000000000", parents: [history[0].sha], committedAt: T0 + 30 * DAY, files: ["src/auth.ts"] },
          ...graph.commits,
        ],
        refs: { "refs/heads/main": "ffff000000000000000000000000000000000000" },
      },
      files: ["src/auth.ts"],
    });

    const result = await pageFreshness(
      { cwd, wikiDir },
      { key: "auth", frontmatter: await authPage() },
      { git: moved, placement },
    );
    expect(result.lagCommits).toBe(2);
  });

  it("never fails the read: a git that throws degrades to unknown", async () => {
    const exploding = new Proxy({} as GitPort, {
      get: () => () => {
        throw new Error("git exploded");
      },
    });
    // A hashless Reference forces the git-backed baseline.
    const frontmatter = { ...(await authPage()), references: [{ kind: "file" as const, path: "src/auth.ts" }] };
    const result = await pageFreshness({ cwd, wikiDir }, { key: "auth", frontmatter }, { git: exploding });
    expect(result.state).toBe("unknown");
    expect(result.references).toBe(1);
  });

  it("writes nothing: no policy.json is materialized by resolving the trunk", async () => {
    const before = await readdir(wikiDir);
    await freshness(await authPage());
    expect(await readdir(wikiDir)).toEqual(before);
  });
});
