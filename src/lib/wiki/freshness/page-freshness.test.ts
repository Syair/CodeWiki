/**
 * Freshness for the Agent-facing reads (ADR-0041 amendment; ADR-0059).
 *
 * What is worth pinning: the verdict is the reader banner's verdict (one
 * composition, `readPageFreshness`, same words), it names the References that
 * moved and, apart from them, those this checkout is too old to compare, it
 * names a Checkout remedy, it never fails a read, and it never writes, because
 * the Live endpoint may be read-only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TRUNK_REMOTE_ENV, type GitPort, type TrunkCommit } from "@/lib/git";
import { createFakeGit, type FakeCommitGraph } from "@/test/fake-git";
import { captureReferenceHashes } from "@/lib/drift/capture";
import { splitPage } from "@/lib/drift/frontmatter";
import { _resetPlacementMemoForTests, openEvidencePlacement } from "@/lib/wiki/citations/evidence-placement";
import { _resetTrunkOrderCacheForTests } from "./lag-trunk";
import { describeLag, lagUnknown } from "./lag";
import { pageFreshness, readPageFreshness } from "./page-freshness";
import { remedyInstruction } from "@/lib/wiki/citations/placement-summary";
import { resolveFreshnessThresholds } from "@/lib/wiki/runtime/policy";
import type { Frontmatter } from "@/lib/wiki/page/schema";
import { scratchDir } from "@/test/scratch-dir";

// A pass-through spy: the thresholds still come from policy.json, and a test
// can see when they were asked for.
vi.mock("@/lib/wiki/runtime/policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki/runtime/policy")>();
  return { ...actual, resolveFreshnessThresholds: vi.fn(actual.resolveFreshnessThresholds) };
});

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
  cwd = await scratchDir("page-freshness-");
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
      alternates: ["refresh", "regenerate", "revalidate", "investigate"],
      remedy: null,
      lagCommits: 2,
      basis: `main@${history[0].sha.slice(0, 12)}`,
      references: 3,
      changed: [],
      unchecked: [],
      checkoutBehind: [],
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

    // Parity: the reader route reads readPageFreshness; the Agent-facing read
    // is its shaping, so it must say exactly the same thing.
    const reader = await readPageFreshness({ cwd, wikiDir }, { key: "auth", frontmatter }, { git });
    expect(reader.drift.state).toBe("stale");
    expect(result).toMatchObject({
      state: reader.verdict.drift,
      headline: reader.verdict.headline,
      reason: reader.verdict.reason,
      recommended: reader.verdict.recommended,
      alternates: reader.verdict.alternates,
      remedy: reader.verdict.remedy,
      tone: reader.verdict.tone,
      lag: describeLag(reader.lag, { underRemedy: reader.verdict.remedy !== null }),
      basis: reader.basis,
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
    // In-repo, so an anchor this clone lacks is proven off-trunk (ADR-0059).
    // Real-pathed, as git prints a top level.
    const inRepo = createFakeGit({
      graph: { ...graph, workTree: { toplevel: await realpath(cwd) } },
      files: ["src/auth.ts"],
    });
    const read = (frontmatter: Frontmatter) =>
      pageFreshness({ cwd, wikiDir }, { key: "auth", frontmatter }, { git: inRepo });

    // Generated off-trunk: no Lag number, and the verdict says to revalidate.
    const generated = await authPage(undefined, "f00dfeed");
    expect(await read(generated)).toMatchObject({
      state: "fresh",
      lagCommits: null,
      recommended: "revalidate",
      remedy: null,
      missing: [],
    });

    // Revalidated on trunk at cccc000: only aaaa000 has touched src/auth.ts since.
    const revalidated = await read({ ...generated, verified_at_sha: "cccc000" });
    expect(revalidated).toMatchObject({ state: "fresh", lagCommits: 1, recommended: null });
  });

  it("reads an anchor a wiki repository's clone lacks as missing, which only a human may clear", async () => {
    // The code clone ignores the wiki dir: a wiki repository, where an absent
    // value may simply be newer than the last fetch (ADR-0059).
    const inW = createFakeGit({
      graph: { ...graph, workTree: { toplevel: await realpath(cwd), ignored: [".codewiki/"] } },
      files: ["src/auth.ts"],
    });
    const generated = await authPage(undefined, "f00dfeed");
    expect(
      await pageFreshness({ cwd, wikiDir }, { key: "auth", frontmatter: generated }, { git: inW }),
    ).toMatchObject({
      state: "fresh",
      lagCommits: null,
      recommended: null,
      alternates: [],
      humanOnly: ["regenerate", "revalidate"],
      remedy: { kind: "fetch-then-confirm", instruction: remedyInstruction("fetch-then-confirm", "main") },
      missing: ["f00dfeed"],
    });
  });

  it("reads an anchor it cannot place in an undecided shape as off-line, naming no remedy no write could complete", async () => {
    // No work tree modelled: the deployment shape is unknown. Its absence
    // proves nothing, yet no confirmation or stamp is taken there, so the
    // verdict names no fetch-then-confirm it could never resolve.
    const generated = await authPage(undefined, "f00dfeed");
    expect(await freshness(generated)).toMatchObject({
      state: "fresh",
      lagCommits: null,
      recommended: "revalidate",
      humanOnly: [],
      remedy: null,
      missing: [],
    });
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
    // No trunk found is not a configuration error: Lag keeps its long-standing words.
    const noTrunk = lagUnknown("no-trunk", { configError: null }).reason;
    // No Revalidation can bring a trunk into this clone, so the verdict is
    // the Fresh one, with Lag's reason where its churn clause would be.
    expect(result).toMatchObject({
      state: "fresh",
      lagCommits: null,
      lag: noTrunk,
      basis: null,
      headline: "Up to date",
      reason: `Every citation matches. ${noTrunk}`,
      recommended: null,
      remedy: null,
    });
  });

  it("names the pull remedy and holds References newer than HEAD apart from unchecked ones", async () => {
    // HEAD is cccc000 while main has moved on to aaaa000.
    const checkout = createFakeGit({
      graph: { ...graph, head: history[2].sha },
      files: ["src/auth.ts", "src/dup.ts"],
    });
    await writeFile(
      join(cwd, "src", "dup.ts"),
      ["class A {", "  run(): number {", "    return 1;", "  }", "}", "", "class B {", "  run(): number {", "    return 2;", "  }", "}", ""].join(
        "\n",
      ),
      "utf8",
    );
    const captured = await authPage(["login", "logout"], "cccc000");
    const frontmatter = {
      ...captured,
      references: [
        // Located at a commit newer than HEAD: not compared, whatever it says.
        { ...captured.references[0], located_at: "aaaa000" },
        captured.references[1],
        { kind: "symbol" as const, path: "src/dup.ts", symbol: "run" },
      ],
    };

    const result = await pageFreshness({ cwd, wikiDir }, { key: "auth", frontmatter }, { git: checkout });
    expect(result).toMatchObject({
      state: "unknown",
      tone: "note",
      headline: "Newer than this checkout",
      recommended: null,
      alternates: [],
      remedy: { kind: "pull", instruction: remedyInstruction("pull", "main") },
      changed: [],
    });
    expect(result.reason.endsWith(remedyInstruction("pull", "main"))).toBe(true);
    expect(result.checkoutBehind).toEqual([
      {
        path: "src/auth.ts",
        symbol: "login",
        reason: "Not compared: this Reference's Location commit aaaa000 is newer than this checkout.",
      },
    ]);
    // Drift could not decide this one, which is a different fact.
    expect(result.unchecked).toEqual([expect.objectContaining({ path: "src/dup.ts", symbol: "run" })]);
  });

  it("never asks an Agent to revalidate or regenerate through lag while a remedy stands", async () => {
    // Anchored on a side branch (off the trunk line), with one Reference
    // re-pointed at aaaa000, newer than HEAD (cccc000): the remedy is pull.
    const side = "dddd000000000000000000000000000000000000";
    const checkout = createFakeGit({
      graph: {
        ...graph,
        commits: [...graph.commits, { sha: side, parents: [history[3].sha], committedAt: T0 + DAY }],
        refs: { ...graph.refs, "refs/heads/side": side },
        head: history[2].sha,
      },
      files: ["src/auth.ts"],
    });
    const captured = await authPage(["login", "logout"], "dddd000");
    const frontmatter = {
      ...captured,
      references: [{ ...captured.references[0], located_at: "aaaa000" }, captured.references[1]],
    };

    const result = await pageFreshness({ cwd, wikiDir }, { key: "auth", frontmatter }, { git: checkout });
    expect(result.remedy?.kind).toBe("pull");
    expect(result.recommended).toBeNull();
    // Lag's off-line fact, without the sentence asking for a stamp.
    expect(result.lag).toBe("Anchor dddd000 is not on main's first-parent history.");
    expect(result.lagCommits).toBeNull();
    expect(`${result.reason} ${result.lag}`).not.toMatch(/revalidat|regenerat/i);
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

  it("resolves the thresholds while the placement is still opening", async () => {
    // Only Drift and Lag need the placement. Every get_page and Ask read pays
    // its dozen git spawns, so the policy read must not queue behind them.
    const frontmatter = await authPage();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const gated = new Proxy(git, {
      get(target, name) {
        const member: unknown = Reflect.get(target, name);
        if (typeof member !== "function") return member;
        return async (...args: unknown[]) => {
          await gate;
          return (member as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const thresholds = vi.mocked(resolveFreshnessThresholds);
    thresholds.mockClear();

    const reading = pageFreshness({ cwd, wikiDir }, { key: "auth", frontmatter }, { git: gated });
    // With the placement unable to open, only an overlapping read gets here.
    await vi.waitFor(() => expect(thresholds).toHaveBeenCalledWith(wikiDir));
    open();

    await expect(reading).resolves.toMatchObject({ state: "fresh", lagCommits: 2 });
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

  /**
   * Whether this clone is the code repository a wiki repository records
   * (`code.root`, ADR-0059:27), as basis facts and as the one configuration
   * error. The wiki dir is ignored by the code clone: a wiki repository.
   */
  describe("the code identity a wiki repository records", () => {
    const tree = async (ignored: boolean) => ({
      toplevel: await realpath(cwd),
      ...(ignored ? { ignored: [".codewiki/"] } : {}),
    });
    const clone = async (overrides: Partial<FakeCommitGraph>, ignored = true) =>
      createFakeGit({
        graph: { ...graph, ...overrides, workTree: await tree(ignored) },
        files: ["src/auth.ts"],
      });
    const read = async (port: GitPort, frontmatter: Frontmatter) =>
      pageFreshness({ cwd, wikiDir }, { key: "auth", frontmatter }, { git: port });
    const policy = (value: unknown) =>
      writeFile(join(wikiDir, "policy.json"), JSON.stringify(value), "utf8");

    it("names a code identity not recorded, and nothing in-repo", async () => {
      await policy({ trunk: "main" });
      const page = await authPage();

      const unrecorded = await read(await clone({}), page);
      expect(unrecorded).toMatchObject({
        state: "fresh",
        remedy: null,
        basis: `main@${history[0].sha.slice(0, 12)}`,
        basisFacts: ["code identity not recorded"],
        identityError: null,
      });

      _resetPlacementMemoForTests();
      const inRepo = await read(await clone({}, false), page);
      expect(inRepo).toMatchObject({ basisFacts: [], identityError: null });
    });

    it("reads a shallow clone as fetch full history for every Page, its code identity unverifiable", async () => {
      await policy({ trunk: "main", code: { root: history.at(-1)!.sha } });
      // Shallow at cccc000, which the Page is anchored on: its own evidence
      // is placed on the line, so only the unverified code.root asks for a fetch.
      const shallow: Partial<FakeCommitGraph> = { shallow: { boundary: [history[2].sha] } };
      const page = await authPage(undefined, "cccc000");

      const result = await read(await clone(shallow), page);
      expect(result).toMatchObject({
        recommended: null,
        alternates: [],
        remedy: {
          kind: "fetch-full-history",
          instruction: remedyInstruction("fetch-full-history", "main"),
        },
        lagCommits: 1,
        basisFacts: ["code identity unverifiable (shallow)"],
        identityError: null,
      });
      expect(result.reason).toContain("cannot verify that it is the code repository this wiki records");

      // The same shallow clone in-repo cannot be mis-pointed: nothing to ask.
      _resetPlacementMemoForTests();
      _resetTrunkOrderCacheForTests();
      expect(await read(await clone(shallow, false), page)).toMatchObject({
        remedy: null,
        basisFacts: [],
      });
    });

    it("reads a clone of another repository as its one configuration error, placing nothing", async () => {
      const recorded = "9".repeat(40);
      await policy({ trunk: "main", code: { root: recorded } });
      // An anchor this clone lacks: in the right repository, missing evidence.
      const result = await read(await clone({}), await authPage(undefined, "f00dfeed"));

      expect(result.identityError).toContain(`code clone at ${cwd}`);
      expect(result.identityError).toContain(`records code.root ${recorded}`);
      expect(result).toMatchObject({
        remedy: null,
        humanOnly: [],
        missing: [],
        lagCommits: null,
        lag: lagUnknown("wrong-repository", { identityError: result.identityError }).reason,
        basisFacts: [],
      });
    });
  });
});
