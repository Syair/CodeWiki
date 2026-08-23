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
import { formatLag, projectPageLag } from "./lag";
import {
  _resetTrunkOrderCacheForTests,
  buildTrunkOrder,
  computeWikiLag,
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

describe("what may and may not be cached", () => {
  it("reuses the parsed history while the trunk tip stands still", async () => {
    const port = git();
    const reads = vi.spyOn(port, "firstParentHistory");

    await buildTrunkOrder({ cwd, wikiDir, anchors: ["eeee000"], git: port });
    const before = reads.mock.calls.length;
    await buildTrunkOrder({ cwd, wikiDir, anchors: ["eeee000"], git: port });

    // One cheap tip probe on the second call; the walk itself is not re-read.
    expect(reads.mock.calls.length - before).toBe(1);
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
