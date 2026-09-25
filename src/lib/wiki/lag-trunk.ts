/**
 * The one git pass **Lag** counts against (ADR-0041, COD-177).
 *
 * Split from `lag.ts` because that module is reached from the drift dashboard
 * and the Page banner, both Client Components: a value import of the GitPort
 * there would pull `node:child_process` into the browser bundle. Everything
 * here is server-only; everything pure — the types, the projection, the
 * formatting — stays in `lag.ts`.
 */

import { systemGit, type GitPort, type TrunkCommit } from "@/lib/git";
import type { TrunkTip } from "./freshness-summary";
import { resolveTrunk } from "./policy";
import { indexTrunkOrder, positionOf, projectPageLag, type PageLag, type TrunkOrder } from "./lag";

/** Commits walked when no anchor resolves — enough to answer "a lot". */
const UNRESOLVED_WALK_LIMIT = 500;
/** Head-room past the oldest resolvable anchor, so its own position is found. */
const WALK_SLACK = 50;

/**
 * The deepest walk read at a tip, per (cwd, trunk). Held as a promise so
 * concurrent reads share one walk rather than racing their own.
 */
type CacheEntry = { tip: string; limit: number; walk: Promise<TrunkCommit[] | null> };
const historyCache = new Map<string, CacheEntry>();

/** Test seam: drop the in-process parsed-history memo. */
export function _resetTrunkOrderCacheForTests(): void {
  historyCache.clear();
}

/**
 * Build (or reuse) the Trunk order deep enough to place every given anchor.
 *
 * The walk grows in one retry rather than reading all history up front: the
 * common case is anchors within the last few hundred commits, and a repository
 * with years of history should not pay for them. An anchor still absent after
 * the retry is genuinely off-trunk — ADR-0040's recovery path, not a deeper
 * walk.
 */
export async function buildTrunkOrder(input: {
  cwd: string;
  wikiDir: string;
  /** Page anchors that must be placeable; bounds the walk. */
  anchors: readonly string[];
  git?: GitPort;
}): Promise<TrunkOrder | null> {
  const git = input.git ?? systemGit;
  const trunk = await resolveTrunk({ cwd: input.cwd, wikiDir: input.wikiDir, git });
  if (!trunk.ok) return null;

  // One cheap probe per build: the tip is what makes reusing a walk safe, since
  // a new commit moves it. Every depth this build asks for is keyed on it, and
  // every walk is pinned to it, so a commit landing between the probe and a
  // walk cannot hand back a line from a tip the key never named.
  const ref = `refs/heads/${trunk.trunk}`;
  const tips = await git.refTips(input.cwd, [ref]);
  const tip = tips.ok ? tips.value.get(ref) : undefined;
  if (!tip) return null;

  const wanted = new Set(
    input.anchors.map((anchor) => anchor.trim().toLowerCase()).filter(Boolean),
  );
  let limit = Math.max(UNRESOLVED_WALK_LIMIT, wanted.size + WALK_SLACK);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const commits = await readHistory(git, input.cwd, trunk.trunk, tip, limit);
    if (!commits) return null;
    const order = indexTrunkOrder(trunk.trunk, commits, commits.length >= limit);
    const unplaced = [...wanted].filter((anchor) => positionOf(order, anchor) === null);
    if (unplaced.length === 0 || !order.truncated) return order;
    limit *= 4;
  }
  const commits = await readHistory(git, input.cwd, trunk.trunk, tip, limit);
  return commits ? indexTrunkOrder(trunk.trunk, commits, commits.length >= limit) : null;
}

/**
 * Read `limit` commits of history at `tip`, from the memo when it can answer.
 *
 * The memo keeps the *deepest* walk read at the tip and answers any shallower
 * bound by slicing it, so a single-Page read after a wiki-wide one (or after an
 * off-trunk anchor forced the walk deeper) re-reads nothing; only a deeper
 * bound or a moved tip walks again. A walk that stopped short of its own bound
 * reached the root, so it answers every bound.
 */
async function readHistory(
  git: GitPort,
  cwd: string,
  trunk: string,
  tip: string,
  limit: number,
): Promise<TrunkCommit[] | null> {
  const cacheKey = `${cwd}\u0000${trunk}`;
  const cached = historyCache.get(cacheKey);
  if (cached && cached.tip === tip) {
    const commits = await cached.walk.catch(() => null);
    if (commits && (cached.limit >= limit || commits.length < cached.limit)) {
      return commits.slice(0, limit);
    }
  }

  const walk = git
    .firstParentHistory(cwd, { tip, limit })
    .then((answer) => (answer.ok ? answer.value : null));
  const current = historyCache.get(cacheKey);
  if (!current || current.tip !== tip || current.limit < limit) {
    historyCache.set(cacheKey, { tip, limit, walk });
  }
  // A failed walk must not answer the next read; that one should retry.
  const forget = () => {
    if (historyCache.get(cacheKey)?.walk === walk) historyCache.delete(cacheKey);
  };
  const commits = await walk.catch((err: unknown) => {
    forget();
    throw err;
  });
  if (commits === null) {
    forget();
    return null;
  }
  return commits.slice(0, limit);
}

type LagInput<T> = { cwd: string; wikiDir: string; pages: readonly T[]; git?: GitPort };
type LagPage = { key: string; anchor: string | null | undefined; files: readonly string[] };

/** A whole-corpus Lag projection together with the order it was counted on. */
export type WikiLagMeasurement = {
  /**
   * The exact Trunk order every Lag in `lag` was projected against; null when
   * there is none. Returned rather than re-derived, because a second tip probe
   * could land on a newer commit and name a tip these numbers never saw.
   */
  order: TrunkOrder | null;
  lag: Map<string, PageLag>;
};

/**
 * Project Lag for a whole corpus in one pass — the unit ADR-0041 mandates —
 * and keep the order it was counted on, for a surface that must say which
 * trunk tip its numbers were measured at (the drift dashboard's summary).
 */
export async function measureWikiLag<T extends LagPage>(
  input: LagInput<T>,
): Promise<WikiLagMeasurement> {
  const anchors = input.pages
    .map((page) => page.anchor)
    .filter((anchor): anchor is string => Boolean(anchor));
  const order = await buildTrunkOrder({
    cwd: input.cwd,
    wikiDir: input.wikiDir,
    anchors,
    ...(input.git ? { git: input.git } : {}),
  });
  const lag = new Map<string, PageLag>();
  if (!order) {
    for (const page of input.pages) {
      lag.set(page.key, {
        kind: "unknown",
        reason:
          "No Trunk history is available here — Lag is defined against committed " +
          "trunk commits, and this target has none CodeWiki can read.",
      });
    }
    return { order: null, lag };
  }
  for (const page of input.pages) lag.set(page.key, projectPageLag(order, page));
  return { order, lag };
}

/**
 * The tip a {@link WikiLagMeasurement} was counted at, as the wiki freshness
 * summary names it; null without a Trunk order.
 *
 * The Tracking-ref comparison is read, never fetched (ADR-0040): the clone's
 * Tracking ref as its last `git fetch` left it, to explain why another
 * clone's Lag differs, never to count against. Its local side is pinned to
 * the tip the Lag walk read, so a commit landing mid-render cannot make the
 * sentence describe a different commit from the one the strip names.
 * `measuredAt` is taken here, once, so the fetch age reads the same in the
 * server render and its hydration.
 */
export async function readTrunkTip(
  cwd: string,
  order: TrunkOrder | null,
  opts: { git?: GitPort; now?: () => number } = {},
): Promise<TrunkTip | null> {
  const tipCommit = order?.commits[0];
  if (!order || !tipCommit) return null;
  const git = opts.git ?? systemGit;
  return {
    trunk: order.trunk,
    tip: order.tip,
    tipAt: tipCommit.committedAt,
    measuredAt: (opts.now ?? Date.now)(),
    tracking: await git.compareWithTrackingRef(cwd, order.trunk, { localSha: order.tip }),
  };
}

/**
 * Project Lag for a whole corpus in one pass — the unit ADR-0041 mandates.
 * Returns a map keyed by whatever `key` each input carries.
 */
export async function computeWikiLag<T extends LagPage>(
  input: LagInput<T>,
): Promise<Map<string, PageLag>> {
  return (await measureWikiLag(input)).lag;
}
