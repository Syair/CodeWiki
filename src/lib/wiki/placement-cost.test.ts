/**
 * What Evidence placement costs on a feature branch (ADR-0059, "We accept
 * these costs"): in the dogfood golden's full clone at {@link PINNED}, check
 * out a branch forked about 30 commits back on origin/main with one commit of
 * its own, then place every commit value this repository's own wiki stores.
 *
 * HEAD is then on neither trunk line, so every value on a line needs one
 * containment check, the most placement ever asks of git for a read. The cost
 * is logged for the PR body and bounded here: at most two line walks, at most
 * one merge-base per distinct value on a line, and no reachability walk when
 * every value sits on a line.
 */

import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi, type TestContext } from "vitest";
import { driftBaselineSha } from "@/lib/drift/baseline";
import { TRUNK_REMOTE_ENV } from "@/lib/git";
import {
  commit,
  dogfoodClone,
  dogfoodCloneBlocker,
  hermeticScratch,
  scratchGit,
  type HermeticScratch,
} from "@/test/scratch-clones";
import {
  _resetPlacementMemoForTests,
  openEvidencePlacement,
  type EvidencePlacement,
} from "./evidence-placement";
import { freshnessAnchor } from "./lag";
import { WIKI_DIR } from "./layout";
import type { Placement } from "./placement-summary";
import { loadWikiPages } from "./wiki-pages";

/** The golden's pin (freshness-dogfood-golden.test.ts). */
const PINNED = "15c3936a0e75e89206868755b6e979dcf073e71f";
const FORK_BACK = 30;
const TIMEOUT_MS = 300_000;

let scratch: HermeticScratch | null = null;
let blocker: string | null = null;
let run: {
  values: string[];
  placement: EvidencePlacement;
  placed: ReadonlyMap<string, Placement>;
} | null = null;

beforeAll(async () => {
  scratch = await hermeticScratch();
  blocker = await dogfoodCloneBlocker(PINNED);
  if (blocker) return;

  const cwd = await dogfoodClone(PINNED, join(scratch.dir, "codewiki"));
  await scratchGit(cwd, "checkout", "--quiet", "-b", "feature", `origin/main~${FORK_BACK}`);
  await commit(cwd, { "feature.txt": "feature work\n" }, "feature work", 1_790_000_000);

  scratch.stubForCodeUnderTest();
  for (const name of [TRUNK_REMOTE_ENV, "CODEWIKI_TARGET", "CODEWIKI_WIKI_DIR"]) {
    vi.stubEnv(name, undefined);
  }
  _resetPlacementMemoForTests();

  const wikiDir = join(cwd, WIKI_DIR);
  const values = new Set<string>();
  for (const page of await loadWikiPages(wikiDir)) {
    const fm = page.frontmatter;
    if (!fm) continue;
    const anchor = freshnessAnchor(fm);
    if (anchor) values.add(anchor);
    values.add(driftBaselineSha(fm));
    for (const ref of fm.references) if (ref.located_at) values.add(ref.located_at);
  }
  const placement = await openEvidencePlacement({ cwd, wikiDir });
  const placed = await placement.place([...values]);
  run = { values: [...values], placement, placed };
}, TIMEOUT_MS);

afterAll(async () => {
  vi.unstubAllEnvs();
  await scratch?.cleanup();
});

function requireRun(ctx: TestContext): NonNullable<typeof run> {
  if (run) return run;
  const why = `The placement cost needs a full clone at ${PINNED}, but ${blocker ?? "it was not built."}`;
  if (process.env.CI) throw new Error(why);
  console.warn(why);
  return ctx.skip(why);
}

describe("placement cost on a feature branch of the dogfood clone", () => {
  it("stays within two line walks, one merge-base per line value, and no reachability walk", (ctx) => {
    const { values, placement, placed } = requireRun(ctx);
    const byClass = new Map<string, number>();
    for (const value of values) {
      const cls = placed.get(value)?.class ?? "missing";
      byClass.set(cls, (byClass.get(cls) ?? 0) + 1);
    }
    const onLine = new Set(
      [...placed.values()].flatMap((p) => (p.class === "line" || p.class === "newer" ? [p.full] : [])),
    );
    const cost = placement.cost;
    console.info(
      `[placement-cost] ${values.length} distinct values on a branch ${FORK_BACK} back from ` +
        `${placement.facts.basis?.label ?? "no basis"}: ` +
        `${JSON.stringify(Object.fromEntries(byClass))}; cost ${JSON.stringify({ ...cost, ms: Math.round(cost.ms) })}`,
    );

    expect(placement.facts.basis).toMatchObject({ kind: "tracking", ref: "origin/main", tip: PINNED });
    expect(values.length).toBeGreaterThan(0);
    expect(cost.lineWalks).toBeLessThanOrEqual(2);
    expect(cost.ancestorChecks).toBeLessThanOrEqual(onLine.size);
    const offBothLines = [...placed.values()].some((p) => p.class !== "line" && p.class !== "newer");
    if (!offBothLines) expect(cost.reachabilityWalks).toBe(0);
    else expect(cost.reachabilityWalks).toBeLessThanOrEqual(1);
    // Every dogfood value sits on origin's line, so each one was a real
    // containment question rather than a placement failure.
    expect((byClass.get("line") ?? 0) + (byClass.get("newer") ?? 0)).toBe(values.length);
  });
});
