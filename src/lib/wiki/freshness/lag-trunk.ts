/**
 * The one git pass **Lag** counts against (ADR-0041, COD-177), on the **Trunk
 * basis** an **Evidence placement** read (ADR-0059).
 *
 * Split from `lag.ts` because that module is reached from the drift dashboard
 * and the Page banner, both Client Components: a value import of the GitPort
 * there would pull `node:child_process` into the browser bundle. Everything
 * here is server-only; everything pure — the types, the projection, the
 * wording, the formatting — stays in `lag.ts`.
 *
 * Nothing here resolves a trunk or reads a ref. Every entry point takes the
 * placement the request already opened and walks `facts.basis.tip`, the full
 * sha placement read, so the order, the basis label, the sweep's rows and HEAD
 * name one set of refs however they move mid-request. Page anchors never reach
 * git: they are placed, then looked up in the walk's own output.
 */

import {
  DIFF_MERGES_FLOOR,
  gitAtLeast,
  systemGit,
  type GitAnswer,
  type GitPort,
  type TrunkCommit,
} from "@/lib/git";
import type { CloneFacts, EvidencePlacement, TrunkBasis } from "@/lib/wiki/placement/evidence-placement";
import type { TrunkBasisReading } from "./freshness-summary";
import {
  anchorPosition,
  indexTrunkOrder,
  isWrongRepository,
  lagUnknown,
  projectPageLag,
  type PageLag,
  type TrunkOrder,
  type UnknownLag,
} from "./lag";
import type { Placement } from "@/lib/wiki/placement/placement-summary";

/** Commits walked when no anchor is placed deeper — enough to answer "a lot". */
const UNRESOLVED_WALK_LIMIT = 500;
/** Head-room past the deepest placed anchor, so its own position is read. */
const WALK_SLACK = 50;

/**
 * The deepest walk read at a basis tip, per (common dir, working directory,
 * basis ref). The working directory is part of the key because a walk's
 * touched files are relative to it (the GitPort's one path vocabulary): two
 * source roots in one clone walk the same commits and name different paths.
 * Held as a promise so concurrent reads share one walk rather than racing
 * their own. An entry answers only for its own tip and shallow digest: a moved
 * tip, or a `git fetch --unshallow` or `--deepen` that leaves the tip where it
 * was but changes the line under it, walks again.
 */
type CacheEntry = {
  tip: string;
  shallowKey: string;
  limit: number;
  walk: Promise<GitAnswer<TrunkCommit[]>>;
};
const historyCache = new Map<string, CacheEntry>();

/** Test seam: drop the in-process parsed-history memo. */
export function _resetTrunkOrderCacheForTests(): void {
  historyCache.clear();
}

/** A built order with the placement of every anchor it was built for, or why none was. */
type TrunkOrderResult =
  | { ok: true; order: TrunkOrder; anchors: ReadonlyMap<string, Placement> }
  | { ok: false; failure: UnknownLag };

/** `2.31.0`: the numbers alone, whatever vendor suffix `git version` printed. */
function versionText(version: NonNullable<CloneFacts["gitVersion"]>): string {
  return `${version.major}.${version.minor}.${version.patch}`;
}

/**
 * Why this clone offers no walk at all, decided from its facts with no git
 * call; null when it does. A clone without a basis reads no-trunk, unless the
 * tips or the trunk's refs could not be read, which is a git failure and never
 * proof of no trunk, or the wiki's `code.root` rules the clone out.
 * An unknown git version counts as too old: the floor guards an option the
 * walk passes, which may be relied on only where it is proven present.
 */
function unwalkable(facts: CloneFacts): UnknownLag | null {
  if (!facts.basis) {
    // A clone of another repository says so first, whatever else kept it
    // from a basis: one whose own trunk has another name has none, and "no
    // trunk" would send the reader looking for one (ADR-0059:27). With a
    // basis, each Page reads it from its anchor's placement (projectPageLag).
    if (facts.identityError) {
      return lagUnknown("wrong-repository", { identityError: facts.identityError });
    }
    if (facts.tipsFailure === "git-timed-out") return lagUnknown("git-timed-out", { basis: null });
    if (facts.tipsFailure) return lagUnknown("failed", { basis: null });
    // A trunk ref git could not settle is not proof of no trunk either.
    const probe = facts.trunkProbeFailure;
    if (probe?.kind === "unanswered" && probe.cause === "git-timed-out") {
      return lagUnknown("git-timed-out", { basis: null });
    }
    if (probe) return lagUnknown("failed", { basis: null });
    return lagUnknown("no-trunk", { configError: facts.trunkNotFound ? null : facts.configError });
  }
  if (!gitAtLeast(facts.gitVersion, DIFF_MERGES_FLOOR)) {
    return lagUnknown("git-too-old", {
      floor: DIFF_MERGES_FLOOR.join("."),
      version: facts.gitVersion ? versionText(facts.gitVersion) : null,
    });
  }
  // `log --name-only` reads every walked commit's tree; in a treeless or
  // unrecognised partial clone that is a lazy fetch below git 2.45 and a
  // failure above it, so the filter decides, the same on every version.
  // Filters git could not list gate the walk just as closed, but the reason
  // is that read's failure, never a partial clone to re-clone.
  if (!facts.history.trees) {
    if (facts.filtersFailure === "git-timed-out") return lagUnknown("git-timed-out", { basis: null });
    if (facts.filtersFailure) return lagUnknown("failed", { basis: null });
    return lagUnknown("history-unreadable", { filters: facts.partialFilters });
  }
  return null;
}

function walkFailure(cause: "git-timed-out" | "git-failed", basis: TrunkBasis): UnknownLag {
  return cause === "git-timed-out"
    ? lagUnknown("git-timed-out", { basis: basis.label })
    : lagUnknown("failed", { basis: basis.label });
}

/**
 * Build (or reuse) the Trunk order on the placement's basis, deep enough to
 * give every anchor placement put on the basis line its position.
 *
 * The first bound comes from placement, which has already walked the basis
 * line unbounded: the deepest anchor on it, plus slack. The walk then grows as
 * it always has, in up to two retries rather than reading all history up
 * front, while it was cut short and some anchor holds no position in it. That
 * includes an anchor placement already put off the basis line, which no depth
 * will place: its Lag reads off-line either way, but "within the commits
 * read" hedges that text on how deep the walk went, and the hedge must fall
 * where it always has, past the third walk, not past the first. P8 drops the
 * retry and settles that wording. An anchor of a clone that is another
 * repository (`wrong-repository`) grows nothing: its Lag has no hedge to
 * word, and no depth of that repository's trunk would ever hold it.
 */
export async function buildTrunkOrder(input: {
  placement: EvidencePlacement;
  /** Page anchors as the Pages store them. */
  anchors: readonly string[];
  git?: GitPort;
}): Promise<TrunkOrderResult> {
  const { facts } = input.placement;
  const blocked = unwalkable(facts);
  if (blocked) return { ok: false, failure: blocked };
  const basis = facts.basis;
  if (!basis) return { ok: false, failure: lagUnknown("failed", { basis: null }) };
  const git = input.git ?? systemGit;

  const distinct = [...new Set(input.anchors.filter(Boolean))];
  const anchors = await input.placement.place(distinct);
  const fulls: string[] = [];
  for (const placed of anchors.values()) {
    if (placed.class === "line" || placed.class === "newer") fulls.push(placed.full);
  }
  let deepest = -1;
  for (const index of (await input.placement.basisPositions(fulls)).values()) {
    deepest = Math.max(deepest, index);
  }

  let limit = Math.max(UNRESOLVED_WALK_LIMIT, deepest + WALK_SLACK);
  for (let attempt = 0; ; attempt += 1) {
    const read = await readHistory(git, facts, basis, limit);
    if (!read.ok) return { ok: false, failure: walkFailure(read.cause, basis) };
    const order = indexTrunkOrder(
      basis,
      read.value,
      read.value.length >= limit,
      facts.identityError,
    );
    const found = distinct.every(
      (anchor) =>
        isWrongRepository(anchors.get(anchor)) ||
        anchorPosition(order, anchor, anchors.get(anchor)) !== null,
    );
    if (attempt === 2 || found || !order.truncated) return { ok: true, order, anchors };
    limit *= 4;
  }
}

/**
 * Read `limit` commits of the basis line, from the memo when it can answer.
 *
 * The memo keeps the *deepest* walk read at the tip and answers any shallower
 * bound by slicing it, so a single-Page read after a wiki-wide one (or after an
 * unplaced anchor forced the walk deeper) re-reads nothing; only a deeper
 * bound, a moved tip or a changed shallow digest walks again. A walk that
 * stopped short of its own bound reached the root, so it answers every bound.
 * Without a common dir the clone's identity is unread, and nothing is kept.
 */
async function readHistory(
  git: GitPort,
  facts: CloneFacts,
  basis: TrunkBasis,
  limit: number,
): Promise<GitAnswer<TrunkCommit[]>> {
  const { tip } = basis;
  const { shallowKey } = facts;
  const walkOnce = () => git.firstParentHistory(facts.cwd, { tip, limit });
  if (!facts.commonDir) return sliced(await walkOnce(), limit);

  const cacheKey = `${facts.commonDir}\u0000${facts.cwd}\u0000${basis.fullRef}`;
  const answers = (entry: CacheEntry | undefined): entry is CacheEntry =>
    entry !== undefined && entry.tip === tip && entry.shallowKey === shallowKey;
  const cached = historyCache.get(cacheKey);
  if (answers(cached)) {
    const answer = await cached.walk.catch(() => null);
    if (answer?.ok && (cached.limit >= limit || answer.value.length < cached.limit)) {
      return sliced(answer, limit);
    }
  }

  const walk = walkOnce();
  const current = historyCache.get(cacheKey);
  if (!answers(current) || current.limit < limit) {
    historyCache.set(cacheKey, { tip, shallowKey, limit, walk });
  }
  // A failed walk must not answer the next read; that one should retry.
  const forget = () => {
    if (historyCache.get(cacheKey)?.walk === walk) historyCache.delete(cacheKey);
  };
  const answer = await walk.catch((err: unknown) => {
    forget();
    throw err;
  });
  if (!answer.ok) forget();
  return sliced(answer, limit);
}

function sliced(answer: GitAnswer<TrunkCommit[]>, limit: number): GitAnswer<TrunkCommit[]> {
  return answer.ok ? { ok: true, value: answer.value.slice(0, limit) } : answer;
}

type LagInput<T> = {
  /** The request's one placement: its basis is walked and its facts label the result. */
  placement: EvidencePlacement;
  pages: readonly T[];
  git?: GitPort;
};
type LagPage = { key: string; anchor: string | null | undefined; files: readonly string[] };

/** A whole-corpus Lag projection together with the order it was counted on. */
type WikiLagMeasurement = {
  /**
   * The exact Trunk order every Lag in `lag` was projected against; null when
   * there is none. Returned rather than re-derived, because a second read
   * could land on a newer commit and name a tip these numbers never saw.
   */
  order: TrunkOrder | null;
  lag: Map<string, PageLag>;
  /** The placement's Trunk basis, which `order` was walked on; null without one. */
  basis: TrunkBasis | null;
  /** Why there is no order: the one Unknown every Page then reads. Null with an order. */
  failure: UnknownLag | null;
};

/**
 * Project Lag for a whole corpus in one pass — the unit ADR-0041 mandates —
 * and keep the order it was counted on, for a surface that must say which
 * basis tip its numbers were measured at (the drift dashboard's summary).
 */
export async function measureWikiLag<T extends LagPage>(
  input: LagInput<T>,
): Promise<WikiLagMeasurement> {
  const anchors = input.pages
    .map((page) => page.anchor)
    .filter((anchor): anchor is string => Boolean(anchor));
  const built = await buildTrunkOrder({
    placement: input.placement,
    anchors,
    ...(input.git ? { git: input.git } : {}),
  });
  const basis = input.placement.facts.basis;
  const lag = new Map<string, PageLag>();
  if (!built.ok) {
    for (const page of input.pages) lag.set(page.key, { ...built.failure });
    return { order: null, lag, basis, failure: built.failure };
  }
  for (const page of input.pages) {
    const placed = page.anchor ? built.anchors.get(page.anchor) : undefined;
    lag.set(page.key, projectPageLag(built.order, page, placed));
  }
  return { order: built.order, lag, basis, failure: null };
}

/**
 * What qualifies the Trunk basis, one phrase each, in the one wording every
 * surface prints (the strip's "Lag counted at" row, get_page's `basisFacts`):
 *
 * - `no local <trunk>`: the basis is the Tracking ref because the clone has
 *   no local trunk;
 * - in a Wiki repository only (ADR-0059:27), `code identity unverifiable
 *   (shallow)` when a shallow clone cannot check `code.root`, and `code
 *   identity not recorded` when `policy.json` holds none, so a mis-pointed
 *   `CODEWIKI_TARGET` would go uncaught until an interactive stamp records it.
 *
 * An in-repo wiki never names either: it cannot be mis-pointed.
 */
export function basisFacts(facts: CloneFacts): string[] {
  const phrases: string[] = [];
  if (facts.basis && !facts.local) phrases.push(`no local ${facts.basis.trunk}`);
  if (facts.codeRoot.state === "unverifiable-shallow") {
    phrases.push("code identity unverifiable (shallow)");
  } else if (facts.codeRoot.state === "not-recorded") {
    phrases.push("code identity not recorded");
  }
  return phrases;
}

/**
 * The basis a {@link WikiLagMeasurement} was counted on, as the wiki
 * freshness summary names it; null without a Trunk order.
 *
 * The Tracking-ref comparison is read, never fetched (ADR-0040): the clone's
 * Tracking ref as its last `git fetch` left it, to explain why another
 * clone's Lag differs, never to count against. Both sides are pinned to the
 * tips placement read, the local side to the local trunk's own tip rather
 * than the basis tip (which is the Tracking ref's when the local trunk is
 * behind it), so the sentence compares the two refs as they stood when the
 * Lag figures were counted. A clone with no local trunk has nothing to
 * compare, and says so. `measuredAt` is taken here, once, so the fetch age
 * reads the same in the server render and its hydration. A clone that is not
 * the code repository the wiki records carries its one configuration error,
 * which the strip and the dashboard header print in place of the label.
 */
export async function readTrunkBasis(
  placement: EvidencePlacement,
  order: TrunkOrder | null,
  opts: { git?: GitPort; now?: () => number } = {},
): Promise<TrunkBasisReading | null> {
  const tipCommit = order?.commits[0];
  if (!order || !tipCommit) return null;
  const git = opts.git ?? systemGit;
  const { basis } = order;
  const { local, tracking } = placement.facts;
  const measuredAt = (opts.now ?? Date.now)();
  const comparison =
    local && tracking
      ? await git.compareWithTrackingRef(placement.facts.cwd, basis.trunk, {
          localSha: local.tip,
          trackingSha: tracking.tip,
        })
      : null;
  return {
    trunk: basis.trunk,
    ref: basis.ref,
    label: basis.label,
    tip: basis.tip,
    tipAt: tipCommit.committedAt,
    measuredAt,
    unpushed: basis.unpushed,
    local: local ? { tip: local.tip } : null,
    tracking: comparison,
    facts: basisFacts(placement.facts),
    identityError: placement.facts.identityError,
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
