/**
 * The dogfood verdict golden: every Freshness verdict this repository's own
 * wiki gets on a full clone pinned at {@link PINNED}, composed the way the
 * drift dashboard composes it (the Drift sweep, then one `measureWikiLag`
 * pass, then `freshnessVerdict` per row).
 *
 * Evidence placement (ADR-0059) changes which References are compared and on
 * which Trunk basis Lag is counted. On a full clone whose every evidence value
 * sits on the trunk line, none of that may move a verdict: tone, headline,
 * reason, recommendation, alternates and the Lag wording all keep their bytes.
 * The file was generated on the code from before that work, so any later
 * commit that reproduces it has proven exactly that.
 *
 * The clone holds only {@link PINNED}'s history, not the source repository's
 * other branches, so the result is the same on every machine that has the
 * commit. A deliberate verdict change regenerates the file with
 * `UPDATE_GOLDEN=1` and a reviewed diff.
 *
 * The same clone also measures what placement costs on a feature branch
 * (the last describe). That case lives here rather than in a file of its own
 * so the suite clones this repository's history once, not twice: a second
 * clone is the most expensive fixture in the suite, and its git work adds to
 * the contention that pushes unrelated tests toward their 5s in a full run.
 * It branches off in a linked worktree, after every golden read, so the
 * golden's checkout never moves.
 */

import { readFile, mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi, type TestContext } from "vitest";
import { sweepDrift } from "@/lib/drift";
import { driftBaselineSha } from "@/lib/drift/baseline";
import { splitPage } from "@/lib/drift/frontmatter";
import { TRUNK_REMOTE_ENV } from "@/lib/git";
import {
  commit,
  dogfoodClone,
  dogfoodCloneBlocker,
  hermeticScratch,
  scratchGit,
  type HermeticScratch,
} from "@/test/scratch-clones";
import { driftDashboardPages, type DriftDashboardRow } from "./drift-payload";
import {
  _resetPlacementMemoForTests,
  openEvidencePlacement,
  type EvidencePlacement,
} from "./evidence-placement";
import { WIKI_DIR } from "./layout";
import { formatLag, freshnessAnchor, type PageLag } from "./lag";
import { _resetTrunkOrderCacheForTests, measureWikiLag } from "./lag-trunk";
import { readPageFreshness } from "./page-freshness";
import { checkoutRemedy, type Placement } from "./placement-summary";
import { resolveFreshnessThresholds } from "./policy";
import { readPage } from "./read";
import type { WikiTarget } from "./target";
import { loadWikiPages } from "./wiki-pages";

/** origin/main when the golden was generated (#115). */
const PINNED = "15c3936a0e75e89206868755b6e979dcf073e71f";
const GOLDEN = fileURLToPath(new URL("./__golden__/dogfood-verdicts.json", import.meta.url));
/** A cold sweep parses every cited file with tree-sitter; Windows CI is slow at it. */
const TIMEOUT_MS = 300_000;
const SPOT_CHECKS = 10;

/**
 * One Page's line in the golden. Only the fields the byte-identity invariant
 * pins go in: a field the verdict gains later is asserted beside the file, not
 * inside it, so the same bytes stay comparable before and after.
 */
type GoldenEntry = {
  slug: string;
  state: string;
  /** What get_page reports as `lag`: the phrase, or why there is none. */
  lag: string;
  tone: string;
  headline: string;
  reason: string;
  recommended: string | null;
  alternates: string[];
};

type Fixture = {
  target: WikiTarget;
  /** The full composed rows, for assertions about fields outside the file. */
  rows: DriftDashboardRow[];
  entries: GoldenEntry[];
  serialized: string;
};

function lagText(lag: PageLag): string {
  return lag.kind === "known" ? formatLag(lag) : lag.reason;
}

function goldenEntry(row: DriftDashboardRow): GoldenEntry {
  const { verdict } = row;
  return {
    slug: row.slug,
    state: row.state,
    lag: lagText(verdict.lag),
    tone: verdict.tone,
    headline: verdict.headline,
    reason: verdict.reason,
    recommended: verdict.recommended,
    alternates: [...verdict.alternates],
  };
}

/** Code-unit order, not localeCompare: the file must sort alike on every machine. */
function bySlug(a: { slug: string }, b: { slug: string }): number {
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
}

/**
 * The drift dashboard's composition (wiki/drift/page.tsx), minus the render:
 * Lag is measured on the placement the sweep opened, as the route does.
 */
async function composeDashboardRows(target: WikiTarget): Promise<DriftDashboardRow[]> {
  const loaded = await loadWikiPages(target.wikiDir);
  const sweep = await sweepDrift({ target, selection: { kind: "all" }, pages: loaded, cached: true });
  if (!sweep.ok) throw new Error(`The Drift sweep failed: ${sweep.message}`);
  const { lag } = await measureWikiLag({
    placement: sweep.placement,
    pages: sweep.pages.map((page) => ({
      key: page.slug,
      anchor: freshnessAnchor(page),
      files: page.refs.map((ref) => ref.ref.path),
    })),
  });
  const thresholds = await resolveFreshnessThresholds(target.wikiDir);
  return driftDashboardPages(sweep.pages, { lag, thresholds });
}

/**
 * The Pages to re-read one at a time: the first of every distinct verdict, so
 * each branch the wiki exercises is covered, then evenly spaced others.
 */
function spotCheckSlugs(entries: readonly GoldenEntry[], count: number): string[] {
  const picked = new Set<string>();
  const kinds = new Set<string>();
  for (const entry of entries) {
    if (picked.size >= count) break;
    const kind = `${entry.state}\u0000${entry.headline}`;
    if (kinds.has(kind)) continue;
    kinds.add(kind);
    picked.add(entry.slug);
  }
  const rest = entries.filter((entry) => !picked.has(entry.slug));
  const need = Math.min(count - picked.size, rest.length);
  for (let index = 0; index < need; index += 1) {
    picked.add(rest[Math.floor((index * rest.length) / need)]!.slug);
  }
  return [...picked].sort();
}

let scratch: HermeticScratch | null = null;
let blocker: string | null = null;
let fixture: Fixture | null = null;
/** The pinned clone, once built and checked; null when the blocker stopped it. */
let clone: string | null = null;

beforeAll(async () => {
  scratch = await hermeticScratch();
  blocker = await dogfoodCloneBlocker(PINNED);
  if (blocker) return;

  const cwd = await dogfoodClone(PINNED, join(scratch.dir, "codewiki"));
  // The state every verdict below is a function of, checked rather than
  // assumed: a clone that came out different would make the diff meaningless.
  const tips = await scratchGit(cwd, "rev-parse", "HEAD", "refs/heads/main", "refs/remotes/origin/main");
  expect(tips.split(/\r?\n/).filter(Boolean)).toEqual([PINNED, PINNED, PINNED]);
  expect((await scratchGit(cwd, "symbolic-ref", "HEAD")).trim()).toBe("refs/heads/main");
  expect((await scratchGit(cwd, "rev-parse", "--is-shallow-repository")).trim()).toBe("false");
  expect(await scratchGit(cwd, "status", "--porcelain", "--untracked-files=normal")).toBe("");

  scratch.stubForCodeUnderTest();
  // A contributor's shell must not pick the Tracking ref or the target.
  for (const name of [TRUNK_REMOTE_ENV, "CODEWIKI_TARGET", "CODEWIKI_WIKI_DIR"]) {
    vi.stubEnv(name, undefined);
  }
  _resetTrunkOrderCacheForTests();

  clone = cwd;
  const target: WikiTarget = { cwd, wikiDir: join(cwd, WIKI_DIR) };
  const rows = await composeDashboardRows(target);
  const entries = rows.map(goldenEntry).sort(bySlug);
  const serialized = `${JSON.stringify({ commit: PINNED, pages: entries }, null, 2)}\n`;
  fixture = { target, rows, entries, serialized };
}, TIMEOUT_MS);

afterAll(async () => {
  vi.unstubAllEnvs();
  await scratch?.cleanup();
});

/** Fails under CI, where the check job must have the history; skips, loudly, elsewhere. */
function requireFixture(ctx: TestContext): Fixture {
  if (fixture) return fixture;
  const why =
    `The dogfood golden needs a full clone at ${PINNED}, but ${blocker ?? "the clone was not built."}`;
  if (process.env.CI) throw new Error(why);
  console.warn(why);
  return ctx.skip(why);
}

describe("dogfood Freshness verdicts on a full clone at the pinned commit", () => {
  it("reproduce the golden byte for byte", async (ctx) => {
    const { serialized, entries } = requireFixture(ctx);
    expect(entries.length).toBeGreaterThan(0);
    // A path in a verdict would make the file depend on where it was run.
    expect(serialized).not.toContain(basename(scratch!.dir));

    if (process.env.UPDATE_GOLDEN === "1") {
      if (process.env.CI) throw new Error("UPDATE_GOLDEN is refused under CI: regenerate locally and review the diff.");
      await mkdir(dirname(GOLDEN), { recursive: true });
      await writeFile(GOLDEN, serialized, "utf8");
    }

    const expected = await readFile(GOLDEN).catch((err: unknown) => {
      throw new Error(
        `No golden at ${GOLDEN} (${err instanceof Error ? err.message : String(err)}). ` +
          `Generate it with UPDATE_GOLDEN=1 on the code it is meant to pin.`,
      );
    });
    // The string comparison is for a readable diff; the byte one is the claim.
    expect(expected.toString("utf8")).toBe(serialized);
    expect(Buffer.compare(expected, Buffer.from(serialized, "utf8"))).toBe(0);
  }, TIMEOUT_MS);

  it("read the same one Page at a time through the per-Page composition", async (ctx) => {
    const { target, entries } = requireFixture(ctx);
    const slugs = spotCheckSlugs(entries, SPOT_CHECKS);
    expect(slugs).toHaveLength(Math.min(SPOT_CHECKS, entries.length));

    const bySlugEntry = new Map(entries.map((entry) => [entry.slug, entry]));
    const actual: GoldenEntry[] = [];
    const expected: GoldenEntry[] = [];
    for (const slug of slugs) {
      // get_page's read (mcp/operations.ts): the Page's own source, split and
      // validated, then readPageFreshness, which the reader route reads too.
      const raw = await readPage(slug, target.wikiDir);
      const split = raw ? splitPage(raw.source) : null;
      if (!split) throw new Error(`Page ${slug} does not parse, yet the sweep composed it.`);
      const { drift, lag, verdict } = await readPageFreshness(target, {
        key: slug,
        frontmatter: split.frontmatter,
      });
      actual.push({
        slug,
        state: drift.state,
        lag: lagText(lag),
        tone: verdict.tone,
        headline: verdict.headline,
        reason: verdict.reason,
        recommended: verdict.recommended,
        alternates: [...verdict.alternates],
      });
      expected.push(bySlugEntry.get(slug)!);
    }
    expect(actual).toEqual(expected);
  }, TIMEOUT_MS);

  it("owe no Page a Checkout remedy in its verdict, nor an action only a human may take", async (ctx) => {
    // Fields the golden file leaves out, asserted over the same composed
    // rows: on a full clone at the trunk tip, this checkout judges every Page,
    // and with no evidence missing no action waits on a human (ADR-0059).
    const { rows } = requireFixture(ctx);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((row) => row.verdict.remedy !== null).map((row) => row.slug)).toEqual([]);
    expect(rows.filter((row) => row.verdict.humanOnly.length > 0).map((row) => row.slug)).toEqual([]);
    expect(rows.filter((row) => row.placement.missing.length > 0).map((row) => row.slug)).toEqual([]);
  }, TIMEOUT_MS);

  it("place every Page's evidence on the trunk, so nothing is held back uncompared", async (ctx) => {
    // The fields the golden file leaves out (ADR-0059): on this clone no
    // evidence value is newer than HEAD or past a shallow boundary, and git
    // answered every placement question, so no Reference went uncompared and
    // no Page is owed a Checkout remedy.
    const { rows } = requireFixture(ctx);
    const held = rows.flatMap((row) => {
      const problems = [
        checkoutRemedy(row.placement) ? `remedy ${checkoutRemedy(row.placement)}` : null,
        !row.unreadable && row.placement.incomplete ? "incomplete placement" : null,
        !row.unreadable && row.placement.trunk !== "main" ? `trunk ${row.placement.trunk}` : null,
        ...row.refs.map((ref) => (ref.notCompared ? `not compared: ${ref.ref.path}` : null)),
      ].filter((problem) => problem !== null);
      return problems.length ? [{ slug: row.slug, problems }] : [];
    });
    expect(held).toEqual([]);
  }, TIMEOUT_MS);
});

/**
 * What Evidence placement costs on a feature branch (ADR-0059, "We accept
 * these costs"): off the pinned clone, a branch forked
 * {@link FORK_BACK} commits back on origin/main with one commit of its own,
 * placing every commit value this repository's own wiki stores there.
 *
 * HEAD is then on neither trunk line, the most placement ever asks of git for
 * a read: containment in HEAD can no longer be read off HEAD's position. The
 * fork point is on origin's first-parent line, so one `merge-base` there
 * gives the position instead, and no value needs a check of its own. The cost
 * is logged for the PR body and bounded here: at most two line walks, at most
 * one merge base per line and no per-value check, and no reachability walk
 * when every value sits on a line.
 *
 * The branch is a linked worktree of the golden's clone. It shares that
 * clone's objects and refs (so its basis, origin/main at {@link PINNED}, is
 * the one a separate clone would read), but has its own HEAD and work tree,
 * so the checkout every golden verdict above was read from never moves.
 */
const FORK_BACK = 30;

describe("placement cost on a feature branch of the dogfood clone", () => {
  let cost: {
    values: string[];
    placement: EvidencePlacement;
    placed: ReadonlyMap<string, Placement>;
  } | null = null;

  beforeAll(async () => {
    if (!clone || !scratch) return;
    const cwd = join(scratch.dir, "feature");
    await scratchGit(clone, "worktree", "add", "--quiet", "-b", "feature", cwd, `origin/main~${FORK_BACK}`);
    await commit(cwd, { "feature.txt": "feature work\n" }, "feature work", 1_790_000_000);
    // Lines the golden's reads memoized would hide the walks being counted.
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
    cost = { values: [...values], placement, placed };
  }, TIMEOUT_MS);

  it("stays within two line walks, one merge base per line, and no reachability walk", (ctx) => {
    if (!cost) {
      // Skips, loudly, or fails under CI, when the clone could not be built.
      requireFixture(ctx);
      throw new Error("The feature branch was never placed.");
    }
    const { values, placement, placed } = cost;
    const byClass = new Map<string, number>();
    for (const value of values) {
      const cls = placed.get(value)?.class ?? "missing";
      byClass.set(cls, (byClass.get(cls) ?? 0) + 1);
    }
    const onLine = new Set(
      [...placed.values()].flatMap((p) => (p.class === "line" || p.class === "newer" ? [p.full] : [])),
    );
    const spent = placement.cost;
    console.info(
      `[placement-cost] ${values.length} distinct values on a branch ${FORK_BACK} back from ` +
        `${placement.facts.basis?.label ?? "no basis"}: ` +
        `${JSON.stringify(Object.fromEntries(byClass))}; cost ${JSON.stringify({ ...spent, ms: Math.round(spent.ms) })}`,
    );

    expect(placement.facts.basis).toMatchObject({ kind: "tracking", ref: "origin/main", tip: PINNED });
    expect(values.length).toBeGreaterThan(0);
    expect(spent.lineWalks).toBeLessThanOrEqual(2);
    expect(spent.mergeBases).toBeLessThanOrEqual(2);
    // The merge base lies on origin's line, so it decides every value there.
    expect(spent.ancestorChecks).toBe(0);
    expect(spent.mergeBases).toBeLessThanOrEqual(onLine.size);
    const offBothLines = [...placed.values()].some((p) => p.class !== "line" && p.class !== "newer");
    if (!offBothLines) expect(spent.reachabilityWalks).toBe(0);
    else expect(spent.reachabilityWalks).toBeLessThanOrEqual(1);
    // Every dogfood value sits on origin's line, so each one was a real
    // containment question rather than a placement failure.
    expect((byClass.get("line") ?? 0) + (byClass.get("newer") ?? 0)).toBe(values.length);
  }, TIMEOUT_MS);
});
