import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import { createFakeGit, type FakeCommitGraph, type FakeGraphCommit, type FakeWorkTree } from "@/test/fake-git";
import type { CallerAuthority } from "./caller-authority";
import {
  _resetPlacementMemoForTests,
  openEvidencePlacement,
  type EvidencePlacement,
} from "@/lib/wiki/placement/evidence-placement";
import { LABEL_SHA_LENGTH } from "@/lib/wiki/placement/placement-summary";
import { fixedPlacement } from "@/test/fixed-placement";
import { checkMonotoneCapture, preWriteEvidenceValues, type MonotoneResult } from "./monotone-capture";
import type { Placement } from "@/lib/wiki/placement/placement-summary";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { scratchDir } from "@/test/scratch-dir";

/**
 * Monotone capture (I6, ADR-0059) over a commit graph: every placement class,
 * in both deployment shapes, for every caller. Without a confirmation no
 * authority lifts a refusal, so each row asserts one outcome for all three;
 * the Missing-evidence confirmation, a human's alone, has its own block.
 */

/** A full sha whose every short prefix is unique among these fixtures. */
const c = (seed: number): string => seed.toString(16).padStart(2, "0").repeat(20);

const r = c(0x11);
const m1 = c(0x12);
const s1 = c(0x13);
const m2 = c(0x14); // merges s1
const m3 = c(0x15);
const m4 = c(0x16);
const f1 = c(0x21);
const orphan = c(0x31);
const unreachable = c(0x41);
const stranger = c(0x51); // not held at all
// Two held commits sharing the prefix "abcdef0".
const a1 = `abcdef01${"0".repeat(32)}`;
const a2 = `abcdef02${"0".repeat(32)}`;

const AUTHORITIES: readonly CallerAuthority[] = ["human", "direct", "unattended"];

/**
 *   r ─ m1 ─ m2 ─ m3 ─ m4        origin/main = m4
 *    \      /                     main = m2, checked out: the checkout is behind
 *     s1 ──┘   (merged, off the first-parent line)
 *   m1 ─ f1                       feature
 *   m4 ─ orphan                   reflog only
 *   m1 ─ unreachable              held, reached by nothing
 *   r ─ a1 ─ a2                   amb, so "abcdef0" is ambiguous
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
    { sha: orphan, parents: [m4] },
    { sha: unreachable, parents: [m1] },
    { sha: a1, parents: [r] },
    { sha: a2, parents: [a1] },
  ];
  return {
    commits,
    refs: {
      "refs/heads/main": m2,
      "refs/heads/feature": f1,
      "refs/heads/amb": a2,
      "refs/remotes/origin/main": m4,
    },
    head: m2,
    reflogOnly: [orphan],
    gitVersion: "git version 2.45.0",
    ...overrides,
  };
}

let scratch: string;
let target: WikiTarget;

beforeAll(async () => {
  scratch = await scratchDir("codewiki-monotone-");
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

type Shape = "in-repo" | "wiki-repository";
const SHAPES: readonly Shape[] = ["in-repo", "wiki-repository"];

function workTree(shape: Shape): FakeWorkTree {
  return shape === "in-repo"
    ? { toplevel: scratch }
    : { toplevel: scratch, ignored: [".codewiki/"] };
}

async function open(fixture: FakeCommitGraph): Promise<EvidencePlacement> {
  const placement = await openEvidencePlacement(target, {
    git: createFakeGit({ graph: fixture }),
    mode: "write",
  });
  return placement;
}

/** A Page on disk holding these evidence values. */
function page(
  stamps: { generated?: string; verified?: string; located?: string[] },
  eol = "\n",
): string {
  const lines = [
    "---",
    "id: 01JPAGE",
    "title: Login flow",
    "type: module",
    ...(stamps.generated ? [`generated_at_sha: ${stamps.generated}`] : []),
    ...(stamps.verified ? [`verified_at_sha: ${stamps.verified}`] : []),
    "references:",
    ...(stamps.located ?? []).flatMap((at) => [
      "  - path: src/auth.ts",
      "    symbol: login",
      `    located_at: ${at}`,
    ]),
    "---",
    "",
    "Body.",
    "",
  ];
  return lines.join(eol);
}

/** Judge a prior for every authority and require one answer from all of them. */
async function judged(input: {
  prior: string | null;
  stamp: string;
  fixture: FakeCommitGraph;
  now?: () => number;
  stamps?: "anchor" | "location";
}): Promise<MonotoneResult> {
  const results: MonotoneResult[] = [];
  for (const authority of AUTHORITIES) {
    _resetPlacementMemoForTests();
    const placement = await open(input.fixture);
    results.push(
      await checkMonotoneCapture({
        prior: input.prior,
        stamp: input.stamp,
        placement,
        authority,
        // A fixed clock by default: three reads of the wall clock can straddle
        // a 2 s boundary and re-issue three different read times.
        now: input.now ?? (() => 1_700_000_000_000),
        ...(input.stamps ? { stamps: input.stamps } : {}),
      }),
    );
  }
  expect(results[1]).toEqual(results[0]);
  expect(results[2]).toEqual(results[0]);
  return results[0];
}

type Row = {
  name: string;
  prior: string;
  /** The refusal code in each shape; null where the write proceeds. */
  expected: Record<Shape, string | null>;
  values?: string[];
};

const ROWS: Row[] = [
  {
    name: "a Page on the line at or behind the stamp",
    prior: page({ generated: m1, located: [r, m2] }),
    expected: { "in-repo": null, "wiki-repository": null },
  },
  {
    name: "a Freshness anchor newer than the stamp",
    prior: page({ generated: m3, located: [m1] }),
    expected: { "in-repo": "checkout-behind", "wiki-repository": "checkout-behind" },
    values: [m3],
  },
  {
    name: "a Revalidation stamp newer than the stamp",
    prior: page({ generated: m1, verified: m4 }),
    expected: { "in-repo": "checkout-behind", "wiki-repository": "checkout-behind" },
    values: [m4],
  },
  {
    name: "only a Location commit newer than the stamp",
    prior: page({ generated: m1, located: [r, m4] }),
    expected: { "in-repo": "checkout-behind", "wiki-repository": "checkout-behind" },
    values: [m4],
  },
  {
    name: "off-line evidence (a merged side commit, a feature branch, a reflog orphan)",
    prior: page({ generated: f1, located: [s1, orphan] }),
    expected: { "in-repo": null, "wiki-repository": null },
  },
  {
    name: "evidence this clone does not hold",
    prior: page({ generated: m1, located: [stranger] }),
    expected: { "in-repo": null, "wiki-repository": "evidence-missing" },
    values: [stranger],
  },
  {
    name: "evidence held but reached by nothing",
    prior: page({ generated: unreachable }),
    expected: { "in-repo": null, "wiki-repository": "evidence-missing" },
    values: [unreachable],
  },
  {
    name: "a malformed value",
    prior: page({ generated: "not-a-sha", located: ["abc"] }),
    expected: { "in-repo": null, "wiki-repository": null },
  },
  {
    name: "a prefix ambiguous in this clone",
    prior: page({ generated: "abcdef0" }),
    expected: { "in-repo": null, "wiki-repository": null },
  },
];

describe("checkMonotoneCapture, class by shape by authority", () => {
  for (const row of ROWS) {
    for (const shape of SHAPES) {
      const code = row.expected[shape];
      it(`${code ? `refuses (${code})` : "allows"} ${row.name} in a ${shape} deployment`, async () => {
        const fixture = graph({ workTree: workTree(shape) });
        const placement = await open(fixture);
        expect(placement.facts.shape.kind).toBe(shape);

        const result = await judged({ prior: row.prior, stamp: m2, fixture });
        if (code === null) {
          expect(result).toEqual({ ok: true, replaced: [] });
          return;
        }
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.refusal).toMatchObject({ code, values: row.values });
        expect(result.refusal.message).toContain("Monotone capture");
        expect(result.refusal.message).toMatch(/Nothing was written\.$/);
      });
    }
  }

  it("words a Checkout-behind refusal with the stamp, the values and the pull remedy", async () => {
    const result = await judged({
      prior: page({ generated: m3, located: [m4] }),
      stamp: m2,
      fixture: graph({ workTree: workTree("in-repo") }),
    });
    expect(result).toEqual({
      ok: false,
      refusal: {
        code: "checkout-behind",
        remedy: "pull",
        values: [m3, m4],
        readAt: null,
        message: expect.stringContaining(`newer than ${m2.slice(0, LABEL_SHA_LENGTH)}`),
      },
    });
    if (!result.ok) expect(result.refusal.message).toContain(`${m3}, ${m4}`);
  });

  it("places against the stamp, never against HEAD", async () => {
    // HEAD is on the trunk's tip, so nothing is newer than HEAD; m3 is still
    // newer than the m2 this write would stamp.
    const upToDate = graph({ head: m4, workTree: workTree("in-repo") });
    const behindStamp = await judged({ prior: page({ generated: m3 }), stamp: m2, fixture: upToDate });
    expect(behindStamp).toMatchObject({ ok: false, refusal: { code: "checkout-behind" } });

    // And the other way round: a checkout behind the value, stamping past it.
    const behindHead = graph({ head: m2, workTree: workTree("in-repo") });
    expect(await judged({ prior: page({ generated: m3 }), stamp: m4, fixture: behindHead })).toEqual(
      { ok: true, replaced: [] },
    );
  });

  it("stamps a Missing-evidence refusal with a read time on a 2 s boundary", async () => {
    const fixture = graph({ workTree: workTree("wiki-repository") });
    for (const [now, readAt] of [
      [1_700_000_001_999, 1_700_000_000_000],
      [1_700_000_002_000, 1_700_000_002_000],
      [1_700_000_003_001, 1_700_000_002_000],
    ] as const) {
      const result = await judged({
        prior: page({ generated: stranger }),
        stamp: m2,
        fixture,
        now: () => now,
      });
      expect(result).toMatchObject({
        ok: false,
        refusal: {
          code: "evidence-missing",
          remedy: "fetch-then-confirm",
          values: [stranger],
          readAt,
        },
      });
    }
  });

  it("tells a Missing-evidence refusal to fetch in the main checkout", async () => {
    const result = await judged({
      prior: page({ generated: stranger }),
      stamp: m2,
      fixture: graph({ workTree: workTree("wiki-repository") }),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // By path, with the remote's own fetch, and never a linked worktree's.
    expect(result.refusal.message).toContain(
      `Run \`git fetch origin\` in the code repository's main checkout (${scratch})`,
    );
    expect(result.refusal.message).toContain(
      "a fetch run from a linked worktree writes its own FETCH_HEAD, which does not count",
    );
    expect(result.refusal.message).toContain("Missing-evidence confirmation");
    // An anchor stamp replaces every evidence value the Page holds.
    expect(result.refusal.message).toContain("for a write to replace it.");
  });

  it("never promises a repair's Location stamp that a confirmation replaces the Page's other evidence", async () => {
    // A repair re-points one Reference and keeps the anchor the Page holds,
    // so here the Page reads as missing evidence after a confirmed repair too.
    const result = await judged({
      prior: page({ generated: stranger }),
      stamp: m2,
      fixture: graph({ workTree: workTree("wiki-repository") }),
      stamps: "location",
    });
    expect(result).toMatchObject({ ok: false, refusal: { code: "evidence-missing", values: [stranger] } });
    if (result.ok) return;
    expect(result.refusal.message).toContain(
      "a human may confirm so in CodeWiki (a Missing-evidence confirmation) to let this repair " +
        "go ahead. A repair replaces only the Location commit of the Reference it re-points: " +
        "any other missing value stays on the Page, which reads as missing evidence until a " +
        "write replaces it (a regeneration, refresh or Revalidation).",
    );
    expect(result.refusal.message).not.toContain("to replace it.");
  });

  it("refuses evidence a shallow clone cannot place, with the fetch-full-history remedy", async () => {
    //   m2 (boundary) ─ m3 ─ m4 = origin/main;  m2 ─ f1' = HEAD
    const tip = c(0x23);
    for (const shape of SHAPES) {
      const shallow: FakeCommitGraph = {
        commits: [
          { sha: m2, parents: [m1, s1] },
          { sha: m3, parents: [m2] },
          { sha: m4, parents: [m3] },
          { sha: tip, parents: [m2] },
        ],
        refs: { "refs/heads/feature": tip, "refs/remotes/origin/main": m4 },
        head: tip,
        shallow: { boundary: [m2] },
        gitVersion: "git version 2.45.0",
        workTree: workTree(shape),
      };
      const result = await judged({ prior: page({ generated: m1 }), stamp: tip, fixture: shallow });
      expect(result).toEqual({
        ok: false,
        refusal: {
          code: "shallow-history",
          remedy: "fetch-full-history",
          values: [m1],
          readAt: null,
          message: expect.stringContaining("shallow"),
        },
      });
    }
  });

  it("refuses what git could not answer as anchor-unavailable, never as allowed", async () => {
    for (const shape of SHAPES) {
      // A timed-out line walk leaves every value unplaced.
      _resetPlacementMemoForTests();
      const lineTimeout = graph({ timeouts: ["firstParentLine"], workTree: workTree(shape) });
      const walked = await judged({ prior: page({ generated: m1 }), stamp: m2, fixture: lineTimeout });
      expect(walked).toMatchObject({
        ok: false,
        refusal: { code: "anchor-unavailable", values: [m1] },
      });
      if (!walked.ok) expect(walked.refusal.message).toContain("git timed out");

      // A timed-out reachability walk leaves an off-line value unplaced: it
      // might have been newer, so it is not waved through as off-line.
      const reachTimeout = graph({ timeouts: ["reachableCommits"], workTree: workTree(shape) });
      expect(
        await judged({ prior: page({ generated: m1, located: [f1] }), stamp: m2, fixture: reachTimeout }),
      ).toMatchObject({ ok: false, refusal: { code: "anchor-unavailable", values: [f1] } });
    }
  });

  it("refuses when the stamp is no commit this clone reaches", async () => {
    const result = await judged({
      prior: page({ generated: m1 }),
      stamp: stranger,
      fixture: graph({ workTree: workTree("in-repo") }),
    });
    expect(result).toMatchObject({ ok: false, refusal: { code: "anchor-unavailable", values: [m1] } });
    if (!result.ok) {
      expect(result.refusal.message).toContain(
        `${stranger.slice(0, LABEL_SHA_LENGTH)} is not a commit this clone reaches`,
      );
    }
  });

  it("refuses a failed git answer, as a placement reports it", async () => {
    const placement = fixedPlacement(() => ({ class: "unknown", cause: "git-failed" }));
    const result = await checkMonotoneCapture({
      prior: page({ generated: m1 }),
      stamp: m2,
      placement,
      authority: "human",
    });
    expect(result).toMatchObject({ ok: false, refusal: { code: "anchor-unavailable", values: [m1] } });
    if (!result.ok) expect(result.refusal.message).toContain("git failed");
  });

  describe("names the first remedy that applies", () => {
    it("pull before fetch-full-history", async () => {
      //   m2 (boundary) ─ m3 = HEAD, main ─ m4 = origin/main
      const shallow: FakeCommitGraph = {
        commits: [
          { sha: m2, parents: [m1, s1] },
          { sha: m3, parents: [m2] },
          { sha: m4, parents: [m3] },
        ],
        refs: { "refs/heads/main": m3, "refs/remotes/origin/main": m4 },
        head: m3,
        shallow: { boundary: [m2] },
        gitVersion: "git version 2.45.0",
        workTree: workTree("in-repo"),
      };
      const placed = await (await open(shallow)).place([m1, m4], { against: m3 });
      expect(placed.get(m1)).toEqual({ class: "shallow" });
      expect(placed.get(m4)).toMatchObject({ class: "newer" });

      expect(
        await judged({ prior: page({ generated: m1, located: [m4] }), stamp: m3, fixture: shallow }),
      ).toMatchObject({ ok: false, refusal: { code: "checkout-behind", remedy: "pull", values: [m4] } });
    });

    it("pull before a retry", async () => {
      const reachTimeout = graph({ timeouts: ["reachableCommits"], workTree: workTree("in-repo") });
      expect(
        await judged({ prior: page({ generated: f1, located: [m3] }), stamp: m2, fixture: reachTimeout }),
      ).toMatchObject({ ok: false, refusal: { code: "checkout-behind", values: [m3] } });
    });

    it("a retry before missing evidence", async () => {
      // A timed-out merge base leaves line values unplaced while the
      // reachability walk still finds the stranger absent.
      const fixture = graph({
        head: f1,
        refs: { ...graph().refs, "refs/heads/main": m4 },
        timeouts: ["mergeBases"],
        workTree: workTree("wiki-repository"),
      });
      const placed = await (await open(fixture)).place([r, stranger], { against: f1 });
      expect(placed.get(r)).toEqual({ class: "unknown", cause: "git-timed-out" });
      expect(placed.get(stranger)).toEqual({ class: "absent", proof: "wiki-repository" });

      expect(
        await judged({ prior: page({ generated: r, located: [stranger] }), stamp: f1, fixture }),
      ).toMatchObject({ ok: false, refusal: { code: "anchor-unavailable", values: [r] } });
    });

    it("in the fixed order newer, shallow, git, missing, whatever the value order", async () => {
      const newer: Placement = { class: "newer", full: m3, line: "tracking" };
      const shallow: Placement = { class: "shallow" };
      const timedOut: Placement = { class: "unknown", cause: "git-timed-out" };
      const missing: Placement = { class: "absent", proof: "wiki-repository" };
      const undecided: Placement = { class: "absent", proof: "undecided" };
      const judge = async (map: Record<string, Placement>) => {
        const result = await checkMonotoneCapture({
          // Listed last-remedy first, so the order is the check's, not the Page's.
          prior: page({ generated: m1, located: Object.keys(map).reverse() }),
          stamp: m2,
          placement: fixedPlacement(
            (value) => map[value] ?? { class: "line", full: value, line: "tracking" },
          ),
          authority: "human",
        });
        return result.ok ? null : result.refusal.code;
      };
      expect(await judge({ [m3]: newer, [m4]: shallow, [f1]: timedOut, [stranger]: missing })).toBe(
        "checkout-behind",
      );
      expect(await judge({ [m4]: shallow, [f1]: timedOut, [stranger]: missing })).toBe(
        "shallow-history",
      );
      expect(await judge({ [f1]: timedOut, [stranger]: missing })).toBe("anchor-unavailable");
      // An absence in a shape CodeWiki could not decide has no confirmation
      // to wait for: it is retried, ahead of any missing evidence.
      expect(await judge({ [f1]: undecided, [stranger]: missing })).toBe("anchor-unavailable");
      expect(await judge({ [stranger]: missing })).toBe("evidence-missing");
      expect(await judge({ [stranger]: { class: "absent", proof: "in-repo" } })).toBeNull();
    });
  });

  it("refuses an absence in a shape it could not decide as retryable, never as allowed or missing", async () => {
    // No work tree in the fake: git cannot say where the wiki dir belongs.
    const fixture = graph();
    const placement = await open(fixture);
    expect(placement.facts.shape.kind).toBe("unknown");
    expect((await placement.place([stranger], { against: m2 })).get(stranger)).toEqual({
      class: "absent",
      proof: "undecided",
    });

    const result = await judged({ prior: page({ generated: m1, located: [stranger] }), stamp: m2, fixture });
    expect(result).toMatchObject({ ok: false, refusal: { code: "anchor-unavailable", values: [stranger] } });
    if (!result.ok) {
      expect(result.refusal.message).toContain("could not decide where the wiki dir sits");
      expect(result.refusal.message).toMatch(/Nothing was written\. Retry\.$/);
      // No fetch or confirmation is asked for where none could be taken.
      expect(result.refusal.message).not.toContain("confirm");
    }
  });

  it("allows a create, which holds no evidence, without asking git", async () => {
    const placement = fixedPlacement(() => {
      throw new Error("a create has nothing to place");
    });
    expect(
      await checkMonotoneCapture({ prior: null, stamp: m2, placement, authority: "unattended" }),
    ).toEqual({ ok: true, replaced: [] });
  });

  it("judges bytes with no frontmatter block by the stamps they still name, never stranding them", async () => {
    // Format repair exists to give such a Page frontmatter again: bytes that
    // name no stamp hold no evidence to lose, and a stamp they still name is
    // judged as any other.
    const fixture = graph({ workTree: workTree("in-repo") });
    for (const prior of ["# Just prose\n", "---\ntitle: never closed\n\nBody.\n", ""]) {
      expect(await judged({ prior, stamp: m2, fixture })).toEqual({ ok: true, replaced: [] });
    }
    const unclosed = `---\ntitle: never closed\ngenerated_at_sha: ${m3}\n\nBody.\n`;
    expect(await judged({ prior: unclosed, stamp: m2, fixture })).toMatchObject({
      ok: false,
      refusal: { code: "checkout-behind", values: [m3] },
    });
  });
});

describe("a Missing-evidence confirmation", () => {
  const READ_AT = 1_700_000_000_000;
  const NOW = 1_700_000_123_456;
  const REISSUED = 1_700_000_122_000;
  /** A fetch of origin/main, which the fixture's graph holds at m4. */
  const fetchedAfter = [{ ref: "origin/main", sha: m4, at: READ_AT + 30_000 }];

  async function confirm(input: {
    prior: string | null;
    fixture: FakeCommitGraph;
    authority?: CallerAuthority;
    shas: string[];
    readAt?: number;
    stamp?: string;
  }): Promise<{ result: MonotoneResult; asked: number }> {
    _resetPlacementMemoForTests();
    const git = createFakeGit({ graph: input.fixture });
    const asked = vi.spyOn(git, "fetchedSince");
    const placement = await openEvidencePlacement(target, { git, mode: "write" });
    const result = await checkMonotoneCapture({
      prior: input.prior,
      stamp: input.stamp ?? m2,
      placement,
      authority: input.authority ?? "human",
      confirmation: { shas: input.shas, readAt: input.readAt ?? READ_AT },
      git,
      now: () => NOW,
    });
    return { result, asked: asked.mock.calls.length };
  }

  const inW = (overrides: Partial<FakeCommitGraph> = {}) =>
    graph({ workTree: workTree("wiki-repository"), fetchHeads: fetchedAfter, ...overrides });

  it("lets a human replace missing evidence after a fetch in the main checkout, and names what it replaced", async () => {
    const { result } = await confirm({
      prior: page({ generated: m1, located: [stranger, unreachable] }),
      fixture: inW(),
      shas: [unreachable, stranger.toUpperCase()],
    });
    expect(result).toEqual({ ok: true, replaced: [stranger, unreachable] });
  });

  it("is forbidden to the direct Agent and to an Unattended run, before git is asked", async () => {
    for (const authority of ["direct", "unattended"] as const) {
      const { result, asked } = await confirm({
        prior: page({ generated: m1, located: [stranger] }),
        fixture: inW(),
        authority,
        shas: [stranger],
      });
      expect(result, authority).toMatchObject({ ok: false, refusal: { code: "forbidden" } });
      if (!result.ok) {
        expect(result.refusal.message).toContain("Only a human can confirm missing evidence");
        expect(result.refusal.message).toContain(stranger);
        // The hand-off names this clone's fetch, as every confirmation-bound
        // refusal does: here the main checkout, by its path.
        expect(result.refusal.message).toContain(
          `Run \`git fetch origin\` in the code repository's main checkout (${scratch})`,
        );
      }
      expect(asked).toBe(0);
    }
  });

  it("is invalid in-repo, where an absent value needs no confirmation, and on a create", async () => {
    const inRepo = await confirm({
      prior: page({ generated: m1, located: [stranger] }),
      fixture: graph({ workTree: workTree("in-repo"), fetchHeads: fetchedAfter }),
      shas: [stranger],
    });
    expect(inRepo.result).toMatchObject({ ok: false, refusal: { code: "invalid" } });
    if (!inRepo.result.ok) {
      expect(inRepo.result.refusal.message).toContain("proven off-trunk and replaced without one");
    }

    const create = await confirm({ prior: null, fixture: inW(), shas: [stranger] });
    expect(create.result).toMatchObject({ ok: false, refusal: { code: "invalid" } });
    if (!create.result.ok) expect(create.result.refusal.message).toContain("A create replaces no evidence");
  });

  it("refuses a confirmation that leaves a missing value unnamed, listing every one with a new read time", async () => {
    const { result, asked } = await confirm({
      prior: page({ generated: m1, located: [stranger, unreachable] }),
      fixture: inW(),
      shas: [stranger],
    });
    expect(result).toMatchObject({
      ok: false,
      refusal: {
        code: "evidence-missing",
        remedy: "fetch-then-confirm",
        values: [stranger, unreachable],
        readAt: REISSUED,
      },
    });
    if (!result.ok) {
      expect(result.refusal.message).toContain(`does not name ${unreachable},`);
      expect(result.refusal.message).not.toContain(`does not name ${stranger}`);
    }
    expect(asked).toBe(0);
  });

  it("judges a named value that has since arrived by its new class", async () => {
    // Named when it was missing; now held, and newer than the stamp.
    const newer = await confirm({
      prior: page({ generated: m1, located: [m3] }),
      fixture: inW(),
      shas: [m3],
    });
    expect(newer.result).toMatchObject({ ok: false, refusal: { code: "checkout-behind", values: [m3] } });

    // Now on the line behind the stamp: nothing is missing, nothing replaced.
    const onLine = await confirm({
      prior: page({ generated: m1, located: [r] }),
      fixture: inW(),
      shas: [r],
    });
    expect(onLine.result).toEqual({ ok: true, replaced: [] });
    expect(onLine.asked).toBe(0);
  });

  it("with no Tracking ref, says to add the remote and fetch in the main checkout", async () => {
    const refs: Record<string, string> = { ...graph().refs };
    delete refs["refs/remotes/origin/main"];
    const { result } = await confirm({
      prior: page({ generated: m1, located: [stranger] }),
      fixture: inW({ refs }),
      shas: [stranger],
    });
    expect(result).toMatchObject({
      ok: false,
      refusal: { code: "evidence-missing", values: [stranger], readAt: REISSUED },
    });
    if (!result.ok) {
      expect(result.refusal.message).toContain("This clone has no Tracking ref for main");
      expect(result.refusal.message).toContain(TRUNK_REMOTE_ENV);
      expect(result.refusal.message).toContain("in the code repository's main checkout");
    }
  });

  it("refuses a read time no main-checkout fetch followed, re-issuing it, and a linked worktree's fetch never counts", async () => {
    for (const fetchHeads of [
      // Fetched before the refusal was read.
      [{ ref: "origin/main", sha: m4, at: READ_AT - 2_000 }],
      // Fetched after it, but from a linked worktree.
      [
        { ref: "origin/main", sha: m4, at: READ_AT - 2_000 },
        { ref: "origin/main", sha: m4, at: READ_AT + 30_000, worktree: "wt" },
      ],
      // Fetched after it, but another remote's, which rewrote the file.
      [
        { ref: "origin/main", sha: m4, at: READ_AT + 10_000 },
        { ref: "upstream/main", sha: m4, at: READ_AT + 20_000 },
      ],
      // The fetch recorded origin/main at a sha it no longer holds.
      [{ ref: "origin/main", sha: m3, at: READ_AT + 30_000 }],
    ]) {
      const { result, asked } = await confirm({
        prior: page({ generated: m1, located: [stranger] }),
        fixture: inW({ fetchHeads }),
        shas: [stranger],
      });
      expect(result, JSON.stringify(fetchHeads)).toMatchObject({
        ok: false,
        refusal: {
          code: "evidence-missing",
          remedy: "fetch-then-confirm",
          values: [stranger],
          readAt: REISSUED,
        },
      });
      expect(asked).toBe(1);
      if (!result.ok) {
        const message = result.refusal.message;
        expect(message).toContain(
          `No fetch of origin/main at ${m4.slice(0, LABEL_SHA_LENGTH)}, the tip this write judged ` +
            `its evidence against, is recorded in ${join(scratch, ".git", "FETCH_HEAD")}`,
        );
        expect(message).toContain(`Run \`git fetch origin\` in the code repository's main checkout (${scratch})`);
        expect(message).toContain("a fetch run from a linked worktree writes its own FETCH_HEAD, which does not count");
        expect(message).toContain("Then confirm again.");
      }
    }
  });

  it("refuses when a fetch lands between placement and the check, and the next write judges what it brought", async () => {
    // `stranger` is a teammate's trunk commit this clone has not fetched yet.
    const fixture = inW();
    const fake = createFakeGit({ graph: fixture });
    const fetchLands = () => {
      fixture.commits = [...fixture.commits, { sha: stranger, parents: [m4] }];
      fixture.refs = { ...fixture.refs, "refs/remotes/origin/main": stranger };
      fixture.fetchHeads = [{ ref: "origin/main", sha: stranger, at: READ_AT + 40_000 }];
    };
    // The git a write uses, except that a fetch in the main checkout (an
    // autofetch, or the human's own) lands just before FETCH_HEAD is read.
    const racing: GitPort = {
      ...fake,
      async fetchedSince(cwd, ref, since, opts) {
        fetchLands();
        return fake.fetchedSince(cwd, ref, since, opts);
      },
    };
    const prior = page({ generated: m1, located: [stranger] });
    const confirmation = { shas: [stranger], readAt: READ_AT };

    _resetPlacementMemoForTests();
    const raced = await checkMonotoneCapture({
      prior,
      stamp: m2,
      placement: await openEvidencePlacement(target, { git: racing, mode: "write" }),
      authority: "human",
      confirmation,
      git: racing,
      now: () => NOW,
    });
    // Both the file and the ref now name stranger; neither describes the m4
    // this write placed stranger against, so nothing vouches for its absence.
    expect(raced).toMatchObject({
      ok: false,
      refusal: { code: "evidence-missing", values: [stranger], readAt: REISSUED },
    });
    if (!raced.ok) {
      expect(raced.refusal.message).toContain(`No fetch of origin/main at ${m4.slice(0, LABEL_SHA_LENGTH)}`);
    }

    // The next write places against the tip that fetch left, where the
    // "missing" value is on the trunk and newer than the stamp.
    _resetPlacementMemoForTests();
    const next = await checkMonotoneCapture({
      prior,
      stamp: m2,
      placement: await openEvidencePlacement(target, { git: fake, mode: "write" }),
      authority: "human",
      confirmation,
      git: fake,
      now: () => NOW,
    });
    expect(next).toMatchObject({
      ok: false,
      refusal: { code: "checkout-behind", remedy: "pull", values: [stranger] },
    });
  });

  it("refuses as retryable when git cannot say whether the main checkout fetched", async () => {
    const { result } = await confirm({
      prior: page({ generated: m1, located: [stranger] }),
      fixture: inW({ timeouts: ["fetchedSince"] }),
      shas: [stranger],
    });
    expect(result).toMatchObject({ ok: false, refusal: { code: "anchor-unavailable", values: [stranger] } });
    if (!result.ok) expect(result.refusal.message).toMatch(/Retry\.$/);
  });
});

describe("preWriteEvidenceValues", () => {
  it("holds nothing for a create", () => {
    expect(preWriteEvidenceValues(null)).toEqual([]);
  });

  it("reads the Freshness anchor and every Location commit, first-seen order", () => {
    expect(preWriteEvidenceValues(page({ generated: m1, located: [r, m1, m3] }))).toEqual([
      m1,
      r,
      m3,
    ]);
    // A Revalidation stamp is the anchor; the generation sha is not evidence then.
    expect(preWriteEvidenceValues(page({ generated: m1, verified: m2 }))).toEqual([m2]);
    expect(preWriteEvidenceValues(page({}))).toEqual([]);
  });

  it("keeps an unquoted numeric-looking located_at as the string it was written as", () => {
    const values = preWriteEvidenceValues(page({ generated: m1, located: ["1234e5678901", "1234567"] }));
    expect(values).toEqual([m1, "1234e5678901", "1234567"]);
  });

  it("reads a CRLF Page as it reads an LF one", () => {
    const stamps = { generated: m1, verified: m2, located: [m3, "1234e5678901"] };
    expect(preWriteEvidenceValues(page(stamps, "\r\n"))).toEqual(preWriteEvidenceValues(page(stamps)));
    expect(preWriteEvidenceValues(page(stamps, "\r\n"))).toEqual([m2, m3, "1234e5678901"]);
  });

  it("reads what the frontmatter holds, not text that mentions a key", () => {
    // Line salvage would take this purpose for a Location commit; parsed, it
    // is prose, and a Page describing a newer commit is not holding it.
    const described = [
      "---",
      "title: Stamps",
      `purpose: "Explains why located_at: ${m4} is placement-only"`,
      `generated_at_sha: ${m1}`,
      "references: []",
      "---",
      "",
    ].join("\n");
    expect(preWriteEvidenceValues(described)).toEqual([m1]);
  });

  it("salvages the whole file when the bytes hold no frontmatter block, so a fence-less Page can be reformatted", () => {
    // A reformat exists to give such a Page frontmatter again; refusing it
    // would strand the Page, and any stamp its bytes still name is judged.
    expect(preWriteEvidenceValues("# Just prose\n")).toEqual([]);
    expect(preWriteEvidenceValues("")).toEqual([]);
    expect(preWriteEvidenceValues(`---\ntitle: never closed\ngenerated_at_sha: ${m1}\n`)).toEqual([m1]);
    expect(
      preWriteEvidenceValues(`title: fences lost\ngenerated_at_sha: ${m1}\nreferences:\n  - located_at: ${m3}\n`),
    ).toEqual([m1, m3]);
  });

  it("salvages values line by line from frontmatter YAML rejects", () => {
    const broken = [
      "---",
      "id: 01JPAGE",
      "title: [unclosed",
      `generated_at_sha: ${m1}`,
      `verified_at_sha: "${m2}"`,
      "references:",
      `  - { path: src/a.ts, located_at: ${m3} }`,
      "  - path: src/b.ts",
      `    located_at: '${m4}'`,
      "---",
      "",
      "Body.",
      "",
    ].join("\r\n");
    expect(preWriteEvidenceValues(broken)).toEqual([m2, m3, m4]);
  });

  it("salvages when a stamp key holds something no stamp could be", () => {
    // Parsed, a list under generated_at_sha is no value; the lines still name m3.
    const odd = [
      "---",
      "title: Odd",
      "generated_at_sha: [a, b]",
      "references:",
      "  - path: src/a.ts",
      `    located_at: ${m3}`,
      "---",
      "",
    ].join("\n");
    // The line's text is kept, a malformed value placement allows.
    expect(preWriteEvidenceValues(odd)).toEqual(["[a, b]", m3]);
  });

  it("salvages a stamp followed by a comment as the stamp, never the whole line", () => {
    // The whole rest of the line, `<sha> # stamped by CI`, is no sha, so it
    // would place as malformed and let the sha it holds skip I6.
    const commented = (stamp: string) =>
      ["---", "title: Broken", stamp, "references: [unclosed", "---", ""].join("\n");
    expect(preWriteEvidenceValues(commented(`generated_at_sha: ${m1} # stamped by CI`))).toEqual([m1]);
    expect(preWriteEvidenceValues(commented(`verified_at_sha: "${m2}" # quoted`))).toEqual([m2]);
    expect(preWriteEvidenceValues(commented(`generated_at_sha: '${m3}'\t# tab`))).toEqual([m3]);
    // Nothing but a comment holds no value at all.
    expect(preWriteEvidenceValues(commented("generated_at_sha: # none yet"))).toEqual([]);

    const located = [
      "---",
      "title: [unclosed",
      "references:",
      "  - path: src/a.ts",
      `    located_at: ${m3} # relocated`,
      "  - path: src/b.ts",
      "    located_at: # none",
      `  - { path: src/c.ts, located_at: "${m4}" }`,
      "---",
      "",
    ].join("\r\n");
    expect(preWriteEvidenceValues(located)).toEqual([m3, m4]);
  });

  it("judges a commented stamp it salvaged, refusing one newer than the stamp", async () => {
    const prior = ["---", "title: Broken", `generated_at_sha: ${m3} # stamped by CI`, "references: [unclosed", "---", ""].join(
      "\n",
    );
    const result = await judged({ prior, stamp: m2, fixture: graph({ workTree: workTree("in-repo") }) });
    expect(result).toMatchObject({ ok: false, refusal: { code: "checkout-behind", values: [m3] } });
  });
});
