import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import { createFakeGit, type FakeCommitGraph, type FakeGraphCommit } from "@/test/fake-git";
import {
  _resetPlacementMemoForTests,
  openEvidencePlacement,
  sweepCacheBasisKey,
  UNREADABLE_FILTERS,
  type EvidencePlacement,
} from "./evidence-placement";
import { fixedPlacement } from "@/test/fixed-placement";
import type { Placement } from "./placement-summary";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { scratchDir } from "@/test/scratch-dir";

/**
 * A full sha whose every 7-character prefix is unique among these fixtures:
 * the two-digit seed repeated.
 */
const c = (seed: number): string => seed.toString(16).padStart(2, "0").repeat(20);

const r = c(0x11);
const m1 = c(0x12);
const s1 = c(0x13);
const m2 = c(0x14); // merges s1
const m3 = c(0x15);
const m4 = c(0x16);
const f1 = c(0x21);
const f2 = c(0x22);
const orphan = c(0x31);
const unreachable = c(0x41);
const stranger = c(0x51); // not held at all

/**
 *   r ─ m1 ─ m2 ─ m3 ─ m4        origin/main = m4
 *    \      /                     main        = m2 (stale)
 *     s1 ──┘   (merged, off the first-parent line)
 *   m1 ─ f1 ─ f2                  feature = f2, checked out
 *   m4 ─ orphan                   reflog only
 *   m1 ─ unreachable              held, reached by nothing
 */
function graph(overrides: Partial<FakeCommitGraph> = {}): FakeCommitGraph {
  const commits: FakeGraphCommit[] = [
    { sha: r },
    { sha: m1, parents: [r] },
    { sha: s1, parents: [r] },
    { sha: m2, parents: [m1, s1] },
    { sha: m3, parents: [m2] },
    { sha: m4, parents: [m3] },
    { sha: f1, parents: [m1] },
    { sha: f2, parents: [f1] },
    { sha: orphan, parents: [m4] },
    { sha: unreachable, parents: [m1] },
  ];
  return {
    commits,
    refs: {
      "refs/heads/main": m2,
      "refs/heads/feature": f2,
      "refs/remotes/origin/main": m4,
    },
    head: f2,
    reflogOnly: [orphan],
    gitVersion: "git version 2.45.0",
    ...overrides,
  };
}

/** Records every argument a port call received, so a test can prove a value never reached git. */
function recording(port: GitPort): { port: GitPort; args: string[]; calls: string[] } {
  const args: string[] = [];
  const calls: string[] = [];
  const wrapped = new Proxy(port, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name);
      if (typeof member !== "function") return member;
      return (...callArgs: unknown[]) => {
        calls.push(String(name));
        for (const arg of callArgs.flat()) if (typeof arg === "string") args.push(arg);
        return (member as (...a: unknown[]) => unknown).apply(wrapped, callArgs);
      };
    },
  });
  return { port: wrapped, args, calls };
}

let scratch: string;
let target: WikiTarget;

beforeAll(async () => {
  // Real directories, so the deployment shape's filesystem half has something
  // to resolve; git's half is the fake's work tree.
  scratch = await scratchDir("codewiki-placement-");
  target = { cwd: scratch, wikiDir: join(scratch, ".codewiki") };
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  _resetPlacementMemoForTests();
  vi.stubEnv(TRUNK_REMOTE_ENV, "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function open(fixture: FakeCommitGraph, port?: GitPort): Promise<EvidencePlacement> {
  return openEvidencePlacement(target, { git: port ?? createFakeGit({ graph: fixture }) });
}

async function classes(
  placement: EvidencePlacement,
  values: readonly string[],
  against?: string,
): Promise<Record<string, Placement>> {
  const placed = await placement.place(values, against ? { against } : undefined);
  return Object.fromEntries(values.map((value) => [value, placed.get(value)!]));
}

describe("openEvidencePlacement over a commit graph", () => {
  it("reads both tips and ignore status while the index is pending, with the gitlink still decisive", async () => {
    const fixture = graph({ workTree: { toplevel: scratch, gitlinks: [".codewiki"] } });
    const git = createFakeGit({ graph: fixture });
    const pending = Promise.withResolvers<void>();
    const list = git.gitlinksAmong;
    const links = vi.spyOn(git, "gitlinksAmong").mockImplementation(async (cwd, paths) => {
      await pending.promise;
      return list(cwd, paths);
    });
    const ignored = vi.spyOn(git, "isIgnored").mockResolvedValue({ ok: false, cause: "git-failed" });
    const tips = vi.spyOn(git, "refTips");
    const reading = open(fixture, git);
    try {
      await vi.waitFor(() => {
        expect(links).toHaveBeenCalledOnce();
        expect(ignored).toHaveBeenCalledOnce();
        expect(tips).toHaveBeenCalledWith(scratch, ["refs/heads/main", "refs/remotes/origin/main"]);
      });
    } finally {
      pending.resolve();
    }
    const { facts } = await reading;
    expect(tips).toHaveBeenCalledOnce();
    expect(facts.shape).toEqual({ kind: "wiki-repository", why: "gitlink", gitlinkRel: ".codewiki" });
    expect(facts.tracking?.tip).toBe(m4);
    expect(facts.local?.tip).toBe(m2);
  });

  it("places a value in each class", async () => {
    const placement = await open(
      graph({ workTree: { toplevel: scratch } }),
    );
    expect(placement.facts.shape).toEqual({ kind: "in-repo", toplevel: expect.any(String), wikiRel: ".codewiki" });

    const placed = await classes(placement, [
      r,
      m1.slice(0, 7),
      m3,
      m4.toUpperCase(),
      s1,
      f1,
      orphan,
      unreachable,
      stranger,
      "not-a-sha",
      "abc",
    ]);

    expect(placed).toEqual({
      [r]: { class: "line", full: r, line: "tracking" },
      [m1.slice(0, 7)]: { class: "line", full: m1, line: "tracking" },
      [m3]: { class: "newer", full: m3, line: "tracking" },
      [m4.toUpperCase()]: { class: "newer", full: m4, line: "tracking" },
      // Merged in, yet at no first-parent position: compared, as today.
      [s1]: { class: "off-line", full: s1 },
      [f1]: { class: "off-line", full: f1 },
      [orphan]: { class: "off-line", full: orphan },
      // Held but reached by nothing is not "in clone".
      [unreachable]: { class: "absent", proof: "in-repo" },
      [stranger]: { class: "absent", proof: "in-repo" },
      "not-a-sha": { class: "unknown", cause: "malformed" },
      abc: { class: "unknown", cause: "malformed" },
    });
  });

  it("proves nothing by an absence the shape cannot place off-trunk, and says which shape it was", async () => {
    // No work tree in the fake: git cannot say where the wiki dir belongs.
    // Such an absence proves nothing either, but no confirmation is taken
    // there, so it is told apart from a wiki repository's.
    const unknownShape = await open(graph());
    expect(unknownShape.facts.shape.kind).toBe("unknown");
    expect(await classes(unknownShape, [stranger])).toEqual({
      [stranger]: { class: "absent", proof: "undecided" },
    });

    const ignored = await open(
      graph({ workTree: { toplevel: scratch, ignored: [".codewiki/"] } }),
    );
    expect(ignored.facts.shape).toEqual({ kind: "wiki-repository", why: "ignored" });
    expect(await classes(ignored, [stranger])).toEqual({
      [stranger]: { class: "absent", proof: "wiki-repository" },
    });
  });

  it("compares indices when X is on the value's line, and asks merge-base only otherwise", async () => {
    // Detached at m3, on origin's line: every line value is decided by position.
    const onLine = await open(graph({ head: m3 }));
    expect(await classes(onLine, [r, m2, m3, m4])).toEqual({
      [r]: { class: "line", full: r, line: "tracking" },
      [m2]: { class: "line", full: m2, line: "tracking" },
      [m3]: { class: "line", full: m3, line: "tracking" },
      [m4]: { class: "newer", full: m4, line: "tracking" },
    });
    expect(onLine.cost.ancestorChecks).toBe(0);
    expect(onLine.cost.mergeBases).toBe(0);

    // On the feature branch, forked at m1: one merge base on origin's line
    // decides every value there by position, then none at all for the same
    // question from the next open.
    const feature = await open(graph());
    expect(await classes(feature, [r, m1, m1.slice(0, 9), m4])).toEqual({
      [r]: { class: "line", full: r, line: "tracking" },
      [m1]: { class: "line", full: m1, line: "tracking" },
      [m1.slice(0, 9)]: { class: "line", full: m1, line: "tracking" },
      [m4]: { class: "newer", full: m4, line: "tracking" },
    });
    expect(feature.cost.mergeBases).toBe(1);
    expect(feature.cost.ancestorChecks).toBe(0);
    const again = await open(graph());
    await again.place([r, m1, m4]);
    expect(again.cost.mergeBases).toBe(0);
    expect(again.cost.lineWalks).toBe(0);
  });

  it("asks per value only when the merge base fixes no position on the line", async () => {
    // g1 branches from s1, which m2 merged: the merge base is s1, on neither
    // first-parent line, so it says nothing about where containment starts.
    const g1 = c(0x61);
    const offBase = await open(
      graph({
        commits: [...graph().commits, { sha: g1, parents: [s1] }],
        refs: { ...graph().refs, "refs/heads/g": g1 },
        head: g1,
      }),
    );
    expect(await classes(offBase, [r, m1, m4])).toEqual({
      [r]: { class: "line", full: r, line: "tracking" },
      [m1]: { class: "newer", full: m1, line: "tracking" },
      [m4]: { class: "newer", full: m4, line: "tracking" },
    });
    // One merge base per line r and m1 sit on, then one check per value.
    expect(offBase.cost.mergeBases).toBe(2);
    expect(offBase.cost.ancestorChecks).toBe(3);

    // A HEAD sharing no history with the trunk contains none of its line.
    const z1 = c(0x71);
    const z2 = c(0x72);
    const unrelated = await open(
      graph({
        commits: [...graph().commits, { sha: z1 }, { sha: z2, parents: [z1] }],
        refs: { ...graph().refs, "refs/heads/z": z2 },
        head: z2,
      }),
    );
    expect(await classes(unrelated, [r, m4])).toEqual({
      [r]: { class: "newer", full: r, line: "tracking" },
      [m4]: { class: "newer", full: m4, line: "tracking" },
    });
    expect(unrelated.cost.ancestorChecks).toBe(0);
  });

  it("keys containment on the shallow digest, so a clone deepened yet still shallow asks again", async () => {
    //   r ─ m1 ─ m2 ─ m3 ─ m4 = origin/main
    //         └ f1 ─ f2 = HEAD, f1 on the shallow boundary
    const fixture = graph({
      commits: [
        { sha: r },
        { sha: m1, parents: [r] },
        { sha: m2, parents: [m1] },
        { sha: m3, parents: [m2] },
        { sha: m4, parents: [m3] },
        { sha: f1, parents: [m1] },
        { sha: f2, parents: [f1] },
      ],
      refs: { "refs/heads/feature": f2, "refs/remotes/origin/main": m4 },
      head: f2,
      reflogOnly: [],
      shallow: { boundary: [f1] },
    });
    const fake = createFakeGit({ graph: fixture });

    // From HEAD, git stops at f1: m1 is on the line but past what it can see.
    const before = await openEvidencePlacement(target, { git: fake });
    expect(await classes(before, [m1])).toEqual({ [m1]: { class: "shallow" } });
    expect(before.cost.ancestorChecks).toBe(1);

    // `git fetch --deepen`: the boundary moves to r, the clone stays shallow.
    fixture.shallow = { boundary: [r] };
    const after = await openEvidencePlacement(target, { git: fake });
    expect(after.facts.shallow).toBe(true);
    expect(after.facts.shallowKey).not.toBe(before.facts.shallowKey);
    expect(await classes(after, [m1])).toEqual({
      [m1]: { class: "line", full: m1, line: "tracking" },
    });
    expect(after.cost.ancestorChecks).toBe(1);
  });

  it("places a write against its stamp rather than HEAD", async () => {
    const placement = await open(graph());
    expect(await classes(placement, [m3, m4], m3)).toEqual({
      [m3]: { class: "line", full: m3, line: "tracking" },
      [m4]: { class: "newer", full: m4, line: "tracking" },
    });
    // An abbreviated stamp is no commit to place against.
    expect(await classes(placement, [m3], m3.slice(0, 7))).toEqual({
      [m3]: { class: "unknown", cause: "no-head" },
    });
  });

  it("never reads 'not an ancestor' as newer in a shallow clone", async () => {
    //   m2 (boundary) ─ m3 ─ m4 = origin/main;  m2 ─ f1 = HEAD
    const shallow = graph({
      commits: [
        { sha: m2, parents: [m1, s1] },
        { sha: m3, parents: [m2] },
        { sha: m4, parents: [m3] },
        { sha: f1, parents: [m2] },
      ],
      refs: { "refs/heads/feature": f1, "refs/remotes/origin/main": m4 },
      head: f1,
      reflogOnly: [],
      shallow: { boundary: [m2] },
    });
    const placement = await open(shallow);
    expect(placement.facts.shallow).toBe(true);
    expect(await classes(placement, [m2, m4, m1])).toEqual({
      [m2]: { class: "line", full: m2, line: "tracking" },
      [m4]: { class: "shallow" },
      [m1]: { class: "shallow" },
    });
  });

  it("reports an ambiguous prefix without handing it to git", async () => {
    const a = `abcdef01${"0".repeat(32)}`;
    const b = `abcdef02${"0".repeat(32)}`;
    const spy = recording(
      createFakeGit({
        graph: {
          commits: [{ sha: a }, { sha: b, parents: [a] }, { sha: f1, parents: [a] }],
          refs: { "refs/remotes/origin/main": b, "refs/heads/feature": f1 },
          head: f1,
        },
      }),
    );
    const placement = await open(graph(), spy.port);

    expect(await classes(placement, ["abcdef0", a.slice(0, 8)])).toEqual({
      abcdef0: { class: "unknown", cause: "ambiguous" },
      [a.slice(0, 8)]: { class: "line", full: a, line: "tracking" },
    });
    expect(spy.args.filter((arg) => arg.startsWith("abcdef0") && arg.length < 40)).toEqual([]);
  });

  it("compares everything reachable when there is no Trunk basis, and calls nothing newer", async () => {
    // An undeclared trunk-x, no origin/HEAD: no trunk resolves.
    const placement = await openEvidencePlacement(target, {
      git: createFakeGit({
        graph: graph({
          refs: { "refs/heads/trunk-x": m4, "refs/heads/feature": f2 },
        }),
        trunk: { name: "trunk-x", originDefault: null },
      }),
    });
    expect(placement.facts.basis).toBeNull();
    expect(placement.facts.trunk).toBeNull();
    expect(placement.facts.configError).toContain("Cannot determine the trunk");
    // Nothing is misconfigured: Lag reads no-trunk in its long-standing words.
    expect(placement.facts.trunkNotFound).toBe(true);

    expect(await classes(placement, [r, m4, unreachable])).toEqual({
      // Still placed, so a hashless baseline still reaches git as today.
      [r]: { class: "off-line", full: r },
      [m4]: { class: "off-line", full: m4 },
      // No work tree in the fake, so the shape is undecided too.
      [unreachable]: { class: "absent", proof: "undecided" },
    });
    expect(placement.cost.lineWalks).toBe(0);
    expect(placement.cost.ancestorChecks).toBe(0);

    const shallow = await openEvidencePlacement(target, {
      git: createFakeGit({
        graph: graph({
          refs: { "refs/heads/trunk-x": m4, "refs/heads/feature": f2 },
          shallow: { boundary: [m3] },
        }),
        trunk: { name: "trunk-x", originDefault: null },
      }),
    });
    // m2 lies past the boundary from every ref: the clone cannot say.
    expect(await classes(shallow, [m3, m2])).toEqual({
      [m3]: { class: "off-line", full: m3 },
      [m2]: { class: "shallow" },
    });
  });

  it("walks a line again once the shallow boundary deepens, though the tip has not moved", async () => {
    const fixture = graph({
      refs: { "refs/remotes/origin/main": m4 },
      head: m4,
      shallow: { boundary: [m3] },
    });
    const fake = createFakeGit({ graph: fixture });

    const before = await openEvidencePlacement(target, { git: fake });
    expect(await classes(before, [m1])).toEqual({ [m1]: { class: "shallow" } });
    expect(before.cost.lineWalks).toBe(1);
    const same = await openEvidencePlacement(target, { git: fake });
    await same.place([m1]);
    expect(same.cost.lineWalks).toBe(0);

    fixture.shallow = { boundary: [] };
    const after = await openEvidencePlacement(target, { git: fake });
    expect(after.facts.shallowKey).not.toBe(before.facts.shallowKey);
    expect(await classes(after, [m1])).toEqual({
      [m1]: { class: "line", full: m1, line: "tracking" },
    });
    expect(after.cost.lineWalks).toBe(1);
  });

  it("gates historical reads by filter, and by version for blobs only", async () => {
    const history = async (partialFilters: string[] | undefined, gitVersion: string) => {
      const placement = await open(graph({ partialFilters, gitVersion }));
      return placement.facts.history;
    };
    for (const version of ["git version 2.39.2.windows.1", "git version 2.45.0"]) {
      expect(await history(undefined, version)).toEqual({ trees: true, blobs: true });
      expect(await history(["tree:0"], version)).toEqual({ trees: false, blobs: false });
      expect(await history([UNREADABLE_FILTERS], version)).toEqual({ trees: false, blobs: false });
      expect(await history(["unrecorded"], version)).toEqual({ trees: false, blobs: false });
      expect(await history(["blob:none", "tree:0"], version)).toEqual({ trees: false, blobs: false });
      expect(await history(["sparse:oid=abcd"], version)).toEqual({ trees: false, blobs: false });
    }
    expect(await history(["blob:none"], "git version 2.39.2.windows.1")).toEqual({
      trees: true,
      blobs: false,
    });
    // 2.44 still lacks the guard: GIT_NO_LAZY_FETCH shipped in 2.45.0.
    expect(await history(["blob:limit=1m"], "git version 2.44.0")).toEqual({
      trees: true,
      blobs: false,
    });
    expect(await history(["blob:none"], "git version 2.45.0")).toEqual({ trees: true, blobs: true });

    // Filters git could not list allow nothing, rather than read as a full
    // clone, and say why, so Lag can name the failure rather than a filter.
    const unreadable = await open(graph({ timeouts: ["partialCloneFilters"] }));
    expect(unreadable.facts.partialFilters).toEqual([UNREADABLE_FILTERS]);
    expect(unreadable.facts.filtersFailure).toBe("git-timed-out");
    expect(unreadable.facts.history).toEqual({ trees: false, blobs: false });
    expect((await open(graph({ partialFilters: ["tree:0"] }))).facts.filtersFailure).toBeNull();
  });

  describe("the Trunk basis", () => {
    const basisOf = async (refs: Record<string, string>, head = f2) =>
      (await open(graph({ refs: { "refs/heads/feature": f2, ...refs }, head }))).facts;

    it("is the Tracking ref when the local trunk is absent, equal or behind", async () => {
      const absent = await basisOf({ "refs/remotes/origin/main": m4 });
      expect(absent.local).toBeNull();
      expect(absent.basis).toEqual({
        trunk: "main",
        kind: "tracking",
        ref: "origin/main",
        fullRef: "refs/remotes/origin/main",
        tip: m4,
        unpushed: null,
        label: `origin/main@${m4.slice(0, 12)}`,
      });
      expect((await basisOf({ "refs/heads/main": m4, "refs/remotes/origin/main": m4 })).basis)
        .toMatchObject({ kind: "tracking", ref: "origin/main" });
      expect((await basisOf({ "refs/heads/main": m2, "refs/remotes/origin/main": m4 })).basis)
        .toMatchObject({ kind: "tracking", ref: "origin/main", tip: m4 });
    });

    it("is the local trunk, labelled with its unpushed count, when it is ahead or diverged", async () => {
      const ahead = await basisOf({ "refs/heads/main": m4, "refs/remotes/origin/main": m2 });
      expect(ahead.basis).toEqual({
        trunk: "main",
        kind: "local",
        ref: "main",
        fullRef: "refs/heads/main",
        tip: m4,
        unpushed: 2,
        label: `main@${m4.slice(0, 12)}`,
      });
      // origin/main at the side commit: each side holds commits the other lacks.
      const diverged = await basisOf({ "refs/heads/main": m3, "refs/remotes/origin/main": s1 });
      expect(diverged.basis).toMatchObject({ kind: "local", tip: m3, unpushed: 3 });
    });

    it("is the local trunk with no count when the clone has no Tracking ref", async () => {
      const local = await basisOf({ "refs/heads/main": m4 });
      expect(local.tracking).toBeNull();
      expect(local.basis).toMatchObject({ kind: "local", ref: "main", tip: m4, unpushed: null });
    });

    it("is absent, and a configuration error, when CODEWIKI_TRUNK_REMOTE names a remote the clone lacks", async () => {
      vi.stubEnv(TRUNK_REMOTE_ENV, "upstream");
      const facts = await basisOf({ "refs/heads/main": m4, "refs/remotes/origin/main": m4 });
      expect(facts.basis).toBeNull();
      expect(facts.trunk).toBeNull();
      expect(facts.configError).toContain(TRUNK_REMOTE_ENV);
      expect(facts.trunkNotFound).toBe(false);
    });

    it("gives each value's depth on the basis line, the bound a Lag walk reads to", async () => {
      // Local main diverged from origin/main at m2: the basis is local.
      const placement = await open(
        graph({ refs: { "refs/heads/main": m4, "refs/remotes/origin/main": s1 }, head: m4 }),
      );
      expect(placement.facts.basis?.kind).toBe("local");
      const depths = await placement.basisPositions([m4, m2, r, s1, f1, m1.slice(0, 7), stranger]);
      // Exact full shas on the basis line only: s1 is on the other line, f1 on
      // neither, an abbreviation is never matched, and a stranger is unknown.
      expect(Object.fromEntries(depths)).toEqual({ [m4]: 0, [m2]: 2, [r]: 4 });

      const trunkless = await open(graph({ refs: { "refs/heads/trunk-x": m4 } }));
      expect(await trunkless.basisPositions([m4])).toEqual(new Map());
      // The line memo would answer from the walk above: this open must walk.
      _resetPlacementMemoForTests();
      const unwalked = await open(graph({ timeouts: ["firstParentLine"] }));
      expect(await unwalked.basisPositions([m4])).toEqual(new Map());
    });

    it("places on both lines, preferring the basis line's name", async () => {
      const placement = await open(
        graph({ refs: { "refs/heads/main": m4, "refs/remotes/origin/main": m2 }, head: m4 }),
      );
      expect(placement.facts.basis?.kind).toBe("local");
      expect(await classes(placement, [m1, m4])).toEqual({
        [m1]: { class: "line", full: m1, line: "local" },
        [m4]: { class: "line", full: m4, line: "local" },
      });
      // origin's tip sits on the local line, so its line is that line's suffix.
      expect(placement.cost.lineWalks).toBe(1);
      expect(await placement.membership(m3)).toEqual({ ok: true, value: { tracking: false, local: true } });
      expect(await placement.membership(m1)).toEqual({ ok: true, value: { tracking: true, local: true } });
      expect(await placement.membership(s1)).toEqual({ ok: true, value: { tracking: false, local: false } });
      expect(await placement.membership(m1.slice(0, 7))).toEqual({ ok: false, cause: "git-failed" });
    });
  });

  describe("when git cannot answer", () => {
    it("reports a timed-out walk by cause, never as absent", async () => {
      const lineTimeout = await open(graph({ timeouts: ["firstParentLine"] }));
      expect(await classes(lineTimeout, [r, f1, stranger])).toEqual({
        [r]: { class: "unknown", cause: "git-timed-out" },
        [f1]: { class: "unknown", cause: "git-timed-out" },
        [stranger]: { class: "unknown", cause: "git-timed-out" },
      });
      expect(await lineTimeout.membership(r)).toEqual({ ok: false, cause: "git-timed-out" });

      // Each open below must ask git itself, not reuse the answer before it.
      _resetPlacementMemoForTests();

      const reachTimeout = await open(graph({ timeouts: ["reachableCommits"] }));
      expect(await classes(reachTimeout, [r, f1, stranger])).toEqual({
        [r]: { class: "line", full: r, line: "tracking" },
        [f1]: { class: "unknown", cause: "git-timed-out" },
        [stranger]: { class: "unknown", cause: "git-timed-out" },
      });

      _resetPlacementMemoForTests();
      // A merge base that timed out is not retried value by value.
      const mergeBaseTimeout = await open(graph({ timeouts: ["mergeBases"] }));
      expect(await classes(mergeBaseTimeout, [r, m4])).toEqual({
        [r]: { class: "unknown", cause: "git-timed-out" },
        [m4]: { class: "unknown", cause: "git-timed-out" },
      });
      expect(mergeBaseTimeout.cost.ancestorChecks).toBe(0);

      _resetPlacementMemoForTests();
      // A shallow clone asks per value, and a check that timed out says so.
      const ancestorTimeout = await open(
        graph({ timeouts: ["isAncestor"], shallow: { boundary: [r] } }),
      );
      expect(await classes(ancestorTimeout, [r])).toEqual({
        [r]: { class: "unknown", cause: "git-timed-out" },
      });

      const factsTimeout = await open(graph({ timeouts: ["repoFacts"] }));
      expect(await classes(factsTimeout, [r, "nope"])).toEqual({
        [r]: { class: "unknown", cause: "git-timed-out" },
        nope: { class: "unknown", cause: "malformed" },
      });
    });

    it("tells a failed read of the trunk tips apart from a trunk with none", async () => {
      // Without its tips placement cannot tell the lines apart, and "no line"
      // would read every stamp as off-line: a failure must say it failed.
      const tipsTimeout = await open(graph({ timeouts: ["refTips"] }));
      expect(tipsTimeout.facts.tipsFailure).toBe("git-timed-out");
      expect(tipsTimeout.facts.basis).toBeNull();
      expect(await classes(tipsTimeout, [r, f1, "nope"])).toEqual({
        [r]: { class: "unknown", cause: "git-timed-out" },
        [f1]: { class: "unknown", cause: "git-timed-out" },
        nope: { class: "unknown", cause: "malformed" },
      });
      expect(await tipsTimeout.membership(r)).toEqual({ ok: false, cause: "git-timed-out" });
      // A sweep over it is not deterministic, so it is never cached.
      expect(sweepCacheBasisKey(tipsTimeout.facts)).toBeNull();

      _resetPlacementMemoForTests();
      const answered = await open(graph());
      expect(answered.facts.tipsFailure).toBeNull();
      expect(answered.facts.trunkProbeFailure).toBeNull();
      expect(sweepCacheBasisKey(answered.facts)).not.toBeNull();
    });

    it("keeps a Tracking ref git could not settle apart from a clone with none", async () => {
      // The read degrades onto local main, as it always has, but the facts
      // say why the Tracking ref is missing, so a stamp can refuse (I2).
      const probeTimeout = await open(graph({ timeouts: ["trackingRef"] }));
      expect(probeTimeout.facts.tracking).toBeNull();
      expect(probeTimeout.facts.basis).toMatchObject({ kind: "local", ref: "main" });
      expect(probeTimeout.facts.trunkProbeFailure).toEqual({
        kind: "unanswered",
        cause: "git-timed-out",
      });
      expect(sweepCacheBasisKey(probeTimeout.facts)).toBeNull();

      // A ref the resolution saw but the tips read did not: pruned in between.
      _resetPlacementMemoForTests();
      const fake = createFakeGit({ graph: graph() });
      const pruned: GitPort = {
        ...fake,
        async refTips(cwd, refs) {
          const tips = await fake.refTips(cwd, refs);
          if (!tips.ok) return tips;
          const left = new Map(tips.value);
          left.delete("refs/remotes/origin/main");
          return { ok: true, value: left };
        },
      };
      const vanished = await open(graph(), pruned);
      expect(vanished.facts.tracking).toBeNull();
      expect(vanished.facts.trunkProbeFailure).toEqual({
        kind: "vanished",
        ref: "refs/remotes/origin/main",
      });
    });

    it("reads a missing HEAD as no commit to place against", async () => {
      const placement = await open(graph({ head: null }));
      expect(placement.facts.head).toBeNull();
      expect(await classes(placement, [m4, f1])).toEqual({
        [m4]: { class: "unknown", cause: "no-head" },
        [f1]: { class: "off-line", full: f1 },
      });
    });

    it("places a stamp before git sees it, and asks nothing against one the clone does not hold", async () => {
      // A stamp is a sha like any value: one the clone lacks, or holds with no
      // ref or reflog reaching it, would be read against the whole object
      // store, or fetched by a partial clone.
      const spy = recording(createFakeGit({ graph: graph() }));
      const placement = await open(graph(), spy.port);
      for (const stamp of [stranger, unreachable]) {
        expect(await classes(placement, [r, m4, f1], stamp)).toEqual({
          [r]: { class: "unknown", cause: "no-head" },
          [m4]: { class: "unknown", cause: "no-head" },
          // Reachability never depended on X.
          [f1]: { class: "off-line", full: f1 },
        });
      }
      expect(spy.args).not.toContain(stranger);
      expect(spy.args).not.toContain(unreachable);

      // A stamp only a reflog reaches is in the clone: it is placed against.
      expect(await classes(placement, [r, m4], orphan)).toEqual({
        [r]: { class: "line", full: r, line: "tracking" },
        [m4]: { class: "line", full: m4, line: "tracking" },
      });
      expect(spy.args).toContain(orphan);
    });

    it("walks the reachable set once for a write's stamp and its off-line values together", async () => {
      const write = await openEvidencePlacement(target, {
        git: createFakeGit({ graph: graph() }),
        mode: "write",
      });
      expect(await classes(write, [m4, f1], orphan)).toEqual({
        [m4]: { class: "line", full: m4, line: "tracking" },
        [f1]: { class: "off-line", full: f1 },
      });
      expect(write.cost.reachabilityWalks).toBe(1);

      // A reachable walk that fails leaves X unplaced, by its cause.
      const timedOut = await open(graph({ timeouts: ["reachableCommits"] }));
      expect(await classes(timedOut, [m4], orphan)).toEqual({
        [m4]: { class: "unknown", cause: "git-timed-out" },
      });
    });
  });

  it("walks the reachable set once per read, and again for every write", async () => {
    const read = await openEvidencePlacement(target, { git: createFakeGit({ graph: graph() }) });
    await read.place([f1]);
    await read.place([orphan]);
    expect(read.cost.reachabilityWalks).toBe(1);

    const write = await openEvidencePlacement(target, {
      git: createFakeGit({ graph: graph() }),
      mode: "write",
    });
    await write.place([f1]);
    await write.place([orphan]);
    expect(write.cost.reachabilityWalks).toBe(2);
    // No reachability walk at all when every value is on a line.
    const onLine = await open(graph());
    await onLine.place([r, m4]);
    expect(onLine.cost.reachabilityWalks).toBe(0);
  });

  it("counts every port call, and writes nothing, not even a detected trunk", async () => {
    // An existing wiki dir is where a persisting resolution would write
    // policy.json; a read must leave it exactly as it was.
    await mkdir(target.wikiDir);
    try {
      const spy = recording(createFakeGit({ graph: graph({ workTree: { toplevel: scratch } }) }));
      const placement = await open(graph(), spy.port);
      await placement.place([r, f1, stranger]);
      expect(placement.facts.trunk).toBe("main");
      expect(placement.cost.gitCalls).toBe(spy.calls.length);
      expect(placement.cost.ms).toBeGreaterThanOrEqual(0);
      expect(await readdir(target.wikiDir)).toEqual([]);
      expect(await readdir(scratch)).toEqual([".codewiki"]);
    } finally {
      await rm(target.wikiDir, { recursive: true, force: true });
    }
  });
});

/**
 * A wiki repository's recorded code identity, checked on open
 * after the shallow test. The wiki dir sits beside the code clone, outside its
 * work tree; `r` is the root of the trunk's first-parent line.
 */
describe("code.root", () => {
  let code: string;
  let wiki: string;

  beforeEach(async () => {
    code = await mkdtemp(join(scratch, "code-"));
    wiki = await mkdtemp(join(scratch, "wiki-"));
  });

  afterEach(async () => {
    await rm(code, { recursive: true, force: true });
    await rm(wiki, { recursive: true, force: true });
  });

  /** Open on the wiki repository, with `policy` in its policy.json (none when undefined). */
  async function openW(
    policy: unknown,
    fixture: FakeCommitGraph = graph(),
  ): Promise<{ placement: EvidencePlacement; args: string[]; calls: string[] }> {
    if (policy !== undefined) {
      await writeFile(join(wiki, "policy.json"), JSON.stringify(policy), "utf8");
    }
    const spy = recording(createFakeGit({ graph: { ...fixture, workTree: { toplevel: code } } }));
    const placement = await openEvidencePlacement({ cwd: code, wikiDir: wiki }, { git: spy.port });
    expect(placement.facts.shape).toEqual({ kind: "wiki-repository", why: "outside-work-tree" });
    return { placement, args: spy.args, calls: spy.calls };
  }

  it("is never read in the in-repo shape, whatever policy.json holds", async () => {
    const wikiDir = join(code, ".codewiki");
    await mkdir(wikiDir);
    await writeFile(join(wikiDir, "policy.json"), JSON.stringify({ code: { root: stranger } }), "utf8");
    const placement = await openEvidencePlacement(
      { cwd: code, wikiDir },
      { git: createFakeGit({ graph: graph({ workTree: { toplevel: code } }) }) },
    );

    expect(placement.facts.shape).toMatchObject({ kind: "in-repo" });
    expect(placement.facts.codeRoot).toEqual({ state: "n/a" });
    expect(placement.facts.identityError).toBeNull();
    expect(await classes(placement, [m4])).toEqual({ [m4]: { class: "newer", full: m4, line: "tracking" } });
  });

  it("offers the basis line's root for recording when none is recorded", async () => {
    const { placement } = await openW({ trunk: "main" });
    expect(placement.facts.codeRoot).toEqual({ state: "not-recorded", candidate: r });
    expect(placement.facts.identityError).toBeNull();

    _resetPlacementMemoForTests();
    // With no line to read, there is nothing to offer.
    const { placement: blind } = await openW({ trunk: "main" }, graph({ timeouts: ["refTips"] }));
    expect(blind.facts.codeRoot).toEqual({ state: "not-recorded", candidate: null });
  });

  it("cannot verify it in a shallow clone, recorded or not", async () => {
    const shallow = graph({ shallow: { boundary: [m2] } });
    const recorded = await openW({ trunk: "main", code: { root: r } }, shallow);
    expect(recorded.placement.facts.codeRoot).toEqual({ state: "unverifiable-shallow", value: r });
    expect(recorded.placement.facts.identityError).toBeNull();

    _resetPlacementMemoForTests();
    const unrecorded = await openW({ trunk: "main" }, shallow);
    expect(unrecorded.placement.facts.codeRoot).toEqual({ state: "unverifiable-shallow", value: null });
  });

  it("verifies the line's own root with no call beyond the line walk", async () => {
    const { placement, args, calls } = await openW({ trunk: "main", code: { root: r } });
    expect(placement.facts.codeRoot).toEqual({ state: "verified", value: r });
    expect(placement.facts.identityError).toBeNull();
    expect(args).not.toContain(r);
    expect(calls).not.toContain("reachableCommits");
  });

  it("verifies a value off the line through the reachable set and one ancestry check", async () => {
    // s1 is merged into the trunk through a second parent: in its history,
    // off its first-parent line.
    const { placement, args, calls } = await openW({ trunk: "main", code: { root: s1 } });
    expect(placement.facts.codeRoot).toEqual({ state: "verified", value: s1 });
    expect(calls).toContain("reachableCommits");
    expect(args).toContain(s1);
  });

  it("is a mismatch when the clone lacks the value, which never reaches git", async () => {
    for (const value of [stranger, unreachable]) {
      _resetPlacementMemoForTests();
      const { placement, args } = await openW({ trunk: "main", code: { root: value } });
      expect(placement.facts.codeRoot).toEqual({ state: "mismatch", value, absent: true });
      expect(args).not.toContain(value);
      // The fix names both ways CodeWiki is pointed at a clone and a wiki:
      // the app's project settings, and codewiki-mcp's environment.
      expect(placement.facts.identityError).toBe(
        `The code clone at ${code} is not the code repository this wiki documents: ` +
          `${join(wiki, "policy.json")} records code.root ${value}, and that clone does not have ` +
          `${value.slice(0, 12)}. Every Page would be compared with the wrong code. Point ` +
          `CodeWiki at a clone of the repository whose trunk begins at ${value.slice(0, 12)} ` +
          `(the project's path in the app, CODEWIKI_TARGET for codewiki-mcp), or at the wiki ` +
          `that documents this clone (the project's Wiki output location, CODEWIKI_WIKI_DIR).`,
      );
    }
  });

  it("is a mismatch when the value is in the clone but not in the basis's history", async () => {
    const { placement } = await openW({ trunk: "main", code: { root: f1 } });
    expect(placement.facts.codeRoot).toEqual({ state: "mismatch", value: f1, absent: false });
    expect(placement.facts.identityError).toContain(
      `${f1.slice(0, 12)} is not in the history of origin/main@${m4.slice(0, 12)} there`,
    );
  });

  it("is a mismatch when the clone lacks the value, with no basis to check it on", async () => {
    // A clone of another repository whose own trunk has another name: the
    // declared trunk does not resolve, so there is no basis, yet a full clone
    // that lacks the recorded root is proof enough.
    const { placement, args } = await openW({ trunk: "trunk", code: { root: stranger } });
    expect(placement.facts.basis).toBeNull();
    expect(placement.facts.configError).not.toBeNull();
    expect(placement.facts.codeRoot).toEqual({ state: "mismatch", value: stranger, absent: true });
    expect(args).not.toContain(stranger);
    expect(placement.facts.identityError).toContain(`that clone does not have ${stranger.slice(0, 12)}`);
    expect(await classes(placement, [m4, stranger])).toEqual({
      [m4]: { class: "unknown", cause: "wrong-repository" },
      [stranger]: { class: "unknown", cause: "wrong-repository" },
    });
    // A definite answer, so a sweep over it may be cached.
    expect(sweepCacheBasisKey(placement.facts)).not.toBeNull();

    _resetPlacementMemoForTests();
    // Nor does a tip read that failed keep an absent root from ruling the clone out.
    const tips = await openW(
      { trunk: "main", code: { root: stranger } },
      graph({ timeouts: ["refTips"] }),
    );
    expect(tips.placement.facts.codeRoot).toEqual({ state: "mismatch", value: stranger, absent: true });
  });

  it("is unchecked when the clone holds the value but has no basis to check its ancestry on", async () => {
    const { placement } = await openW({ trunk: "trunk", code: { root: r } });
    expect(placement.facts.basis).toBeNull();
    expect(placement.facts.codeRoot).toEqual({ state: "unchecked", cause: "no-basis" });
    expect(placement.facts.identityError).toBeNull();
  });

  it("is invalid when the recorded value is not a full lowercase sha, which never reaches git", async () => {
    const upper = "AB".repeat(20);
    const cases: Array<[unknown, string]> = [
      [{ root: r.slice(0, 7) }, JSON.stringify(r.slice(0, 7))],
      [{ root: upper }, JSON.stringify(upper)],
      [{ root: 42 }, "42"],
      ["main", '"main"'],
    ];
    for (const [recorded, raw] of cases) {
      _resetPlacementMemoForTests();
      const { placement, args } = await openW({ trunk: "main", code: recorded });
      expect(placement.facts.codeRoot).toEqual({ state: "invalid", raw });
      expect(placement.facts.identityError).toContain(`records an unusable code.root (${raw})`);
      expect(placement.facts.identityError).toContain(`the code clone at ${code} is`);
      expect(args).not.toContain(r.slice(0, 7));
      expect(args.map((arg) => arg.toLowerCase())).not.toContain(upper.toLowerCase());
    }
  });

  it("is unchecked, and never cached, when git could not check it", async () => {
    const tips = await openW({ trunk: "main", code: { root: r } }, graph({ timeouts: ["refTips"] }));
    expect(tips.placement.facts.codeRoot).toEqual({ state: "unchecked", cause: "git-timed-out" });
    expect(tips.placement.facts.identityError).toBeNull();

    _resetPlacementMemoForTests();
    const walk = await openW(
      { trunk: "main", code: { root: s1 } },
      graph({ timeouts: ["reachableCommits"] }),
    );
    expect(walk.placement.facts.codeRoot).toEqual({ state: "unchecked", cause: "git-timed-out" });
    // Every other fact reads as usual, so only the code identity keeps it uncached.
    expect(walk.placement.facts.tipsFailure).toBeNull();
    expect(walk.placement.facts.trunkProbeFailure).toBeNull();
    expect(sweepCacheBasisKey(walk.placement.facts)).toBeNull();
  });

  it("places every value unknown('wrong-repository') under a mismatch, so none names a remedy", async () => {
    const { placement } = await openW({ trunk: "main", code: { root: stranger } });
    expect(await classes(placement, [r, m4, f1, stranger, "nope"])).toEqual({
      [r]: { class: "unknown", cause: "wrong-repository" },
      [m4]: { class: "unknown", cause: "wrong-repository" },
      [f1]: { class: "unknown", cause: "wrong-repository" },
      [stranger]: { class: "unknown", cause: "wrong-repository" },
      nope: { class: "unknown", cause: "wrong-repository" },
    });
    // The trunk still resolved: not configError, whose contract is that none did.
    expect(placement.facts.configError).toBeNull();
    expect(placement.facts.basis).toMatchObject({ ref: "origin/main" });
  });

  it("keys the sweep cache on its state and value", async () => {
    const keyOf = async (policy: unknown) => {
      _resetPlacementMemoForTests();
      return sweepCacheBasisKey((await openW(policy)).placement.facts);
    };
    const keys = [
      await keyOf({ trunk: "main" }),
      await keyOf({ trunk: "main", code: { root: r } }),
      await keyOf({ trunk: "main", code: { root: s1 } }),
      await keyOf({ trunk: "main", code: { root: stranger } }),
    ];
    expect(keys.every((key) => key?.startsWith("placement-v2\u0000"))).toBe(true);
    expect(new Set(keys).size).toBe(keys.length);
    expect(await keyOf({ trunk: "main", code: { root: r } })).toBe(keys[1]);
  });
});

describe("sweepCacheBasisKey", () => {
  beforeEach(() => {
    _resetPlacementMemoForTests();
  });

  it("changes with every fact a sweep's placements depend on", async () => {
    const key = async (fixture: FakeCommitGraph) =>
      sweepCacheBasisKey((await open(fixture)).facts);
    const base = await key(graph());
    expect(base).not.toBeNull();
    expect(await key(graph())).toBe(base);

    const variants = [
      graph({ head: f1 }),
      graph({ refs: { ...graph().refs, "refs/remotes/origin/main": m3 } }),
      graph({ refs: { ...graph().refs, "refs/heads/main": m1 } }),
      graph({ shallow: { boundary: [m1] } }),
      graph({ partialFilters: ["blob:none"] }),
      graph({ gitVersion: "git version 2.46.0" }),
      graph({ workTree: { toplevel: scratch } }),
    ];
    const keys = await Promise.all(variants.map(key));
    expect(new Set([base, ...keys]).size).toBe(variants.length + 1);
  });

  it("declines to cache without a HEAD or a readable clone", async () => {
    expect(sweepCacheBasisKey((await open(graph({ head: null }))).facts)).toBeNull();
    expect(sweepCacheBasisKey((await open(graph({ timeouts: ["repoFacts"] }))).facts)).toBeNull();
    expect(sweepCacheBasisKey(fixedPlacement().facts)).toBeNull();
  });
});

describe("fixedPlacement", () => {
  it("places every well-formed value on the local line, contained, as given", async () => {
    const placement = fixedPlacement();
    const placed = await placement.place(["abc1234", "ABCDEF12", "nope"]);
    expect(Object.fromEntries(placed)).toEqual({
      abc1234: { class: "line", full: "abc1234", line: "local" },
      ABCDEF12: { class: "line", full: "ABCDEF12", line: "local" },
      nope: { class: "unknown", cause: "malformed" },
    });
    expect(placement.cost).toEqual({
      gitCalls: 0,
      lineWalks: 0,
      mergeBases: 0,
      ancestorChecks: 0,
      reachabilityWalks: 0,
      ms: 0,
    });
  });

  it("takes a classifier and facts", async () => {
    const placement = fixedPlacement(
      (value) => (value === "abc1234" ? { class: "newer", full: value, line: "tracking" } : { class: "shallow" }),
      { trunk: "main", head: "f".repeat(40) },
    );
    expect(placement.facts).toMatchObject({ trunk: "main", head: "f".repeat(40), shallow: false });
    expect(Object.fromEntries(await placement.place(["abc1234", "def5678"]))).toEqual({
      abc1234: { class: "newer", full: "abc1234", line: "tracking" },
      def5678: { class: "shallow" },
    });
    expect(await placement.membership("abc1234")).toEqual({
      ok: true,
      value: { tracking: true, local: false },
    });
  });
});
