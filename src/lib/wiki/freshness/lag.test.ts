/**
 * Lag against the Trunk order (COD-177, ADR-0041), on the Trunk basis an
 * Evidence placement read (ADR-0059).
 *
 * The properties worth pinning are the ones that make Lag honest: it counts
 * only commits after the anchor that touched a cited file, it refuses a number
 * for an anchor it cannot place and says which of its causes applies, it walks
 * exactly the tip placement read, and it never caches a Page's Lag across a
 * Revalidation that moved the anchor while the code stood still.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TRUNK_REMOTE_ENV, type GitPort, type TrunkCommit } from "@/lib/git";
import { createFakeGit, type FakeCommitGraph, type FakeGraphCommit } from "@/test/fake-git";
import { scratchDir } from "@/test/scratch-dir";
import {
  _resetPlacementMemoForTests,
  openEvidencePlacement,
  type EvidencePlacement,
} from "@/lib/wiki/placement/evidence-placement";
import {
  anchorPosition,
  describeLag,
  formatLag,
  lagUnknown,
  projectPageLag,
  type TrunkOrder,
} from "./lag";
import { freshnessAnchor } from "@/lib/wiki/placement/placement-summary";
import {
  _resetTrunkOrderCacheForTests,
  buildTrunkOrder,
  computeWikiLag,
  measureWikiLag,
  readTrunkBasis,
} from "./lag-trunk";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 0, 1);

/** A full sha from a 4-hex seed, as git would print one. */
const sha = (seed: string): string => seed.padEnd(40, "0");

/** Newest-first, as git emits it. */
const history: TrunkCommit[] = [
  { sha: sha("aaaa"), committedAt: T0 + 20 * DAY, files: ["src/auth.ts"] },
  { sha: sha("bbbb"), committedAt: T0 + 15 * DAY, files: ["docs/readme.md"] },
  { sha: sha("cccc"), committedAt: T0 + 10 * DAY, files: ["src/auth.ts", "src/session.ts"] },
  { sha: sha("dddd"), committedAt: T0 + 5 * DAY, files: ["src/session.ts"] },
  { sha: sha("eeee"), committedAt: T0, files: ["src/auth.ts"] },
];

/** A newest-first history as graph commits, each the first parent of the one before. */
function chain(commits: readonly TrunkCommit[], root: string | null = null): FakeGraphCommit[] {
  return commits.map((commit, index) => {
    const parent = commits[index + 1]?.sha ?? root;
    return { ...commit, ...(parent ? { parents: [parent] } : {}) };
  });
}

/** `commits` as a clone with main checked out at its tip, on a git new enough to walk. */
function graphOf(
  commits: readonly TrunkCommit[] = history,
  overrides: Partial<FakeCommitGraph> = {},
): FakeCommitGraph {
  return {
    commits: chain(commits),
    refs: { "refs/heads/main": commits[0].sha },
    head: commits[0].sha,
    gitVersion: "git version 2.45.0",
    ...overrides,
  };
}

let cwd: string;
let wikiDir: string;

beforeEach(async () => {
  _resetTrunkOrderCacheForTests();
  _resetPlacementMemoForTests();
  vi.stubEnv(TRUNK_REMOTE_ENV, "");
  cwd = await scratchDir("lag-");
  wikiDir = join(cwd, ".codewiki");
  await mkdir(wikiDir, { recursive: true });
  await writeFile(join(wikiDir, "policy.json"), JSON.stringify({ trunk: "main" }), "utf8");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});

const open = (git: GitPort): Promise<EvidencePlacement> =>
  openEvidencePlacement({ cwd, wikiDir }, { git });

/**
 * The work tree of a wiki repository: the code clone ignores the wiki dir.
 * Real-pathed, as git prints a top level: Windows' temp dir may be an 8.3
 * short name. Without a work tree the fake's shape is undecided, whose
 * absent anchors read off-line.
 */
async function wikiRepositoryTree(): Promise<{ toplevel: string; ignored: string[] }> {
  return { toplevel: await realpath(cwd), ignored: [".codewiki/"] };
}

/** Open a placement on the clone at `toplevel`, with its wiki dir inside. */
const openAt = (git: GitPort, toplevel: string): Promise<EvidencePlacement> =>
  openEvidencePlacement({ cwd: toplevel, wikiDir: join(toplevel, ".codewiki") }, { git });

/** Build the order the way every surface does: place, then walk the basis. */
async function orderOn(git: GitPort, anchors: readonly string[] = ["eeee000"]): Promise<TrunkOrder> {
  const built = await buildTrunkOrder({ placement: await open(git), anchors, git });
  if (!built.ok) throw new Error(`no order: ${built.failure.reason}`);
  return built.order;
}

const order = () => orderOn(createFakeGit({ graph: graphOf() }));

/** Lag for one Page, measured through a fresh placement of `graph`. */
async function lagOf(graph: FakeCommitGraph, anchor: string | null, files = ["src/auth.ts"]) {
  const git = createFakeGit({ graph });
  const measured = await measureWikiLag({
    placement: await open(git),
    pages: [{ key: "page", anchor, files }],
    git,
  });
  return { measured, lag: measured.lag.get("page")! };
}

describe("what Lag counts", () => {
  it("counts only commits after the anchor that touched a cited file", async () => {
    const built = await order();

    // Anchored at the oldest commit; three commits follow, two of which touch
    // src/auth.ts. The docs commit is not this Page's business.
    expect(projectPageLag(built, { anchor: "eeee000", files: ["src/auth.ts"] })).toMatchObject({
      kind: "known",
      commits: 2,
    });
  });

  it("counts a commit once however many cited files it touched", async () => {
    const built = await order();

    expect(
      projectPageLag(built, { anchor: "eeee000", files: ["src/auth.ts", "src/session.ts"] }),
    ).toMatchObject({ kind: "known", commits: 3 });
  });

  it("reports zero for a Page anchored at the tip", async () => {
    const built = await order();

    expect(projectPageLag(built, { anchor: "aaaa000", files: ["src/auth.ts"] })).toMatchObject({
      kind: "known",
      commits: 0,
      spanMs: 0,
    });
  });

  it("spans the churn it counted, so the count is never shown bare", async () => {
    const built = await order();
    const lag = projectPageLag(built, { anchor: "eeee000", files: ["src/auth.ts"] });

    expect(lag.kind).toBe("known");
    if (lag.kind !== "known") return;
    // Oldest counted commit is day 10, newest trunk commit day 20.
    expect(lag.spanMs).toBe(10 * DAY);
    expect(formatLag(lag)).toBe("2 commits over 10 days");
  });

  it("matches a short anchor against the full sha git reports", async () => {
    const built = await order();

    expect(projectPageLag(built, { anchor: "cccc", files: ["src/auth.ts"] })).toMatchObject({
      kind: "known",
      commits: 1,
    });
  });

  it("looks a placed anchor up by the full sha placement read, never by prefix", async () => {
    const built = await order();
    const page = { anchor: "cccc000", files: ["src/auth.ts"] };

    expect(
      projectPageLag(built, page, { class: "line", full: sha("cccc"), line: "local" }),
    ).toMatchObject({ kind: "known", commits: 1 });
    // A full sha the walk did not read is off the line, whatever it prefixes.
    expect(
      projectPageLag(built, page, { class: "line", full: sha("ccc1"), line: "local" }),
    ).toMatchObject({ kind: "unknown", cause: "off-line" });
  });
});

describe("which commit Lag counts from", () => {
  it("prefers the Revalidation stamp, so revalidating resets Lag on every surface", () => {
    expect(freshnessAnchor({ generated_at_sha: "eeee000", verified_at_sha: "cccc000" })).toBe("cccc000");
    expect(freshnessAnchor({ generated_at_sha: "eeee000" })).toBe("eeee000");
    expect(freshnessAnchor({ generated_at_sha: null, verified_at_sha: null })).toBeNull();
  });
});

describe("when no number may be claimed", () => {
  it("refuses an anchor that is not on the first-parent history, in the words it always used", async () => {
    const built = await order();

    const lag = projectPageLag(built, { anchor: "f00dfeed", files: ["src/auth.ts"] });

    // ADR-0040's recovery path, named in the text the user reads, byte for byte.
    expect(lag).toEqual({
      kind: "unknown",
      cause: "off-line",
      reason:
        "Anchor f00dfeed is not on main's first-parent history. " +
        "Revalidate or regenerate on main before trusting a Lag number.",
    });
    expect(lagUnknown("off-line", { anchor: "f00dfeed", trunk: "main", truncated: true }).reason).toBe(
      "Anchor f00dfeed is not on main's first-parent history within the commits read. " +
        "Revalidate or regenerate on main before trusting a Lag number.",
    );
  });

  it("drops only the off-line recovery sentence under a Checkout remedy", () => {
    const offLine = lagUnknown("off-line", { anchor: "f00dfeed", trunk: "main", truncated: true });
    // No remedy: the words it always used, byte for byte.
    expect(describeLag(offLine, { underRemedy: false })).toBe(offLine.reason);
    // Under one the verdict offers no stamping action, so no sentence asks for one.
    expect(describeLag(offLine, { underRemedy: true })).toBe(
      "Anchor f00dfeed is not on main's first-parent history within the commits read.",
    );
    // Every other cause asks for nothing a remedy withholds, and keeps its words.
    const shallow = lagUnknown("fetch-full-history", { anchor: "f00dfeed" });
    expect(describeLag(shallow, { underRemedy: true })).toBe(shallow.reason);
    const noTrunk = lagUnknown("no-trunk", { configError: null });
    expect(describeLag(noTrunk, { underRemedy: true })).toBe(noTrunk.reason);
    const known = { kind: "known" as const, commits: 3, spanMs: 2 * 86_400_000, anchoredAt: 1 };
    expect(describeLag(known, { underRemedy: true })).toBe(formatLag(known));
  });

  it("reads an anchor absent from a wiki repository's clone as fetch-first, naming the main checkout", async () => {
    const absent = "f00dfee";
    const workTree = await wikiRepositoryTree();
    const git = createFakeGit({ graph: graphOf(history, { workTree }) });
    const seen: string[] = [];
    const spied = new Proxy(git, {
      get(port, name) {
        const member: unknown = Reflect.get(port, name);
        if (typeof member !== "function") return member;
        return (...args: unknown[]) => {
          for (const arg of args.flat()) if (typeof arg === "string") seen.push(arg);
          return (member as (...a: unknown[]) => unknown).apply(spied, args);
        };
      },
    });
    const placement = await openAt(spied, workTree.toplevel);
    expect(placement.facts.shape).toMatchObject({ kind: "wiki-repository" });
    expect((await placement.place([absent])).get(absent)).toEqual({ class: "absent", proof: "wiki-repository" });

    const measured = await measureWikiLag({
      placement,
      pages: [{ key: "page", anchor: absent, files: ["src/auth.ts"] }],
      git: spied,
    });

    // Possibly newer than the last fetch, so not ADR-0040:19's recovery: no
    // Revalidation is asked for, and the fetch is sent to the main checkout,
    // the only one whose FETCH_HEAD a Missing-evidence confirmation accepts,
    // or through the common dir where the clone has none.
    expect(measured.lag.get("page")).toEqual({
      kind: "unknown",
      cause: "fetch-first",
      reason:
        "Anchor f00dfee is not in this clone of the code repository. Fetch first, in the " +
        "code repository's main checkout (or git --git-dir=<git common dir> fetch <remote> " +
        "where it has none); if still missing it was never on main.",
    });
    expect(measured.lag.get("page")).toEqual(lagUnknown("fetch-first", { anchor: absent, trunk: "main" }));
    // Absent, so it never reaches git.
    expect(seen.filter((arg) => arg.includes(absent))).toEqual([]);
  });

  it("reads an anchor absent from an in-repo clone as off-line, in the words it always used", async () => {
    // The in-repo shape: the wiki dir sits, unignored, in the clone's work
    // tree. Real-pathed, as git prints a top level: Windows' temp dir may be
    // an 8.3 short name.
    const absent = "f00dfee";
    const toplevel = await realpath(cwd);
    const git = createFakeGit({ graph: graphOf(history, { workTree: { toplevel } }) });
    const placement = await openEvidencePlacement(
      { cwd: toplevel, wikiDir: join(toplevel, ".codewiki") },
      { git },
    );
    expect(placement.facts.shape).toMatchObject({ kind: "in-repo" });
    expect((await placement.place([absent])).get(absent)).toEqual({ class: "absent", proof: "in-repo" });

    const measured = await measureWikiLag({
      placement,
      pages: [{ key: "page", anchor: absent, files: ["src/auth.ts"] }],
      git,
    });

    expect(measured.lag.get("page")).toEqual({
      kind: "unknown",
      cause: "off-line",
      reason:
        "Anchor f00dfee is not on main's first-parent history. " +
        "Revalidate or regenerate on main before trusting a Lag number.",
    });
  });

  it("reads an anchor absent in a shape CodeWiki could not decide as off-line, never fetch-first", async () => {
    // No work tree in the fake: git cannot say where the wiki dir belongs.
    // No fetch and confirmation can clear such an absence (every write there
    // is refused on the layout), so it keeps the words it always had.
    const absent = "f00dfee";
    const git = createFakeGit({ graph: graphOf() });
    const placement = await open(git);
    expect(placement.facts.shape.kind).toBe("unknown");
    expect((await placement.place([absent])).get(absent)).toEqual({ class: "absent", proof: "undecided" });

    const measured = await measureWikiLag({
      placement,
      pages: [{ key: "page", anchor: absent, files: ["src/auth.ts"] }],
      git,
    });

    expect(measured.lag.get("page")).toEqual({
      kind: "unknown",
      cause: "off-line",
      reason:
        "Anchor f00dfee is not on main's first-parent history. " +
        "Revalidate or regenerate on main before trusting a Lag number.",
    });
  });

  it("reads every anchor of a clone of another repository as wrong-repository, quoting its one error", async () => {
    // The wiki records a code.root this clone does not have: CODEWIKI_TARGET
    // points at another repository (ADR-0059:27).
    const recorded = "9".repeat(40);
    await writeFile(
      join(wikiDir, "policy.json"),
      JSON.stringify({ trunk: "main", code: { root: recorded } }),
      "utf8",
    );
    const long: TrunkCommit[] = Array.from({ length: 600 }, (_, i) => ({
      sha: `${i.toString(16).padStart(4, "0")}${"0".repeat(36)}`,
      committedAt: T0 + (600 - i) * DAY,
      files: ["src/auth.ts"],
    }));
    const workTree = await wikiRepositoryTree();
    const git = createFakeGit({ graph: graphOf(long, { workTree }) });
    const reads = vi.spyOn(git, "firstParentHistory");
    const placement = await openAt(git, workTree.toplevel);
    expect(placement.facts.codeRoot).toEqual({ state: "mismatch", value: recorded, absent: true });
    const identityError = placement.facts.identityError!;
    expect(identityError).toContain("CODEWIKI_TARGET");
    expect(identityError).toContain(recorded);

    // 0001000 prefixes a commit on this clone's trunk, 0258000 one past the
    // first walk: matched by prefix, each would be a number about another
    // repository's code, and the second would grow the walk to find it.
    const measured = await measureWikiLag({
      placement,
      pages: [
        { key: "near", anchor: "0001000", files: ["src/auth.ts"] },
        { key: "deep", anchor: "0258000", files: ["src/auth.ts"] },
      ],
      git,
    });

    const wrong = {
      kind: "unknown",
      cause: "wrong-repository",
      reason: `No Lag can be counted here. ${identityError}`,
    };
    expect(measured.lag.get("near")).toEqual(wrong);
    expect(measured.lag.get("deep")).toEqual(wrong);
    expect(measured.order?.identityError).toBe(identityError);
    expect(reads.mock.calls.map(([, opts]) => opts.limit)).toEqual([500]);
  });

  it("reads a clone of another repository with no basis as wrong-repository, never as no trunk", async () => {
    // Its own trunk has another name, so the wiki's declared "trunk" resolves
    // nowhere; the absent code.root is still the error to name (ADR-0059:27).
    const recorded = "9".repeat(40);
    await writeFile(
      join(wikiDir, "policy.json"),
      JSON.stringify({ trunk: "trunk", code: { root: recorded } }),
      "utf8",
    );
    const workTree = await wikiRepositoryTree();
    const git = createFakeGit({ graph: graphOf(undefined, { workTree }) });
    const reads = vi.spyOn(git, "firstParentHistory");
    const placement = await openAt(git, workTree.toplevel);
    expect(placement.facts.basis).toBeNull();
    const identityError = placement.facts.identityError!;
    expect(identityError).toContain(recorded);

    const measured = await measureWikiLag({
      placement,
      pages: [
        { key: "anchored", anchor: "0001000", files: ["src/auth.ts"] },
        { key: "unanchored", anchor: null, files: ["src/auth.ts"] },
      ],
      git,
    });

    const wrong = {
      kind: "unknown",
      cause: "wrong-repository",
      reason: `No Lag can be counted here. ${identityError}`,
    };
    expect(measured.lag.get("anchored")).toEqual(wrong);
    expect(measured.lag.get("unanchored")).toEqual(wrong);
    expect(measured.failure).toEqual(wrong);
    expect(reads).not.toHaveBeenCalled();
  });

  it("never matches a wrong-repository anchor by prefix, where any other unknown one still is", async () => {
    const built = await order();
    const page = { anchor: "cccc000", files: ["src/auth.ts"] };
    const wrong = { class: "unknown", cause: "wrong-repository" } as const;

    expect(projectPageLag(built, page, { class: "unknown", cause: "git-failed" })).toMatchObject({
      kind: "known",
      commits: 1,
    });
    expect(anchorPosition(built, "cccc000", wrong)).toBeNull();
    expect(projectPageLag(built, page, wrong)).toEqual({
      kind: "unknown",
      cause: "wrong-repository",
      reason: "This clone is not the code repository this wiki documents, so no Lag can be counted.",
    });
  });

  it("refuses a Page with no anchor at all", async () => {
    const built = await order();

    expect(projectPageLag(built, { anchor: null, files: [] })).toEqual({
      kind: "unknown",
      cause: "no-anchor",
      reason: "This Page carries no Freshness anchor.",
    });
  });

  it("reports Unknown for every Page when there is no Trunk history", async () => {
    // No repository at all: no trunk resolves, and nothing failed.
    const git = createFakeGit({});
    const lags = await computeWikiLag({
      placement: await open(git),
      pages: [{ key: "a", anchor: "eeee000", files: ["src/auth.ts"] }],
      git,
    });

    expect(lags.get("a")).toMatchObject({ kind: "unknown", cause: "no-trunk" });
  });
});

describe("why no number may be claimed, one cause at a time", () => {
  it("no-trunk: keeps its words when the clone simply has no trunk", async () => {
    await rm(join(wikiDir, "policy.json"));
    const { lag, measured } = await lagOf(
      graphOf(history, { refs: { "refs/heads/trunk-x": history[0].sha } }),
      "eeee000",
    );

    expect(lag).toEqual({
      kind: "unknown",
      cause: "no-trunk",
      reason:
        "No Trunk history is available here — Lag is defined against committed trunk " +
        "commits, and this target has none CodeWiki can read.",
    });
    expect(measured).toMatchObject({ order: null, basis: null, failure: lag });
  });

  it("no-trunk: quotes a configuration error rather than calling it no trunk", async () => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "upstream");
    const { lag } = await lagOf(graphOf(), "eeee000");

    expect(lag).toMatchObject({ kind: "unknown", cause: "no-trunk" });
    expect(lag.kind === "unknown" && lag.reason).toBe(
      "No Trunk history is available here, because the trunk cannot be resolved. " +
        `${TRUNK_REMOTE_ENV} names the remote "upstream", but this clone has no ` +
        `refs/remotes/upstream/main. Fetch that remote, or unset ${TRUNK_REMOTE_ENV}.`,
    );
  });

  it("git-too-old: walks nothing on a git below the --diff-merges floor, or of unknown version", async () => {
    const old = createFakeGit({ graph: graphOf(history, { gitVersion: "git version 2.30.1.windows.1" }) });
    const walks = vi.spyOn(old, "firstParentHistory");
    const measured = await measureWikiLag({
      placement: await open(old),
      pages: [{ key: "page", anchor: "eeee000", files: ["src/auth.ts"] }],
      git: old,
    });

    expect(measured.lag.get("page")).toEqual({
      kind: "unknown",
      cause: "git-too-old",
      reason: "Counting Lag needs git 2.31.0 or newer, and this git is 2.30.1.",
    });
    expect(walks).not.toHaveBeenCalled();

    const { lag } = await lagOf(graphOf(history, { gitVersion: undefined }), "eeee000");
    expect(lag).toMatchObject({
      cause: "git-too-old",
      reason: "Counting Lag needs git 2.31.0 or newer, and this git's version could not be read.",
    });
  });

  it("history-unreadable: walks nothing in a treeless clone, but counts in a blobless one", async () => {
    const treeless = createFakeGit({ graph: graphOf(history, { partialFilters: ["tree:0"] }) });
    const walks = vi.spyOn(treeless, "firstParentHistory");
    const measured = await measureWikiLag({
      placement: await open(treeless),
      pages: [{ key: "page", anchor: "eeee000", files: ["src/auth.ts"] }],
      git: treeless,
    });

    expect(measured.lag.get("page")).toMatchObject({ kind: "unknown", cause: "history-unreadable" });
    expect(measured.failure?.reason).toContain("(filter: tree:0)");
    expect(measured.failure?.reason).toContain("Re-clone blobless (--filter=blob:none) or full");
    expect(walks).not.toHaveBeenCalled();

    const { lag } = await lagOf(graphOf(history, { partialFilters: ["blob:none"] }), "eeee000");
    expect(lag).toMatchObject({ kind: "known", commits: 2 });
  });

  it("git-timed-out: says which walk timed out, and tells a timed-out tips read apart from no trunk", async () => {
    const walk = await lagOf(graphOf(history, { timeouts: ["firstParentHistory"] }), "eeee000");
    expect(walk.lag).toEqual({
      kind: "unknown",
      cause: "git-timed-out",
      reason: `Git timed out reading the Trunk history on main@${sha("aaaa").slice(0, 12)}, so no Lag can be counted this time. Retry, or raise CODEWIKI_GIT_HISTORY_TIMEOUT_MS.`,
    });

    const tips = await lagOf(graphOf(history, { timeouts: ["refTips"] }), "eeee000");
    expect(tips.lag).toEqual({
      kind: "unknown",
      cause: "git-timed-out",
      reason: "Git timed out reading the Trunk, so no Lag can be counted this time. Retry, or raise CODEWIKI_GIT_HISTORY_TIMEOUT_MS.",
    });
  });

  it("reads past a Tracking ref git could not settle, and never calls it no trunk", async () => {
    // With local main to fall back on, a read degrades onto its line as it
    // always has; only a stamp refuses (I2).
    const degraded = await lagOf(graphOf(history, { timeouts: ["trackingRef"] }), "eeee000");
    expect(degraded.lag).toMatchObject({ kind: "known", commits: 2 });

    // With nothing else, the declared trunk is unresolved for a timeout, not
    // for a policy to correct.
    const onlyTracking = graphOf(history, {
      refs: { "refs/remotes/origin/main": history[0].sha },
      timeouts: ["trackingRef"],
    });
    const unsettled = await lagOf(onlyTracking, "eeee000");
    expect(unsettled.lag).toEqual({
      kind: "unknown",
      cause: "git-timed-out",
      reason: "Git timed out reading the Trunk, so no Lag can be counted this time. Retry, or raise CODEWIKI_GIT_HISTORY_TIMEOUT_MS.",
    });
  });

  it("names a failed read of the clone's filters as that failure, never a partial clone to re-clone", async () => {
    const timedOut = createFakeGit({ graph: graphOf(history, { timeouts: ["partialCloneFilters"] }) });
    const walks = vi.spyOn(timedOut, "firstParentHistory");
    const timed = await measureWikiLag({
      placement: await open(timedOut),
      pages: [{ key: "page", anchor: "eeee000", files: ["src/auth.ts"] }],
      git: timedOut,
    });

    expect(timed.lag.get("page")).toEqual({
      kind: "unknown",
      cause: "git-timed-out",
      reason: "Git timed out reading the Trunk, so no Lag can be counted this time. Retry, or raise CODEWIKI_GIT_HISTORY_TIMEOUT_MS.",
    });
    // The walk stays closed: an unlisted filter may be a treeless one.
    expect(walks).not.toHaveBeenCalled();

    const fake = createFakeGit({ graph: graphOf() });
    const failing: GitPort = {
      ...fake,
      partialCloneFilters: async () => ({ ok: false, cause: "git-failed" }),
    };
    const failed = await measureWikiLag({
      placement: await open(failing),
      pages: [{ key: "page", anchor: "eeee000", files: ["src/auth.ts"] }],
      git: failing,
    });
    expect(failed.lag.get("page")).toEqual({
      kind: "unknown",
      cause: "failed",
      reason: "Lag could not be computed for this Page.",
    });
  });

  it("failed: a tips read git could not answer is a failure, never a clone without a trunk", async () => {
    const fake = createFakeGit({ graph: graphOf() });
    const git: GitPort = { ...fake, refTips: async () => ({ ok: false, cause: "git-failed" }) };
    const measured = await measureWikiLag({
      placement: await open(git),
      pages: [{ key: "page", anchor: "eeee000", files: ["src/auth.ts"] }],
      git,
    });

    expect(measured).toMatchObject({ order: null, basis: null });
    expect(measured.lag.get("page")).toEqual({
      kind: "unknown",
      cause: "failed",
      reason: "Lag could not be computed for this Page.",
    });
  });

  it("failed: a walk git could not answer is a failure, never a clone without a trunk", async () => {
    const fake = createFakeGit({ graph: graphOf() });
    const git: GitPort = {
      ...fake,
      firstParentHistory: async () => ({ ok: false, cause: "git-failed" }),
    };
    const measured = await measureWikiLag({
      placement: await open(git),
      pages: [{ key: "page", anchor: "eeee000", files: ["src/auth.ts"] }],
      git,
    });

    expect(measured.lag.get("page")).toEqual({
      kind: "unknown",
      cause: "failed",
      reason: `Git could not read the Trunk history on main@${sha("aaaa").slice(0, 12)}, so no Lag can be counted.`,
    });
  });

  it("fetch-full-history: an anchor past a shallow clone's boundary", async () => {
    // Cloned at depth 3: dddd and eeee were never fetched.
    const shallow = graphOf(history.slice(0, 3), { shallow: { boundary: [sha("cccc")] } });
    const { lag } = await lagOf(shallow, "eeee000");

    expect(lag).toEqual({
      kind: "unknown",
      cause: "fetch-full-history",
      reason:
        "Anchor eeee000 cannot be placed in this shallow clone. Fetch full history " +
        "(git fetch --unshallow) in the code repository before trusting a Lag number.",
    });
    // One inside the boundary still counts.
    expect((await lagOf(shallow, "bbbb000")).lag).toMatchObject({ kind: "known", commits: 1 });
  });

  it("checkout-behind: an anchor newer than HEAD on the line a diverged local basis lacks", async () => {
    // main diverged from origin/main: one unpushed commit here, two fetched there.
    const unpushed = { sha: sha("1111"), committedAt: T0 + 21 * DAY, files: ["src/auth.ts"] };
    const fetched = [
      { sha: sha("2222"), committedAt: T0 + 23 * DAY, files: ["src/auth.ts"] },
      { sha: sha("2221"), committedAt: T0 + 22 * DAY, files: ["src/auth.ts"] },
    ];
    const diverged = graphOf(history, {
      commits: [...chain(history), ...chain([unpushed], history[0].sha), ...chain(fetched, history[0].sha)],
      refs: { "refs/heads/main": unpushed.sha, "refs/remotes/origin/main": fetched[0].sha },
      head: unpushed.sha,
    });
    const behind = await lagOf(diverged, "2222000");

    expect(behind.measured.basis).toMatchObject({ kind: "local", ref: "main", unpushed: 1 });
    expect(behind.lag).toEqual({
      kind: "unknown",
      cause: "checkout-behind",
      reason:
        `Anchor 2222000 is newer than this checkout and not on main@${sha("1111").slice(0, 12)}'s ` +
        "first-parent history. Pull main in the code repository before trusting a Lag number.",
    });
    // An anchor both lines share is counted on the basis line.
    expect((await lagOf(diverged, "cccc000")).lag).toMatchObject({ kind: "known", commits: 2 });
  });

  it("counts an anchor newer than HEAD that is on the basis line: Lag does not depend on HEAD", async () => {
    // A feature branch forked at cccc; origin/main moved on to aaaa.
    const feature = { sha: sha("f1f1"), committedAt: T0 + 12 * DAY, files: ["src/auth.ts"] };
    const { lag, measured } = await lagOf(
      graphOf(history, {
        commits: [...chain(history), ...chain([feature], sha("cccc"))],
        refs: { "refs/remotes/origin/main": history[0].sha, "refs/heads/feature": feature.sha },
        head: feature.sha,
      }),
      "bbbb000",
    );

    expect(measured.basis).toMatchObject({ kind: "tracking", ref: "origin/main" });
    expect(lag).toMatchObject({ kind: "known", commits: 1 });
  });
});

describe("which tip the numbers were measured at", () => {
  it("returns the exact order the projection used, on the placement's basis", async () => {
    const git = createFakeGit({ graph: graphOf() });
    const placement = await open(git);
    const measured = await measureWikiLag({
      placement,
      pages: [{ key: "a", anchor: "eeee000", files: ["src/auth.ts"] }],
      git,
    });

    expect(measured.order?.trunk).toBe("main");
    expect(measured.order?.tip).toBe(history[0].sha);
    expect(measured.order?.basis).toBe(placement.facts.basis);
    expect(measured.basis).toBe(placement.facts.basis);
    expect(measured.failure).toBeNull();
    expect(measured.lag.get("a")).toMatchObject({ kind: "known", commits: 2 });
  });

  it("returns no order, and Unknown Lag, when there is no Trunk history", async () => {
    const git = createFakeGit({});
    const measured = await measureWikiLag({
      placement: await open(git),
      pages: [{ key: "a", anchor: "eeee000", files: ["src/auth.ts"] }],
      git,
    });

    expect(measured.order).toBeNull();
    expect(measured.lag.get("a")).toMatchObject({ kind: "unknown", cause: "no-trunk" });
  });

  it("names the basis with the clone's Tracking ref, each side pinned to the tip placement read", async () => {
    // A stale local main two commits behind upstream/main: the basis is the
    // Tracking ref, and the comparison is the local trunk's, not the basis tip's.
    const port = createFakeGit({
      graph: graphOf(history, {
        refs: { "refs/heads/main": sha("cccc"), "refs/remotes/upstream/main": history[0].sha },
        head: sha("cccc"),
        upstream: "upstream/main",
      }),
      trunk: { fetchedAt: T0 + 19 * DAY },
    });
    const compare = vi.spyOn(port, "compareWithTrackingRef");
    const placement = await open(port);
    const measured = await measureWikiLag({ placement, pages: [], git: port });

    const basis = await readTrunkBasis(placement, measured.order, { git: port, now: () => T0 + 21 * DAY });

    expect(basis).toEqual({
      trunk: "main",
      ref: "upstream/main",
      label: `upstream/main@${sha("aaaa").slice(0, 12)}`,
      tip: history[0].sha,
      tipAt: history[0].committedAt,
      measuredAt: T0 + 21 * DAY,
      unpushed: null,
      local: { tip: sha("cccc") },
      tracking: {
        trackingRef: "upstream/main",
        trackingOnly: 2,
        localOnly: 0,
        fetchedAt: T0 + 19 * DAY,
      },
      facts: [],
      identityError: null,
    });
    expect(compare).toHaveBeenLastCalledWith(cwd, "main", {
      localSha: sha("cccc"),
      trackingSha: history[0].sha,
    });
    expect(await readTrunkBasis(placement, null, { git: port })).toBeNull();
  });

  it("reads a basis with no local trunk, and says so instead of comparing", async () => {
    const port = createFakeGit({
      graph: graphOf(history, { refs: { "refs/remotes/origin/main": history[0].sha } }),
    });
    const compare = vi.spyOn(port, "compareWithTrackingRef");
    const placement = await open(port);
    const measured = await measureWikiLag({
      placement,
      pages: [{ key: "a", anchor: "eeee000", files: ["src/auth.ts"] }],
      git: port,
    });

    expect(measured.lag.get("a")).toMatchObject({ kind: "known", commits: 2 });
    const basis = await readTrunkBasis(placement, measured.order, { git: port, now: () => T0 });
    expect(basis).toMatchObject({
      ref: "origin/main",
      label: `origin/main@${sha("aaaa").slice(0, 12)}`,
      local: null,
      tracking: null,
      facts: ["no local main"],
    });
    expect(compare).not.toHaveBeenCalled();
  });
});

describe("what may and may not be cached", () => {
  it("reuses the parsed history while the basis tip stands still", async () => {
    const port = createFakeGit({ graph: graphOf() });
    const reads = vi.spyOn(port, "firstParentHistory");

    await orderOn(port);
    const before = reads.mock.calls.length;
    await orderOn(port);

    // A second placement reads the same tip; the walk itself is not re-read.
    expect(before).toBe(1);
    expect(reads.mock.calls.length - before).toBe(0);
  });

  it("walks exactly as deep as the deepest anchor placement put on the basis line", async () => {
    const long: TrunkCommit[] = Array.from({ length: 700 }, (_, i) => ({
      sha: `${i.toString(16).padStart(4, "0")}${"0".repeat(36)}`,
      committedAt: T0 + (700 - i) * DAY,
      files: ["src/auth.ts"],
    }));
    const port = createFakeGit({ graph: graphOf(long) });
    const reads = vi.spyOn(port, "firstParentHistory");

    const built = await orderOn(port, [long[550].sha.slice(0, 7)]);

    // One walk, bounded by the anchor's own depth plus slack: no retry.
    expect(reads).toHaveBeenCalledTimes(1);
    expect(reads.mock.calls[0][1]).toEqual({ tip: long[0].sha, limit: 600 });
    expect(built.commits).toHaveLength(600);
  });

  it("walks deeper for an anchor placed off the line, so its words hedge only where they always did", async () => {
    // 600 first-parent commits: past the first walk, within the second. A
    // commit off the line (a feature branch forked at 300) and one the clone
    // lacks are both off-line on any walk, and neither may read "within the
    // commits read" once a walk has reached the root.
    const long: TrunkCommit[] = Array.from({ length: 600 }, (_, i) => ({
      sha: `${i.toString(16).padStart(4, "0")}${"0".repeat(36)}`,
      committedAt: T0 + (600 - i) * DAY,
      files: ["src/auth.ts"],
    }));
    const branch = { sha: sha("fea7"), committedAt: T0 + 301 * DAY, files: ["src/auth.ts"] };
    const workTree = await wikiRepositoryTree();
    const port = createFakeGit({
      graph: graphOf(long, {
        commits: [...chain(long), ...chain([branch], long[300].sha)],
        refs: { "refs/heads/main": long[0].sha, "refs/heads/feature": branch.sha },
        workTree,
      }),
    });
    const reads = vi.spyOn(port, "firstParentHistory");
    const placement = await openAt(port, workTree.toplevel);
    expect(Object.fromEntries(await placement.place(["fea7000", "f00dfeed"]))).toEqual({
      fea7000: { class: "off-line", full: branch.sha },
      f00dfeed: { class: "absent", proof: "wiki-repository" },
    });

    const measured = await measureWikiLag({
      placement,
      pages: [
        { key: "branch", anchor: "fea7000", files: ["src/auth.ts"] },
        { key: "absent", anchor: "f00dfeed", files: ["src/auth.ts"] },
      ],
      git: port,
    });

    expect(reads.mock.calls.map(([, opts]) => opts.limit)).toEqual([500, 2000]);
    expect(measured.order?.truncated).toBe(false);
    expect(measured.lag.get("branch")).toEqual({
      kind: "unknown",
      cause: "off-line",
      reason:
        "Anchor fea7000 is not on main's first-parent history. " +
        "Revalidate or regenerate on main before trusting a Lag number.",
    });
    // Absent from a wiki repository's clone: its own words, which hedge on
    // no walk depth.
    expect(measured.lag.get("absent")).toEqual(
      lagUnknown("fetch-first", { anchor: "f00dfeed", trunk: "main" }),
    );
  });

  it("hedges an off-line anchor's words only past the third walk, as it always has", async () => {
    const long: TrunkCommit[] = Array.from({ length: 8_100 }, (_, i) => ({
      sha: `${i.toString(16).padStart(4, "0")}${"0".repeat(36)}`,
      committedAt: T0 + (8_100 - i) * DAY,
      files: ["src/auth.ts"],
    }));
    // In-repo, so the absent anchor is proven off-trunk and reads off-line.
    // Real-pathed, as git prints a top level.
    const toplevel = await realpath(cwd);
    const port = createFakeGit({ graph: graphOf(long, { workTree: { toplevel } }) });
    const reads = vi.spyOn(port, "firstParentHistory");
    const placement = await openEvidencePlacement(
      { cwd: toplevel, wikiDir: join(toplevel, ".codewiki") },
      { git: port },
    );
    expect(placement.facts.shape).toMatchObject({ kind: "in-repo" });

    const measured = await measureWikiLag({
      placement,
      pages: [{ key: "page", anchor: "f00dfeed", files: ["src/auth.ts"] }],
      git: port,
    });

    expect(reads.mock.calls.map(([, opts]) => opts.limit)).toEqual([500, 2000, 8000]);
    expect(measured.lag.get("page")).toEqual({
      kind: "unknown",
      cause: "off-line",
      reason:
        "Anchor f00dfeed is not on main's first-parent history within the commits read. " +
        "Revalidate or regenerate on main before trusting a Lag number.",
    });
  });

  it("answers a shallower walk from the deepest one read at the same tip", async () => {
    // An anchor 550 deep forces a 600-commit walk. The one-Page read after it
    // (a get_page) must not re-walk the shallower 500.
    const long: TrunkCommit[] = Array.from({ length: 700 }, (_, i) => ({
      sha: `${i.toString(16).padStart(4, "0")}${"0".repeat(36)}`,
      committedAt: T0 + (700 - i) * DAY,
      files: ["src/auth.ts"],
    }));
    const port = createFakeGit({ graph: graphOf(long) });
    const reads = vi.spyOn(port, "firstParentHistory");

    await orderOn(port, [long[550].sha.slice(0, 7)]);
    const before = reads.mock.calls.length;
    const shallow = await orderOn(port, [long[10].sha.slice(0, 7)]);

    expect(reads.mock.calls.length - before).toBe(0);
    // Sliced to the bound this build asked for, so truncation still reads true.
    expect(shallow.commits).toHaveLength(500);
    expect(shallow.truncated).toBe(true);
  });

  it("shares one walk between concurrent reads at the same tip", async () => {
    const port = createFakeGit({ graph: graphOf() });
    const reads = vi.spyOn(port, "firstParentHistory");
    const [first, second] = await Promise.all([open(port), open(port)]);

    await Promise.all([
      buildTrunkOrder({ placement: first, anchors: ["eeee000"], git: port }),
      buildTrunkOrder({ placement: second, anchors: ["cccc000"], git: port }),
    ]);

    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("walks again once the basis tip moves", async () => {
    const fixture = graphOf();
    const port = createFakeGit({ graph: fixture });
    const reads = vi.spyOn(port, "firstParentHistory");
    await orderOn(port);

    const next = { sha: sha("9999"), committedAt: T0 + 30 * DAY, files: ["src/auth.ts"] };
    fixture.commits.push({ ...next, parents: [history[0].sha] });
    fixture.refs["refs/heads/main"] = next.sha;
    fixture.head = next.sha;
    const moved = await orderOn(port);

    expect(reads).toHaveBeenCalledTimes(2);
    expect(moved.tip).toBe(next.sha);
    expect(projectPageLag(moved, { anchor: "eeee000", files: ["src/auth.ts"] })).toMatchObject({
      kind: "known",
      commits: 3,
    });
  });

  it("walks again once the shallow boundary deepens, though the tip has not moved", async () => {
    // Every commit is held, but git reads cccc as parentless while it is on
    // the boundary: the depth-3 clone before `git fetch --deepen`.
    const fixture = graphOf(history, { shallow: { boundary: [sha("cccc")] } });
    const port = createFakeGit({ graph: fixture });
    const reads = vi.spyOn(port, "firstParentHistory");

    const before = await orderOn(port, ["bbbb000"]);
    expect(before.commits.map((commit) => commit.sha)).toEqual(history.slice(0, 3).map((c) => c.sha));

    fixture.shallow = { boundary: [] };
    const after = await orderOn(port, ["bbbb000"]);

    expect(reads).toHaveBeenCalledTimes(2);
    expect(after.tip).toBe(before.tip);
    expect(after.commits).toHaveLength(history.length);
  });

  it("walks the tip placement read, though the ref moves between the probe and the walk", async () => {
    const fixture = graphOf();
    const port = createFakeGit({ graph: fixture });
    const reads = vi.spyOn(port, "firstParentHistory");
    const placement = await open(port);

    // A commit lands on main after placement read the tips, before Lag walks.
    const landed = { sha: sha("9999"), committedAt: T0 + 30 * DAY, files: ["src/auth.ts"] };
    fixture.commits.push({ ...landed, parents: [history[0].sha] });
    fixture.refs["refs/heads/main"] = landed.sha;
    fixture.head = landed.sha;

    const measured = await measureWikiLag({
      placement,
      pages: [{ key: "a", anchor: "eeee000", files: ["src/auth.ts"] }],
      git: port,
    });
    const basis = await readTrunkBasis(placement, measured.order, { git: port, now: () => T0 });

    expect(reads.mock.calls.map(([, opts]) => opts.tip)).toEqual([history[0].sha]);
    expect(measured.order?.tip).toBe(history[0].sha);
    expect(measured.order?.commits[0].sha).toBe(history[0].sha);
    // The figures, the basis and its label all name the tip the Lag was counted at.
    expect(measured.lag.get("a")).toMatchObject({ kind: "known", commits: 2 });
    expect(basis).toMatchObject({ tip: history[0].sha, label: `main@${sha("aaaa").slice(0, 12)}` });
  });

  it("does not cache a Page's Lag across a Revalidation that moved its anchor", async () => {
    // The forbidden cache in ADR-0041: the code sha stands still while
    // Revalidation advances the anchor, so a tip-keyed Lag cache would return
    // the old number with full confidence.
    const port = createFakeGit({ graph: graphOf() });
    const placement = await open(port);
    const page = { key: "auth", files: ["src/auth.ts"] };

    const before = await computeWikiLag({
      placement,
      git: port,
      pages: [{ ...page, anchor: "eeee000" }],
    });
    const after = await computeWikiLag({
      placement,
      git: port,
      pages: [{ ...page, anchor: "cccc000" }],
    });

    expect(before.get("auth")).toMatchObject({ commits: 2 });
    expect(after.get("auth")).toMatchObject({ commits: 1 });
  });
});
