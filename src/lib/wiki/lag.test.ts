/**
 * Lag against the Trunk order (COD-177, ADR-0041).
 *
 * The properties worth pinning are the ones that make Lag honest: it counts
 * only commits after the anchor that touched a cited file, it refuses a number
 * for an anchor it cannot place, and it never caches a Page's Lag across a
 * Revalidation that moved the anchor while the code stood still.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeGit, type TrunkCommit } from "@/lib/git";
import { formatLag, freshnessAnchor, projectPageLag } from "./lag";
import {
  _resetTrunkOrderCacheForTests,
  buildTrunkOrder,
  computeWikiLag,
  measureWikiLag,
  readTrunkTip,
} from "./lag-trunk";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 0, 1);

/** Newest-first, as git emits it. */
const history: TrunkCommit[] = [
  { sha: "aaaa000000000000000000000000000000000000", committedAt: T0 + 20 * DAY, files: ["src/auth.ts"] },
  { sha: "bbbb000000000000000000000000000000000000", committedAt: T0 + 15 * DAY, files: ["docs/readme.md"] },
  { sha: "cccc000000000000000000000000000000000000", committedAt: T0 + 10 * DAY, files: ["src/auth.ts", "src/session.ts"] },
  { sha: "dddd000000000000000000000000000000000000", committedAt: T0 + 5 * DAY, files: ["src/session.ts"] },
  { sha: "eeee000000000000000000000000000000000000", committedAt: T0, files: ["src/auth.ts"] },
];

let cwd: string;
let wikiDir: string;

const git = (commits = history) =>
  createFakeGit({ headSha: "aaaa000", trunkHistory: commits });

beforeEach(async () => {
  _resetTrunkOrderCacheForTests();
  cwd = await mkdtemp(join(tmpdir(), "lag-"));
  wikiDir = join(cwd, ".codewiki");
  await mkdir(wikiDir, { recursive: true });
  await writeFile(join(wikiDir, "policy.json"), JSON.stringify({ trunk: "main" }), "utf8");
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

const order = () =>
  buildTrunkOrder({ cwd, wikiDir, anchors: ["eeee000"], git: git() });

describe("what Lag counts", () => {
  it("counts only commits after the anchor that touched a cited file", async () => {
    const built = (await order())!;

    // Anchored at the oldest commit; three commits follow, two of which touch
    // src/auth.ts. The docs commit is not this Page's business.
    expect(projectPageLag(built, { anchor: "eeee000", files: ["src/auth.ts"] })).toMatchObject({
      kind: "known",
      commits: 2,
    });
  });

  it("counts a commit once however many cited files it touched", async () => {
    const built = (await order())!;

    expect(
      projectPageLag(built, { anchor: "eeee000", files: ["src/auth.ts", "src/session.ts"] }),
    ).toMatchObject({ kind: "known", commits: 3 });
  });

  it("reports zero for a Page anchored at the tip", async () => {
    const built = (await order())!;

    expect(projectPageLag(built, { anchor: "aaaa000", files: ["src/auth.ts"] })).toMatchObject({
      kind: "known",
      commits: 0,
      spanMs: 0,
    });
  });

  it("spans the churn it counted, so the count is never shown bare", async () => {
    const built = (await order())!;
    const lag = projectPageLag(built, { anchor: "eeee000", files: ["src/auth.ts"] });

    expect(lag.kind).toBe("known");
    if (lag.kind !== "known") return;
    // Oldest counted commit is day 10, newest trunk commit day 20.
    expect(lag.spanMs).toBe(10 * DAY);
    expect(formatLag(lag)).toBe("2 commits over 10 days");
  });

  it("matches a short anchor against the full sha git reports", async () => {
    const built = (await order())!;

    expect(projectPageLag(built, { anchor: "cccc", files: ["src/auth.ts"] })).toMatchObject({
      kind: "known",
      commits: 1,
    });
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
  it("refuses an anchor that is not on the first-parent history", async () => {
    const built = (await order())!;

    const lag = projectPageLag(built, { anchor: "f00dfeed", files: ["src/auth.ts"] });

    expect(lag.kind).toBe("unknown");
    if (lag.kind !== "unknown") return;
    // ADR-0040's recovery path, named in the text the user reads.
    expect(lag.reason).toContain("Revalidate or regenerate on main");
  });

  it("refuses a Page with no anchor at all", async () => {
    const built = (await order())!;

    expect(projectPageLag(built, { anchor: null, files: [] })).toMatchObject({
      kind: "unknown",
    });
  });

  it("reports Unknown for every Page when there is no Trunk history", async () => {
    const lags = await computeWikiLag({
      cwd,
      wikiDir,
      pages: [{ key: "a", anchor: "eeee000", files: ["src/auth.ts"] }],
      git: createFakeGit({ headSha: "aaaa000" }),
    });

    expect(lags.get("a")).toMatchObject({ kind: "unknown" });
  });
});

describe("which tip the numbers were measured at", () => {
  it("returns the exact order the projection used, so a summary names that tip", async () => {
    const measured = await measureWikiLag({
      cwd,
      wikiDir,
      pages: [{ key: "a", anchor: "eeee000", files: ["src/auth.ts"] }],
      git: git(),
    });

    expect(measured.order?.trunk).toBe("main");
    expect(measured.order?.tip).toBe(history[0].sha);
    expect(measured.lag.get("a")).toMatchObject({ kind: "known", commits: 2 });
  });

  it("returns no order, and Unknown Lag, when there is no Trunk history", async () => {
    const measured = await measureWikiLag({
      cwd,
      wikiDir,
      pages: [{ key: "a", anchor: "eeee000", files: ["src/auth.ts"] }],
      git: createFakeGit({ headSha: "aaaa000" }),
    });

    expect(measured.order).toBeNull();
    expect(measured.lag.get("a")).toMatchObject({ kind: "unknown" });
  });

  it("names that tip with the clone's Tracking ref, pinned to the tip the walk read", async () => {
    const port = createFakeGit({
      headSha: "aaaa000",
      trunkHistory: history,
      trunk: {
        remoteRefs: ["origin/main", "upstream/main"],
        upstream: "upstream/main",
        tracking: { trackingOnly: 4, localOnly: 0 },
        fetchedAt: T0 + 19 * DAY,
      },
    });
    const compare = vi.spyOn(port, "compareWithTrackingRef");
    const measured = await measureWikiLag({ cwd, wikiDir, pages: [], git: port });

    const tip = await readTrunkTip(cwd, measured.order, { git: port, now: () => T0 + 21 * DAY });

    expect(tip).toEqual({
      trunk: "main",
      tip: history[0].sha,
      tipAt: history[0].committedAt,
      measuredAt: T0 + 21 * DAY,
      tracking: {
        trackingRef: "upstream/main",
        trackingOnly: 4,
        localOnly: 0,
        fetchedAt: T0 + 19 * DAY,
      },
    });
    expect(compare).toHaveBeenCalledWith(cwd, "main", { localSha: history[0].sha });
    expect(await readTrunkTip(cwd, null, { git: port })).toBeNull();
  });
});

describe("what may and may not be cached", () => {
  it("reuses the parsed history while the trunk tip stands still", async () => {
    const port = git();
    const reads = vi.spyOn(port, "firstParentHistory");
    const probes = vi.spyOn(port, "refTips");

    await buildTrunkOrder({ cwd, wikiDir, anchors: ["eeee000"], git: port });
    const before = reads.mock.calls.length;
    const probesBefore = probes.mock.calls.length;
    await buildTrunkOrder({ cwd, wikiDir, anchors: ["eeee000"], git: port });

    // One cheap tip probe on the second call; the walk itself is not re-read.
    expect(probes.mock.calls.length - probesBefore).toBe(1);
    expect(reads.mock.calls.length - before).toBe(0);
  });

  it("answers a shallower walk from the deepest one read at the same tip", async () => {
    // 600 commits: an off-trunk anchor forces the walk past the first 500. The
    // one-Page read after it (a get_page) must not re-walk the shallower 500.
    const long: TrunkCommit[] = Array.from({ length: 600 }, (_, i) => ({
      sha: `${i.toString(16).padStart(4, "0")}${"0".repeat(36)}`,
      committedAt: T0 + (600 - i) * DAY,
      files: ["src/auth.ts"],
    }));
    const port = createFakeGit({ headSha: long[0].sha.slice(0, 7), trunkHistory: long });
    const reads = vi.spyOn(port, "firstParentHistory");

    await buildTrunkOrder({ cwd, wikiDir, anchors: ["f00dfeed"], git: port });
    const before = reads.mock.calls.length;
    const shallow = await buildTrunkOrder({ cwd, wikiDir, anchors: [long[10].sha.slice(0, 7)], git: port });

    // The tip probe is a ref read, not a walk, so nothing walks again.
    expect(reads.mock.calls.length - before).toBe(0);
    // Sliced to the bound this build asked for, so truncation still reads true.
    expect(shallow?.commits).toHaveLength(500);
    expect(shallow?.truncated).toBe(true);
  });

  it("shares one walk between concurrent reads at the same tip", async () => {
    const port = git();
    const reads = vi.spyOn(port, "firstParentHistory");

    await Promise.all([
      buildTrunkOrder({ cwd, wikiDir, anchors: ["eeee000"], git: port }),
      buildTrunkOrder({ cwd, wikiDir, anchors: ["cccc000"], git: port }),
    ]);

    // Every call is a walk: the tip probe reads the ref, not the history.
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("does not cache a Page's Lag across a Revalidation that moved its anchor", async () => {
    // The forbidden cache in ADR-0041: the code sha stands still while
    // Revalidation advances the anchor, so a tip-keyed Lag cache would return
    // the old number with full confidence.
    const port = git();
    const page = { key: "auth", files: ["src/auth.ts"] };

    const before = await computeWikiLag({
      cwd, wikiDir, git: port,
      pages: [{ ...page, anchor: "eeee000" }],
    });
    const after = await computeWikiLag({
      cwd, wikiDir, git: port,
      pages: [{ ...page, anchor: "cccc000" }],
    });

    expect(before.get("auth")).toMatchObject({ commits: 2 });
    expect(after.get("auth")).toMatchObject({ commits: 1 });
  });
});
