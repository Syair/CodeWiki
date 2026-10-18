/**
 * Evidence placement against real clones (ADR-0059): full, blobless, treeless,
 * shallow and local-path, served over file:// by a server that hands out any
 * object it is asked for. A placement that fetched anything would therefore
 * succeed at it, and `packCount` would show the new pack.
 *
 *   server main:  c1 ─ c2 ─ c3 ─ c4 ─ c5 ─ x      (c4 merges side commit s1 off c2;
 *                                                 x shares a 4-digit prefix with c3)
 *   server only:  c5 ─ pr                         (refs/pull/1/head: no clone fetches it)
 */

import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { systemGit, TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import { createFakeGit, type FakeCommitGraph } from "@/test/fake-git";
import {
  bareServer,
  cloneVia,
  commit,
  hermeticScratch,
  packCount,
  scratchGit,
  scratchGitResult,
  type HermeticScratch,
} from "@/test/scratch-clones";
import { _resetPlacementMemoForTests, openEvidencePlacement } from "./evidence-placement";
import { _resetTrunkOrderCacheForTests, measureWikiLag } from "@/lib/wiki/freshness/lag-trunk";
import type { Placement } from "./placement-summary";
import type { WikiTarget } from "@/lib/wiki/runtime/target";

const T = 1_700_000_000;
const IDENTITY = "codewiki-test <test@codewiki>";

let scratch: HermeticScratch;
let server: { path: string; url: string };
let c1: string;
let c2: string;
let s1: string;
let c3: string;
let c4: string;
let c5: string;
let x: string;
let pr: string;
/** A full sha no repository here holds. */
const stranger = "5".repeat(40);
let prefix: string;
let clones = 0;
/**
 * A full clone taken once and only ever read, for the cases that place values
 * in it as it came from the server. A case that commits, resets, moves a
 * branch or fetches takes a fresh clone of its own.
 */
let pristine: string;

/**
 * A commit on `parent`, with its tree, whose sha starts with `wanted`: the
 * message is varied in-process until SHA-1 obliges (about 65,000 tries for
 * four digits), then git writes exactly those bytes and must agree on the sha.
 */
async function collidingCommit(repo: string, parent: string, wanted: string, at: number): Promise<string> {
  const tree = (await scratchGit(repo, "rev-parse", `${parent}^{tree}`)).trim();
  for (let attempt = 0; ; attempt += 1) {
    const body =
      `tree ${tree}\nparent ${parent}\n` +
      `author ${IDENTITY} ${at} +0000\ncommitter ${IDENTITY} ${at} +0000\n\ncollide ${attempt}\n`;
    const sha = createHash("sha1")
      .update(`commit ${Buffer.byteLength(body)}\u0000`)
      .update(body)
      .digest("hex");
    if (!sha.startsWith(wanted)) continue;
    const file = join(scratch.dir, "collide.txt");
    await writeFile(file, body, "utf8");
    const written = (await scratchGit(repo, "hash-object", "-t", "commit", "-w", file)).trim();
    expect(written).toBe(sha);
    return sha;
  }
}

async function merge(repo: string, branch: string, message: string, at: number): Promise<string> {
  const date = `@${at} +0000`;
  const merged = await scratchGitResult(repo, ["merge", "--quiet", "--no-ff", "-m", message, branch], {
    env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
  if (merged.code !== 0) throw new Error(`merge exited ${merged.code}: ${merged.stderr}`);
  return (await scratchGit(repo, "rev-parse", "HEAD")).trim();
}

async function freshClone(opts: Parameters<typeof cloneVia>[2] = {}): Promise<string> {
  clones += 1;
  const dest = join(scratch.dir, `clone${clones}`);
  await cloneVia(server.url, dest, opts);
  return dest;
}

function inRepo(cwd: string): WikiTarget {
  return { cwd, wikiDir: join(cwd, ".codewiki") };
}

async function placeAll(
  target: WikiTarget,
  values: readonly string[],
  git?: GitPort,
): Promise<Record<string, Placement>> {
  const placement = await openEvidencePlacement(target, git ? { git } : {});
  const placed = await placement.place(values);
  return Object.fromEntries(values.map((value) => [value, placed.get(value)!]));
}

beforeAll(async () => {
  scratch = await hermeticScratch();
  const seed = join(scratch.dir, "seed");
  await scratchGit(scratch.dir, "init", "--quiet", seed);
  c1 = await commit(seed, { "src/a.ts": "export const a = 1;\n" }, "c1", T + 1);
  c2 = await commit(seed, { "src/a.ts": "export const a = 2;\n" }, "c2", T + 2);
  await scratchGit(seed, "checkout", "--quiet", "-b", "side");
  s1 = await commit(seed, { "src/side.ts": "export const side = 1;\n" }, "s1", T + 3);
  await scratchGit(seed, "checkout", "--quiet", "main");
  c3 = await commit(seed, { "src/b.ts": "export const b = 1;\n" }, "c3", T + 4);
  c4 = await merge(seed, "side", "merge side", T + 5);
  c5 = await commit(seed, { "src/a.ts": "export const a = 5;\n" }, "c5", T + 6);
  prefix = c3.slice(0, 4);
  x = await collidingCommit(seed, c5, prefix, T + 7);
  await scratchGit(seed, "update-ref", "refs/heads/main", x);

  server = await bareServer(join(scratch.dir, "server.git"));
  await scratchGit(seed, "push", "--quiet", server.url, "main");
  await scratchGit(seed, "checkout", "--quiet", "--detach", c5);
  pr = await commit(seed, { "src/pr.ts": "export const pr = 1;\n" }, "pr", T + 8);
  await scratchGit(seed, "push", "--quiet", server.url, "HEAD:refs/pull/1/head");
  pristine = await freshClone();
}, 120_000);

afterAll(async () => {
  await scratch?.cleanup();
});

beforeEach(() => {
  scratch.stubForCodeUnderTest();
  vi.stubEnv(TRUNK_REMOTE_ENV, undefined);
  _resetPlacementMemoForTests();
  _resetTrunkOrderCacheForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Every value these tests place, and how a full clone at x places it. */
function fullClassesOf(): Record<string, Placement> {
  const line = (full: string): Placement => ({ class: "line", full, line: "tracking" });
  return {
    [c1]: line(c1),
    [c2]: line(c2),
    [c3]: line(c3),
    [c4]: line(c4),
    [c5]: line(c5),
    [c5.slice(0, 7)]: line(c5),
    [x]: line(x),
    // Merged in, but at no first-parent position.
    [s1]: { class: "off-line", full: s1 },
    [pr]: { class: "absent", proof: "in-repo" },
    [stranger]: { class: "absent", proof: "in-repo" },
  };
}

// Every case clones over file:// first, which a loaded Windows runner can
// take seconds over.
describe("evidence placement in real clones", { timeout: 60_000 }, () => {
  it("classes a full clone, a reflog-only orphan included", async () => {
    const full = await freshClone();
    const orphan = await commit(full, { "src/o.ts": "o\n" }, "orphan", T + 9);
    await scratchGit(full, "reset", "--quiet", "--hard", "HEAD~1");
    const expected = { ...fullClassesOf(), [orphan]: { class: "off-line", full: orphan } };

    const placement = await openEvidencePlacement(inRepo(full));
    expect(placement.facts).toMatchObject({
      head: x,
      shallow: false,
      shallowKey: "full",
      partialFilters: [],
      history: { trees: true, blobs: true },
      shape: { kind: "in-repo", wikiRel: ".codewiki" },
      trunk: "main",
      configError: null,
      tracking: { ref: "origin/main", tip: x },
      local: { tip: x },
      basis: { kind: "tracking", ref: "origin/main", label: `origin/main@${x.slice(0, 12)}` },
    });
    const placed = await placement.place(Object.keys(expected));
    expect(Object.fromEntries(placed)).toEqual(expected);
  });

  it("reads a prefix two line commits share as ambiguous, and never hands it to git", async () => {
    const full = pristine;
    const argv: string[] = [];
    const spy = new Proxy(systemGit, {
      get(target, name) {
        const member: unknown = Reflect.get(target, name);
        if (typeof member !== "function") return member;
        return (...args: unknown[]) => {
          for (const arg of args.flat()) if (typeof arg === "string") argv.push(arg);
          return (member as (...a: unknown[]) => unknown).apply(spy, args);
        };
      },
    });

    expect(x.startsWith(prefix) && c3.startsWith(prefix)).toBe(true);
    expect(await placeAll(inRepo(full), [prefix, c3.slice(0, 12)], spy)).toEqual({
      [prefix]: { class: "unknown", cause: "ambiguous" },
      [c3.slice(0, 12)]: { class: "line", full: c3, line: "tracking" },
    });
    expect(argv.filter((arg) => arg.length < 40 && (arg === prefix || arg.startsWith(c3.slice(0, 12))))).toEqual(
      [],
    );
  });

  it("classes blobless and treeless clones as the full one, fetching nothing", async () => {
    const expected = fullClassesOf();
    for (const filter of ["blob:none", "tree:0"] as const) {
      const partial = await freshClone({ filter });
      const packs = await packCount(partial);
      const placement = await openEvidencePlacement(inRepo(partial));

      expect(placement.facts.partialFilters, filter).toEqual([filter]);
      // Trees by filter alone, on whatever git runs this; blobs also by version.
      expect(placement.facts.history.trees, filter).toBe(filter !== "tree:0");
      if (filter === "tree:0") expect(placement.facts.history.blobs).toBe(false);
      expect(Object.fromEntries(await placement.place(Object.keys(expected))), filter).toEqual(expected);

      // Lag's walk lists each commit's files, which a treeless clone could
      // only answer by fetching trees: it reads Unknown there without asking
      // git, on every git version, and counts in a blobless one.
      const walks: unknown[] = [];
      const git = new Proxy(systemGit, {
        get(target, name) {
          const member: unknown = Reflect.get(target, name);
          if (typeof member !== "function") return member;
          return (...args: unknown[]) => {
            if (name === "firstParentHistory") walks.push(args);
            return (member as (...a: unknown[]) => unknown).apply(git, args);
          };
        },
      });
      const measured = await measureWikiLag({
        placement,
        pages: [{ key: "page", anchor: c3.slice(0, 7), files: ["src/a.ts"] }],
        git,
      });
      if (filter === "tree:0") {
        expect(measured.lag.get("page")).toMatchObject({ kind: "unknown", cause: "history-unreadable" });
        expect(walks).toEqual([]);
      } else {
        // c4 merged nothing into src/a.ts; c5 changed it; x changed nothing.
        expect(measured.lag.get("page")).toMatchObject({ kind: "known", commits: 1 });
        expect(walks).toHaveLength(1);
      }
      expect(await packCount(partial), filter).toBe(packs);
    }
  });

  it("reads a server-only commit as absent even where a local-path clone holds its object", async () => {
    const dest = join(scratch.dir, "local-path");
    // A local-path clone hardlinks the server's whole object store.
    await scratchGit(scratch.dir, "clone", "--quiet", server.path, dest);
    expect((await scratchGitResult(dest, ["cat-file", "-e", `${pr}^{commit}`])).code).toBe(0);

    expect(await placeAll(inRepo(dest), [pr, c3])).toEqual({
      [pr]: { class: "absent", proof: "in-repo" },
      [c3]: { class: "line", full: c3, line: "tracking" },
    });
  });

  it("proves nothing about an absent value for a sibling wiki repository", async () => {
    const full = pristine;
    expect(
      await placeAll({ cwd: full, wikiDir: join(scratch.dir, "sibling-w") }, [pr, stranger]),
    ).toEqual({
      [pr]: { class: "absent", proof: "wiki-repository" },
      [stranger]: { class: "absent", proof: "wiki-repository" },
    });
  });

  it("reads past a shallow boundary as shallow, and re-places after an unshallow in the same process", async () => {
    const shallow = await freshClone({ depth: 1 });
    const values = [x, c5, c3, s1, pr];
    const before = await openEvidencePlacement(inRepo(shallow));
    expect(before.facts.shallow).toBe(true);
    expect(Object.fromEntries(await before.place(values))).toEqual({
      [x]: { class: "line", full: x, line: "tracking" },
      [c5]: { class: "shallow" },
      [c3]: { class: "shallow" },
      [s1]: { class: "shallow" },
      [pr]: { class: "shallow" },
    });

    await scratchGit(shallow, "fetch", "--quiet", "--unshallow");
    const after = await openEvidencePlacement(inRepo(shallow));
    expect(after.facts.shallow).toBe(false);
    expect(after.facts.basis?.tip).toBe(before.facts.basis?.tip);
    expect(Object.fromEntries(await after.place(values))).toEqual({
      [x]: { class: "line", full: x, line: "tracking" },
      [c5]: { class: "line", full: c5, line: "tracking" },
      [c3]: { class: "line", full: c3, line: "tracking" },
      [s1]: { class: "off-line", full: s1 },
      [pr]: { class: "absent", proof: "in-repo" },
    });
    // The tip did not move; the shallow digest alone told the memo to re-walk.
    expect(after.cost.lineWalks).toBe(1);
  });

  it("places what a depth-N clone holds and calls the rest shallow", async () => {
    const deep = await freshClone({ depth: 3 });
    expect(await placeAll(inRepo(deep), [x, c5, c4, c3, s1])).toEqual({
      [x]: { class: "line", full: x, line: "tracking" },
      [c5]: { class: "line", full: c5, line: "tracking" },
      [c4]: { class: "line", full: c4, line: "tracking" },
      [c3]: { class: "shallow" },
      [s1]: { class: "shallow" },
    });
  });

  it("uses the Tracking ref as the basis with no local main", async () => {
    const clone = await freshClone();
    await scratchGit(clone, "checkout", "--quiet", "--detach");
    await scratchGit(clone, "branch", "--quiet", "-D", "main");

    const placement = await openEvidencePlacement(inRepo(clone));
    expect(placement.facts.local).toBeNull();
    expect(placement.facts.basis).toMatchObject({ kind: "tracking", ref: "origin/main", tip: x });
    expect(Object.fromEntries(await placement.place([c1, x]))).toEqual({
      [c1]: { class: "line", full: c1, line: "tracking" },
      [x]: { class: "line", full: x, line: "tracking" },
    });
  });

  it("places a feature branch over a stale local main against origin's line", async () => {
    const clone = await freshClone();
    await scratchGit(clone, "checkout", "--quiet", "-b", "feature", c5);
    await commit(clone, { "src/f.ts": "f\n" }, "feature work", T + 10);
    await scratchGit(clone, "branch", "--quiet", "-f", "main", c2);

    const placement = await openEvidencePlacement(inRepo(clone));
    expect(placement.facts.local).toEqual({ tip: c2 });
    expect(placement.facts.basis).toMatchObject({ kind: "tracking", ref: "origin/main", tip: x });
    expect(Object.fromEntries(await placement.place([c1, c3, c5, x, s1]))).toEqual({
      [c1]: { class: "line", full: c1, line: "tracking" },
      [c3]: { class: "line", full: c3, line: "tracking" },
      [c5]: { class: "line", full: c5, line: "tracking" },
      // On origin's line past the fork: Checkout behind.
      [x]: { class: "newer", full: x, line: "tracking" },
      [s1]: { class: "off-line", full: s1 },
    });
  });

  it("places a HEAD detached at origin/main over a stale local main by position alone", async () => {
    const clone = await freshClone();
    await scratchGit(clone, "checkout", "--quiet", "--detach", "origin/main");
    await scratchGit(clone, "branch", "--quiet", "-f", "main", c2);

    const placement = await openEvidencePlacement(inRepo(clone));
    expect(placement.facts.head).toBe(x);
    expect(placement.facts.basis).toMatchObject({ kind: "tracking", tip: x });
    expect(Object.fromEntries(await placement.place([c1, c3, x]))).toEqual({
      [c1]: { class: "line", full: c1, line: "tracking" },
      [c3]: { class: "line", full: c3, line: "tracking" },
      [x]: { class: "line", full: x, line: "tracking" },
    });
    expect(placement.cost.ancestorChecks).toBe(0);
    expect(placement.cost.reachabilityWalks).toBe(0);
  });

  it("places alike through the fake GitPort built from the same clone", async () => {
    const clone = await freshClone();
    await scratchGit(clone, "checkout", "--quiet", "-b", "feature", c3);
    await commit(clone, { "src/f.ts": "f\n" }, "feature work", T + 11);

    const lines = (text: string) => text.split(/\r?\n/).filter(Boolean);
    const commits = lines(
      await scratchGit(clone, "log", "--all", "--reflog", "--format=%H%x1f%P%x1f%ct"),
    ).map((line) => {
      const [sha, parents, seconds] = line.split("\u001f");
      return { sha, parents: parents ? parents.split(" ") : [], committedAt: Number(seconds) * 1000 };
    });
    const refs = Object.fromEntries(
      lines(await scratchGit(clone, "for-each-ref", "--format=%(refname) %(objectname)"))
        .filter((line) => !line.startsWith("refs/remotes/origin/HEAD "))
        .map((line) => line.split(" ") as [string, string]),
    );
    const reachable = new Set(lines(await scratchGit(clone, "rev-list", "--all")));
    const graph: FakeCommitGraph = {
      commits,
      refs,
      head: (await scratchGit(clone, "rev-parse", "HEAD")).trim(),
      reflogOnly: commits.map((c) => c.sha).filter((sha) => !reachable.has(sha)),
      upstream: "origin/main",
      workTree: { toplevel: clone },
    };
    const values = Object.keys(fullClassesOf());

    const real = await placeAll(inRepo(clone), values);
    _resetPlacementMemoForTests();
    const faked = await placeAll(inRepo(clone), values, createFakeGit({ graph }));
    expect(faked).toEqual(real);
    expect(real[x]).toEqual({ class: "newer", full: x, line: "tracking" });
    expect(real[c3]).toEqual({ class: "line", full: c3, line: "tracking" });
  });
});
