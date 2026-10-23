/**
 * **Evidence placement** (ADR-0059): where each commit value a Page stores sits
 * in *this* clone, read without fetching anything.
 *
 * A Page's evidence values (its Page anchor and each Reference's Location
 * commit) were stamped in some clone at some time. This one may lack them, may
 * hold them only on a branch, or may hold them on the trunk ahead of the
 * checkout. Drift reads the working tree, so a Reference whose evidence is
 * newer than HEAD cannot be compared honestly (**Checkout behind**), and a sha
 * the clone cannot place must never reach git, where a partial clone would
 * fetch it lazily and any clone would resolve an abbreviation against every
 * object, reachable or not.
 *
 * One {@link EvidencePlacement} is opened per request: it reads the clone's
 * facts once (common dir, HEAD, shallowness, partial-clone filters, git
 * version, deployment shape, the Trunk and its two tips, and in a Wiki
 * repository whether the clone is the code repository `code.root` records)
 * and places any number of values against them. The sweep, Lag, the basis
 * label and HEAD all read the same facts, so a commit landing mid-request
 * cannot make them disagree.
 *
 * Nothing here writes: not under the wiki dir, not `policy.json`, not a ref.
 * Every memo is in-process and keyed on the tip and the shallow digest, so a
 * fetch that moves a tip or deepens a shallow clone is seen on the next open
 * (ADR-0041 and ADR-0064: no computed freshness is persisted).
 *
 * Server-only: it spawns git.
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  gitAtLeast,
  indexFirstParentLine,
  isFullSha,
  LAZY_FETCH_GUARD_FLOOR,
  systemGit,
  type FirstParentLine,
  type GitAnswer,
  type GitPort,
  type GitVersion,
} from "@/lib/git";
import { absenceProvesOffTrunk, deriveDeploymentShape, type DeploymentShape } from "@/lib/wiki/publish/deployment-shape";
import { retargetFix, type LineName, type Placement } from "./placement-summary";
import {
  readCodeRoot,
  readWikiPolicy,
  resolveTrunk,
  WIKI_POLICY_FILE,
  type CodeRootReading,
} from "@/lib/wiki/runtime/policy";
import type { WikiTarget } from "@/lib/wiki/runtime/target";

/* ------------------------------------------------------------------------- */
/* Types                                                                     */
/* ------------------------------------------------------------------------- */

/**
 * How many hex digits a basis label (and the HEAD printed beside it) shows:
 * enough to stay unambiguous in a large repository, where git's own `--short`
 * grows past 7, and the same on every surface so one commit is never named
 * two ways.
 */
export const LABEL_SHA_LENGTH = 12;

/**
 * The **Trunk basis**: the first-parent line Lag projects on. The Tracking ref
 * when the local trunk is absent, equal to it or behind it; else the local
 * trunk, labelled with how many first-parent commits it holds that the
 * Tracking ref lacks.
 */
export type TrunkBasis = {
  trunk: string;
  kind: "tracking" | "local";
  /** `origin/main` for a Tracking ref, `main` for the local trunk. */
  ref: string;
  /** `refs/remotes/origin/main` or `refs/heads/main`. */
  fullRef: string;
  /** The full sha the basis ref held when placement opened. */
  tip: string;
  /**
   * Local first-parent commits the Tracking ref lacks, for a local basis;
   * null for a tracking basis, and for a local one with no Tracking ref or
   * whose count git could not give.
   */
  unpushed: number | null;
  /** `<ref>@<first {@link LABEL_SHA_LENGTH} of tip>`: every figure measured on the basis names it. */
  label: string;
};

/** What placement read about the clone, once per open. */
export type CloneFacts = {
  cwd: string;
  /** The absolute git common dir; null when git could not say. */
  commonDir: string | null;
  /** HEAD's full sha; null when unborn or unreadable. */
  head: string | null;
  shallow: boolean;
  /**
   * `full`, or `shallow:` plus a digest of `<commonDir>/shallow`. Every memo
   * that holds a line keys on it, so `git fetch --unshallow` or `--deepen`
   * invalidates them without moving any tip.
   */
  shallowKey: string;
  /**
   * Each promisor remote's filter, sorted; empty for a full clone. When git
   * could not say, the one entry {@link UNREADABLE_FILTERS}, which, like any
   * unrecognised filter, allows no historical read.
   */
  partialFilters: string[];
  /**
   * Why the filters could not be listed; null when they were. The one
   * {@link UNREADABLE_FILTERS} entry then gates reads like any unrecognised
   * filter, but a Lag that cannot walk for it names this failure: a read that
   * timed out says nothing about how the clone was made, and re-cloning is
   * not its remedy.
   */
  filtersFailure: "git-timed-out" | "git-failed" | null;
  gitVersion: GitVersion | null;
  /**
   * Which historical reads can answer without a lazy fetch. Gated by the
   * clone's filter, and by git's version only for blobs (ADR-0059):
   *
   * - no filter: both;
   * - only `blob:*` filters: trees always, since commits and trees are all
   *   present; blobs only on git that honours `GIT_NO_LAZY_FETCH`
   *   ({@link LAZY_FETCH_GUARD_FLOOR}), where a missing blob fails instead of
   *   fetching and repair already degrades that failure;
   * - any `tree:*` or unrecognised filter: neither, on every git version. The
   *   guard only stops the fetch; a walk that needed one still cannot answer,
   *   so gating by filter keeps the reading the same on old and new git.
   */
  history: { trees: boolean; blobs: boolean };
  shape: DeploymentShape;
  /** The resolved trunk name; null with {@link configError}. */
  trunk: string | null;
  /**
   * True when {@link trunk} was auto-detected rather than declared in
   * `policy.json`. Placement never persists it; an accepted stamping write
   * may, after its Page lands (ADR-0047:31, ADR-0059: never unattended).
   */
  trunkDetected: boolean;
  /**
   * Why no trunk resolved: a policy error, a Tracking-ref configuration error
   * naming `CODEWIKI_TRUNK_REMOTE`, or no trunk found. A Lag fact, never a
   * placement class: without a basis every reachable value is still compared.
   */
  configError: string | null;
  /**
   * True when {@link configError} says only that no trunk was found: none is
   * declared, and detection found no branch or Tracking ref to call one.
   * Nothing is misconfigured, so Lag keeps its long-standing no-trunk wording
   * and quotes {@link configError} only for a real configuration error.
   */
  trunkNotFound: boolean;
  /**
   * Why the trunk's two tips could not be read, when the trunk resolved; null
   * when they were read, whether or not either ref exists. Without it a failed
   * `for-each-ref` would read as a clone with no lines, placing every
   * reachable value off-line: compared, but as a definite answer a cache
   * could keep, and as a definite "not on the trunk" for a stamp check.
   */
  tipsFailure: "git-timed-out" | "git-failed" | null;
  /**
   * Why the trunk's refs could not be settled, when a probe git could not
   * answer left it open whether a ref exists (`unanswered`), or a ref the
   * resolution found was gone by the time its tip was read (`vanished`: a
   * concurrent prune or branch deletion). Null when every probe answered.
   *
   * {@link tracking} and {@link local} are null then without meaning "none",
   * so reads degrade past it onto whatever line was read, while a stamp check
   * refuses it: I2 requires the Tracking ref's line whenever the clone has
   * one, and "could not tell" is not "has none" (ADR-0059). Outside a
   * repository it stays null, since there every probe fails and there is
   * simply no trunk.
   */
  trunkProbeFailure:
    | { kind: "unanswered"; cause: "git-timed-out" | "git-failed" }
    | { kind: "vanished"; ref: string }
    | null;
  /** The Tracking ref and its full tip, when the clone has one. */
  tracking: { ref: string; tip: string } | null;
  /** The local trunk's full tip, when it exists. */
  local: { tip: string } | null;
  basis: TrunkBasis | null;
  /** Whether this clone is the code repository a Wiki repository records ({@link CodeRootState}). */
  codeRoot: CodeRootState;
  /**
   * The one configuration error a `code.root` mismatch, or an unusable
   * recorded value, reads as (ADR-0059:27), naming `CODEWIKI_TARGET` and the
   * recorded root; null otherwise. Kept apart from {@link configError},
   * whose contract is that no trunk resolved: here the trunk resolved, in
   * the wrong repository. Every value is then placed
   * `unknown('wrong-repository')`, so no Page gets a remedy of its own and
   * every Reference is still compared, and a stamping write is refused.
   */
  identityError: string | null;
};

/**
 * A Wiki repository's `code.root` (ADR-0059:27), checked against this clone
 * after the shallow test:
 *
 * - `n/a`: the in-repo shape, or one CodeWiki could not decide. The key is
 *   never read there, nor written: an in-repo wiki cannot be mis-pointed.
 * - `not-recorded`: `policy.json` holds none. `candidate` is the tail of the
 *   basis's first-parent line, which the unbounded walk ends at the trunk's
 *   parentless root, for an accepted stamp to record; null when that line
 *   could not be read.
 * - `unverifiable-shallow`: the clone is shallow, so its history ends at the
 *   boundary, not the root, and nothing it holds can confirm or refute the
 *   recorded value (`null` when none is recorded). Clone-wide: every Page
 *   reads fetch full history, and every stamp is refused.
 * - `verified`: the recorded value is on the basis line, or in the clone and
 *   an ancestor of the basis tip.
 * - `mismatch`: the recorded value is absent from the clone, which needs no
 *   basis to decide, or it is held but not an ancestor of the basis tip:
 *   `CODEWIKI_TARGET` points at another repository. The one error
 *   {@link CloneFacts.identityError} words it.
 * - `invalid`: the recorded value is not a full sha (`raw`, as JSON).
 * - `unchecked`: a recorded value could not be checked this time (it is held
 *   but there is no basis or the tips failed, a walk failed, or `policy.json`
 *   could not be read). Never cached, and a stamp is refused as retryable.
 */
export type CodeRootState =
  | { state: "n/a" }
  | { state: "not-recorded"; candidate: string | null }
  | { state: "unverifiable-shallow"; value: string | null }
  | { state: "verified"; value: string }
  /** `absent` when the clone lacks the value; else it is not an ancestor of the basis tip. */
  | { state: "mismatch"; value: string; absent: boolean }
  | { state: "invalid"; raw: string }
  | {
      state: "unchecked";
      cause: "no-basis" | "policy-unreadable" | "git-timed-out" | "git-failed";
    };

/**
 * What one placement cost, for the feature-branch report ADR-0059 asks for.
 * `gitCalls` counts GitPort calls, including the facts read at open; a line
 * walk, merge base or containment check served from the process-wide memo is
 * not counted.
 */
export type PlacementCost = {
  gitCalls: number;
  lineWalks: number;
  /** `merge-base --all X <tip>`: at most one per line X is not on. */
  mergeBases: number;
  /** Per-value `merge-base --is-ancestor`, only where a merge base could not decide. */
  ancestorChecks: number;
  reachabilityWalks: number;
  ms: number;
};

export interface EvidencePlacement {
  readonly facts: CloneFacts;
  /**
   * Place each value against X: `against` (a full sha, the stamp S of a
   * write) or, by default, HEAD. Keyed by the values exactly as given. Never
   * throws: whatever git cannot answer is `unknown` with its cause.
   */
  place(
    values: readonly string[],
    opts?: { against?: string },
  ): Promise<ReadonlyMap<string, Placement>>;
  /**
   * Exact membership of a full sha on the tracking and local first-parent
   * lines: the stamp check (I2, ADR-0059) that `resolveAnchor` runs on HEAD.
   * A line the clone does not have holds nothing.
   */
  membership(full: string): Promise<GitAnswer<{ tracking: boolean; local: boolean }>>;
  /**
   * Where each full sha sits on the **Trunk basis**'s first-parent line, 0
   * being the basis tip, read from the line placement already walked. Lag
   * walks exactly that deep, so an anchor placement put on the basis line
   * always gets a position there. A value off the line, not a full sha, or
   * unreadable because there is no basis or its line could not be walked, is
   * absent from the map: its walk falls back to Lag's own bound.
   */
  basisPositions(fulls: readonly string[]): Promise<ReadonlyMap<string, number>>;
  /** A snapshot of the cost so far. */
  readonly cost: PlacementCost;
}

/** {@link CloneFacts.partialFilters} when git could not list the filters. */
export const UNREADABLE_FILTERS = "unreadable";

/* ------------------------------------------------------------------------- */
/* Process-wide memos                                                        */
/* ------------------------------------------------------------------------- */

/**
 * First-parent lines, per common dir, then per `tip\0shallowKey`. Held as
 * promises so concurrent opens share one walk. Bounded to the two tips a
 * clone can have a line for (tracking and local): a third evicts the least
 * recently used, so memory stays proportional to the clones in use.
 */
const lineMemo = new Map<string, Map<string, Promise<GitAnswer<FirstParentLine>>>>();
const LINE_TIPS_PER_CLONE = 2;
const LINE_CLONES = 8;

/** `merge-base --is-ancestor` answers, per `commonDir\0X\0value\0shallowKey`. */
const ancestorMemo = new Map<string, Promise<GitAnswer<boolean>>>();
const ANCESTOR_MEMO_LIMIT = 20_000;

/**
 * `merge-base --all` answers, per `commonDir\0X\0tip\0shallowKey`: one per
 * HEAD and line tip, so a few hundred cover every checkout a process sees.
 */
const mergeBaseMemo = new Map<string, Promise<GitAnswer<string[]>>>();
const MERGE_BASE_MEMO_LIMIT = 256;

/** Test seam: forget every line, merge base and containment answer. */
export function _resetPlacementMemoForTests(): void {
  lineMemo.clear();
  ancestorMemo.clear();
  mergeBaseMemo.clear();
}

/** Re-insert `key` so a Map's insertion order is its recency order. */
function touch<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
}

function evictOldest<K, V>(map: Map<K, V>, limit: number): void {
  while (map.size > limit) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

/**
 * `key`'s answer from `memo`, or `ask`'s, held as a promise so concurrent
 * callers share one spawn. An unanswered result is dropped once it settles:
 * a timeout says nothing about the history, so the next request asks again.
 * `onMiss` runs only when git is actually asked, for the cost report.
 */
function memoized<T>(
  memo: Map<string, Promise<GitAnswer<T>>>,
  limit: number,
  key: string,
  ask: () => Promise<GitAnswer<T>>,
  onMiss?: () => void,
): Promise<GitAnswer<T>> {
  const hit = memo.get(key);
  if (hit) {
    touch(memo, key, hit);
    return hit;
  }
  onMiss?.();
  const answer: Promise<GitAnswer<T>> = ask().then(
    (result) => {
      if (!result.ok && memo.get(key) === answer) memo.delete(key);
      return result;
    },
    (err: unknown) => {
      if (memo.get(key) === answer) memo.delete(key);
      throw err;
    },
  );
  memo.set(key, answer);
  evictOldest(memo, limit);
  return answer;
}

/** The clone a memo entry belongs to, and the shallow boundary it was read under. */
type MemoScope = { commonDir: string; shallowKey: string };

/**
 * Is `ancestor` an ancestor of `descendant` (or the same commit)? Through the
 * process-wide memo, which containment and the basis choice share: both ask
 * git the same question of full shas already placed.
 */
function isAncestorMemoized(
  git: GitPort,
  cwd: string,
  scope: MemoScope,
  ancestor: string,
  descendant: string,
  onMiss?: () => void,
): Promise<GitAnswer<boolean>> {
  return memoized(
    ancestorMemo,
    ANCESTOR_MEMO_LIMIT,
    `${scope.commonDir}\u0000${descendant}\u0000${ancestor}\u0000${scope.shallowKey}`,
    () => git.isAncestor(cwd, ancestor, descendant),
    onMiss,
  );
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * A storable commit value: 4 to 64 hex digits, git's shortest abbreviation to
 * a SHA-256 name. Anything else is `malformed` and never reaches git.
 */
const VALUE_PATTERN = /^[0-9a-f]{4,64}$/;

type Unanswered = Extract<GitAnswer<never>, { ok: false }>;
type Cause = Unanswered["cause"];

function unknownPlacement(
  cause: Extract<Placement, { class: "unknown" }>["cause"],
): Placement {
  return { class: "unknown", cause };
}

function historyReads(
  filters: readonly string[],
  version: GitVersion | null,
): { trees: boolean; blobs: boolean } {
  if (filters.length === 0) return { trees: true, blobs: true };
  if (filters.every((filter) => /^blob:/i.test(filter))) {
    return { trees: true, blobs: gitAtLeast(version, LAZY_FETCH_GUARD_FLOOR) };
  }
  return { trees: false, blobs: false };
}

/** A GitPort whose every call bumps `cost.gitCalls`, and is made on itself. */
function countingPort(git: GitPort, cost: PlacementCost): GitPort {
  const counted: GitPort = new Proxy(git, {
    get(port, name) {
      const member: unknown = Reflect.get(port, name);
      if (typeof member !== "function") return member;
      return (...args: unknown[]) => {
        cost.gitCalls += 1;
        // Called on the counting port, so a method that calls another through
        // `this` (compareWithTrackingRef) is counted in full.
        return (member as (...a: unknown[]) => unknown).apply(counted, args);
      };
    },
  });
  return counted;
}

/** Run `task` over `items` with at most `limit` in flight. */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** How many containment checks run at once: bounded, because each is a spawn. */
const ANCESTOR_CONCURRENCY = 8;

/* ------------------------------------------------------------------------- */
/* Facts                                                                     */
/* ------------------------------------------------------------------------- */

type ReadFacts = {
  facts: CloneFacts;
  /** Set when the common dir or shallowness could not be read: nothing can be placed. */
  failure: Cause | null;
};

async function readFacts(target: WikiTarget, git: GitPort): Promise<ReadFacts> {
  const { cwd } = target;
  // The filters and the shape each begin with a question `repoFacts` already
  // answers (is this a repository; where is its top level), so they wait for
  // it rather than spawn the same `rev-parse` again. Neither lengthens the
  // open: the shape's own chain of calls is the longest here either way.
  const repoRead = git.repoFacts(cwd);
  const [repo, head, filters, gitVersion, shape, trunk] = await Promise.all([
    repoRead,
    git.headFullSha(cwd),
    repoRead.then((facts) =>
      facts.ok ? git.partialCloneFilters(cwd, { inRepository: true }) : facts,
    ),
    git.gitVersion(),
    repoRead.then((facts) =>
      deriveDeploymentShape(target, {
        git,
        toplevel: facts.ok ? { ok: true, value: facts.value.toplevel } : facts,
      }),
    ),
    resolveTrunk({ cwd, wikiDir: target.wikiDir, git }),
  ]);

  const partialFilters = filters.ok ? filters.value : [UNREADABLE_FILTERS];
  // Outside a repository every probe fails, and that is the long-standing
  // "no trunk" of a directory git cannot open, not a transient failure a
  // retry would clear; the stamp is refused there on HEAD and membership.
  const unansweredCause = trunk.ok ? trunk.trackingUnanswered : trunk.unanswered;
  const probeUnanswered = repo.ok ? unansweredCause : null;
  const facts: CloneFacts = {
    cwd,
    commonDir: repo.ok ? repo.value.commonDir : null,
    head: head.ok ? head.value : null,
    shallow: repo.ok ? repo.value.shallow : false,
    shallowKey: repo.ok ? repo.value.shallowKey : "unread",
    partialFilters,
    filtersFailure: filters.ok ? null : filters.cause,
    gitVersion,
    history: historyReads(partialFilters, gitVersion),
    shape,
    trunk: trunk.ok ? trunk.trunk : null,
    trunkDetected: trunk.ok && trunk.detected,
    configError: trunk.ok ? null : trunk.error,
    trunkNotFound: !trunk.ok && (trunk.notFound || (!repo.ok && trunk.unanswered !== null)),
    tipsFailure: null,
    trunkProbeFailure: probeUnanswered ? { kind: "unanswered", cause: probeUnanswered } : null,
    tracking: null,
    local: null,
    basis: null,
    // Settled by the open, once the basis line can be walked.
    codeRoot: { state: "n/a" },
    identityError: null,
  };
  if (!trunk.ok) return { facts, failure: repo.ok ? null : repo.cause };

  // One for-each-ref reads both tips, so the basis and both lines are named
  // from one snapshot of the refs.
  const localRef = `refs/heads/${trunk.trunk}`;
  const trackingRef = trunk.trackingRef ? `refs/remotes/${trunk.trackingRef}` : null;
  const tips = await git.refTips(cwd, trackingRef ? [localRef, trackingRef] : [localRef]);
  if (!tips.ok) facts.tipsFailure = tips.cause;
  else {
    const localTip = tips.value.get(localRef);
    const trackingTip = trackingRef ? tips.value.get(trackingRef) : undefined;
    facts.local = localTip ? { tip: localTip } : null;
    facts.tracking =
      trunk.trackingRef && trackingTip ? { ref: trunk.trackingRef, tip: trackingTip } : null;
    // A ref the resolution just saw, missing from the one snapshot of the
    // tips: deleted in between. Its line is unknown, never absent.
    const vanished =
      trackingRef && !trackingTip ? trackingRef : trunk.localExists && !localTip ? localRef : null;
    if (vanished && !facts.trunkProbeFailure) {
      facts.trunkProbeFailure = { kind: "vanished", ref: vanished };
    }
    // Through the memo containment uses, so a stale local trunk costs its one
    // ancestry check once per pair of tips rather than on every open.
    const scope = repo.ok ? repo.value : null;
    const isAncestor = (ancestor: string, descendant: string) =>
      scope
        ? isAncestorMemoized(git, cwd, scope, ancestor, descendant)
        : git.isAncestor(cwd, ancestor, descendant);
    facts.basis = await chooseBasis(git, cwd, trunk.trunk, facts.tracking, facts.local, isAncestor);
  }
  return { facts, failure: repo.ok ? null : repo.cause };
}

function basisOf(
  trunk: string,
  kind: TrunkBasis["kind"],
  ref: string,
  tip: string,
  unpushed: number | null,
): TrunkBasis {
  return {
    trunk,
    kind,
    ref,
    fullRef: kind === "tracking" ? `refs/remotes/${ref}` : `refs/heads/${ref}`,
    tip,
    unpushed,
    label: `${ref}@${tip.slice(0, LABEL_SHA_LENGTH)}`,
  };
}

/**
 * The Tracking ref is the basis when the local trunk is absent, equal to it,
 * or behind it (an ancestor of its tip): exactly when the local trunk holds no
 * first-parent commit the Tracking ref lacks (`localOnly === 0`). Equal tips
 * decide it with no call, and one `merge-base --is-ancestor` decides the
 * common stale `main`; only a local trunk that is ahead or diverged, or whose
 * ancestry git could not answer, pays for the counts that label it. When
 * those fail too, the local trunk stays the basis, unlabelled, which is what
 * Lag counted on before the Tracking ref existed.
 */
async function chooseBasis(
  git: GitPort,
  cwd: string,
  trunk: string,
  tracking: CloneFacts["tracking"],
  local: CloneFacts["local"],
  isAncestor: (ancestor: string, descendant: string) => Promise<GitAnswer<boolean>>,
): Promise<TrunkBasis | null> {
  if (tracking && (!local || local.tip === tracking.tip)) {
    return basisOf(trunk, "tracking", tracking.ref, tracking.tip, null);
  }
  if (!local) return null;
  if (!tracking) return basisOf(trunk, "local", trunk, local.tip, null);
  const behind = await isAncestor(local.tip, tracking.tip);
  if (behind.ok && behind.value) {
    return basisOf(trunk, "tracking", tracking.ref, tracking.tip, null);
  }
  const counts = await git.compareWithTrackingRef(cwd, trunk, {
    localSha: local.tip,
    trackingSha: tracking.tip,
  });
  if (counts && counts.trackingRef === tracking.ref && counts.localOnly === 0) {
    return basisOf(trunk, "tracking", tracking.ref, tracking.tip, null);
  }
  return basisOf(
    trunk,
    "local",
    trunk,
    local.tip,
    counts && counts.trackingRef === tracking.ref ? counts.localOnly : null,
  );
}

/**
 * The one wording of a `code.root` that rules this clone out (ADR-0059:27),
 * naming the clone CodeWiki reads, the recorded root, and how to re-point
 * CodeWiki from the app or from `codewiki-mcp` ({@link retargetFix}); null
 * for every other state. Every surface prints these bytes: the strip and the
 * dashboard header in place of the basis label, get_page's notice, and a
 * refused stamp.
 */
function identityErrorOf(facts: CloneFacts, wikiDir: string): string | null {
  const recorded = join(wikiDir, WIKI_POLICY_FILE);
  const target = `the code clone at ${facts.cwd}`;
  const { codeRoot } = facts;
  if (codeRoot.state === "invalid") {
    return (
      `${recorded} records an unusable code.root (${codeRoot.raw}): not a full commit sha, so ` +
      `CodeWiki cannot check that ${target} is the code repository this wiki documents. ` +
      `Correct it to the full sha of the first commit on the code trunk's first-parent line, ` +
      `or remove it so the next interactive stamping write records it.`
    );
  }
  if (codeRoot.state !== "mismatch") return null;
  const short = codeRoot.value.slice(0, LABEL_SHA_LENGTH);
  const where =
    codeRoot.absent || !facts.basis
      ? `that clone does not have ${short}`
      : `${short} is not in the history of ${facts.basis.label} there`;
  const fix = retargetFix(`the repository whose trunk begins at ${short}`);
  return (
    `The code clone at ${facts.cwd} is not the code repository this wiki documents: ` +
    `${recorded} records code.root ${codeRoot.value}, and ${where}. Every Page would be ` +
    `compared with the wrong code. ${fix.charAt(0).toUpperCase()}${fix.slice(1)}.`
  );
}

/* ------------------------------------------------------------------------- */
/* Opening a placement                                                       */
/* ------------------------------------------------------------------------- */

type LineView = { name: LineName; line: FirstParentLine };

/** A value found on at least one line, with its position on each. */
type LineHit = { value: string; full: string; hits: Array<{ view: LineView; index: number }> };

/**
 * Open a placement for `target`: read the clone's facts once, then place
 * values against them.
 *
 * `mode: 'write'` re-walks the reachable set on every `place` call, because a
 * write judges the clone as it is at the moment of writing; a read shares one
 * walk for the whole request. In either mode the facts, and the trunk's lines
 * their tips name, are read once, here, so a write opens its placement at the
 * moment it writes. One held across an Agent run would judge the lines as
 * they stood when it opened, blind to a fetch that moved the Tracking ref
 * meanwhile.
 */
export async function openEvidencePlacement(
  target: WikiTarget,
  opts: { git?: GitPort; mode?: "read" | "write" } = {},
): Promise<EvidencePlacement> {
  const started = performance.now();
  const cost: PlacementCost = {
    gitCalls: 0,
    lineWalks: 0,
    mergeBases: 0,
    ancestorChecks: 0,
    reachabilityWalks: 0,
    ms: 0,
  };
  const git = countingPort(opts.git ?? systemGit, cost);
  const mode = opts.mode ?? "read";
  const { facts, failure } = await readFacts(target, git);
  cost.ms += performance.now() - started;

  const { cwd } = facts;

  /** One tip's line, from the process-wide memo or one walk. */
  const readLine = (
    commonDir: string,
    tip: string,
    derive?: () => FirstParentLine | null,
  ): Promise<GitAnswer<FirstParentLine>> => {
    let perClone = lineMemo.get(commonDir);
    if (perClone) touch(lineMemo, commonDir, perClone);
    else {
      perClone = new Map();
      lineMemo.set(commonDir, perClone);
      evictOldest(lineMemo, LINE_CLONES);
    }
    const key = `${tip}\u0000${facts.shallowKey}`;
    const hit = perClone.get(key);
    if (hit) {
      touch(perClone, key, hit);
      return hit;
    }
    // A tip on the other line's first-parent line has exactly that line's
    // suffix as its own: no walk needed.
    const derived = derive?.() ?? null;
    let answer: Promise<GitAnswer<FirstParentLine>>;
    if (derived) {
      answer = Promise.resolve({ ok: true, value: derived });
    } else {
      cost.lineWalks += 1;
      const memo = perClone;
      answer = git.firstParentLine(cwd, tip).then(
        (result) => {
          if (!result.ok && memo.get(key) === answer) memo.delete(key);
          return result;
        },
        (err: unknown) => {
          if (memo.get(key) === answer) memo.delete(key);
          throw err;
        },
      );
    }
    perClone.set(key, answer);
    evictOldest(perClone, LINE_TIPS_PER_CLONE);
    return answer;
  };

  /**
   * The lines this clone has, the basis's first. Read once per open. A line
   * git could not walk is reported by cause, not dropped: a value that might
   * be on it cannot be classed without it.
   */
  let linesRead: Promise<{ views: LineView[]; failure: Cause | null }> | null = null;
  const lines = () => {
    linesRead ??= (async () => {
      const views: LineView[] = [];
      let lineFailure: Cause | null = null;
      if (!facts.commonDir) return { views, failure: failure ?? "git-failed" };
      const named: Array<{ name: LineName; tip: string }> = [];
      if (facts.tracking) named.push({ name: "tracking", tip: facts.tracking.tip });
      if (facts.local) named.push({ name: "local", tip: facts.local.tip });
      if (facts.basis?.kind === "local") named.reverse();
      for (const { name, tip } of named) {
        const answer = await readLine(facts.commonDir, tip, () => {
          for (const view of views) {
            const at = view.line.lookup(tip);
            if (at.kind === "member") return indexFirstParentLine(view.line.commits.slice(at.index));
          }
          return null;
        });
        if (answer.ok) views.push({ name, line: answer.value });
        else lineFailure ??= answer.cause;
      }
      return { views, failure: lineFailure };
    })();
    return linesRead;
  };

  /** Containment of a line value in X, memoized process-wide. */
  const contains = (commonDir: string, full: string, x: string): Promise<GitAnswer<boolean>> =>
    isAncestorMemoized(git, cwd, { commonDir, shallowKey: facts.shallowKey }, full, x, () => {
      cost.ancestorChecks += 1;
    });

  /** X's best common ancestors with one line's tip, memoized process-wide. */
  const mergeBasesOf = (commonDir: string, x: string, tip: string): Promise<GitAnswer<string[]>> =>
    memoized(
      mergeBaseMemo,
      MERGE_BASE_MEMO_LIMIT,
      `${commonDir}\u0000${x}\u0000${tip}\u0000${facts.shallowKey}`,
      () => git.mergeBases(cwd, x, tip),
      () => {
        cost.mergeBases += 1;
      },
    );

  /**
   * Every commit reachable from a local ref or a reflog, indexed for exact
   * and unique-prefix lookup (the line index serves; its positions are
   * unused here). A read walks once per open; a write on every call.
   */
  let reachableRead: Promise<GitAnswer<FirstParentLine>> | null = null;
  const reachable = (): Promise<GitAnswer<FirstParentLine>> => {
    if (reachableRead && mode === "read") return reachableRead;
    cost.reachabilityWalks += 1;
    const walk = git.reachableCommits(cwd).then(
      (answer): GitAnswer<FirstParentLine> =>
        answer.ok ? { ok: true, value: indexFirstParentLine([...answer.value]) } : answer,
    );
    reachableRead = walk;
    return walk;
  };

  /**
   * {@link CodeRootState} for this clone (ADR-0059:27), after the shallow
   * test. The recorded value never reaches git as stored: it is found on the
   * basis line (no call) or in the reachable set, and only the full sha git
   * printed there goes on to `merge-base --is-ancestor`, which is memoized
   * per tip and shallow digest like every containment check.
   */
  const settleCodeRoot = async (): Promise<CodeRootState> => {
    if (facts.shape.kind !== "wiki-repository") return { state: "n/a" };
    if (failure || !facts.commonDir) return { state: "unchecked", cause: failure ?? "git-failed" };
    let reading: CodeRootReading;
    try {
      reading = readCodeRoot(await readWikiPolicy(target.wikiDir));
    } catch {
      return { state: "unchecked", cause: "policy-unreadable" };
    }
    if (reading.kind === "invalid") {
      return { state: "invalid", raw: JSON.stringify(reading.raw) ?? String(reading.raw) };
    }
    if (facts.shallow) {
      return { state: "unverifiable-shallow", value: reading.kind === "valid" ? reading.value : null };
    }
    const basis = facts.basis;
    const basisLine = async (): Promise<FirstParentLine | null> => {
      if (!basis || facts.tipsFailure) return null;
      const { views } = await lines();
      return views.find((view) => view.name === basis.kind)?.line ?? null;
    };
    if (reading.kind === "absent") {
      const line = await basisLine();
      return { state: "not-recorded", candidate: line?.commits.at(-1) ?? null };
    }
    const value = reading.value;
    const onLine = (await basisLine())?.lookup(value);
    if (onLine?.kind === "member" && onLine.full === value) return { state: "verified", value };
    // The presence check needs no basis: a full clone that does not hold the
    // recorded root is another repository whether or not its trunk resolved.
    // A mis-pointed CODEWIKI_TARGET whose own trunk has another name has no
    // basis at all, and must still read as the one configuration error
    // rather than as every Page's evidence missing (ADR-0059:27).
    const walked = await reachable();
    if (!walked.ok) return { state: "unchecked", cause: walked.cause };
    const found = walked.value.lookup(value);
    if (found.kind !== "member" || found.full !== value) {
      return { state: "mismatch", value, absent: true };
    }
    // Held, so only its ancestry to the basis tip can decide, and that needs
    // the tip.
    if (facts.tipsFailure) return { state: "unchecked", cause: facts.tipsFailure };
    if (!basis) return { state: "unchecked", cause: "no-basis" };
    const ancestor = await isAncestorMemoized(
      git,
      cwd,
      { commonDir: facts.commonDir, shallowKey: facts.shallowKey },
      found.full,
      basis.tip,
      () => {
        cost.ancestorChecks += 1;
      },
    );
    if (!ancestor.ok) return { state: "unchecked", cause: ancestor.cause };
    return ancestor.value
      ? { state: "verified", value }
      : { state: "mismatch", value, absent: false };
  };

  /**
   * X, the commit values are placed against: HEAD by default, which is in the
   * clone by definition, or a write's stamp S. S is placed first, exactly as
   * a value is, because it reaches git in every containment check: HEAD
   * itself, a commit on a walked line, or one the reachable walk found.
   * Anything else (a sha the clone lacks, or holds without reaching) would
   * be read against the whole object store, or fetched lazily by a partial
   * clone, so it places nothing and asks git nothing (null).
   */
  const placeAgainst = async (
    against: string | undefined,
    reach: () => Promise<GitAnswer<FirstParentLine>>,
  ): Promise<GitAnswer<string | null>> => {
    if (against === undefined) return { ok: true, value: facts.head };
    if (!isFullSha(against)) return { ok: true, value: null };
    const full = against.toLowerCase();
    const holds = (line: FirstParentLine) => {
      const found = line.lookup(full);
      return found.kind === "member" && found.full === full;
    };
    if (full === facts.head) return { ok: true, value: full };
    const { views } = await lines();
    if (views.some((view) => holds(view.line))) return { ok: true, value: full };
    const walked = await reach();
    if (!walked.ok) return walked;
    return { ok: true, value: holds(walked.value) ? full : null };
  };

  /**
   * Containment in X for values on a line (ADR-0059: "containment per
   * HEAD"). On one first-parent line the values X contains are exactly those
   * at or past one position, so each line needs one answer, not one per
   * value: X's own position when X is on the line, else the one best common
   * ancestor of X and the tip that can lie on the line (two on one line
   * would be each other's ancestors, and `merge-base --all` lists neither
   * that way). No common ancestor at all contains nothing. Only a shallow
   * clone, where git reads the boundary as roots and so can miss a base, or
   * a merge base off the line, which fixes no position, falls back to one
   * `--is-ancestor` per value.
   */
  const containIn = async (
    commonDir: string,
    x: string,
    onLine: readonly LineHit[],
    out: Map<string, Placement>,
  ): Promise<void> => {
    type Split =
      | { kind: "from"; index: number }
      | { kind: "none" }
      | { kind: "per-value" }
      | { kind: "failed"; cause: Cause };
    const splits = new Map<LineName, Promise<Split>>();
    const splitOf = (view: LineView): Promise<Split> => {
      let split = splits.get(view.name);
      if (!split) {
        split = (async (): Promise<Split> => {
          const at = view.line.lookup(x);
          if (at.kind === "member") return { kind: "from", index: at.index };
          if (facts.shallow) return { kind: "per-value" };
          const bases = await mergeBasesOf(commonDir, x, view.line.tip);
          if (!bases.ok) return { kind: "failed", cause: bases.cause };
          if (bases.value.length === 0) return { kind: "none" };
          for (const base of bases.value) {
            const found = view.line.lookup(base);
            if (found.kind === "member" && found.full === base) {
              return { kind: "from", index: found.index };
            }
          }
          return { kind: "per-value" };
        })();
        splits.set(view.name, split);
      }
      return split;
    };

    await mapLimit(onLine, ANCESTOR_CONCURRENCY, async ({ value, full, hits }) => {
      const line = hits[0].view.name;
      // A line X is on decides by position alone, before any merge base.
      const holdsX = (hit: (typeof hits)[number]) => hit.view.line.lookup(x).kind === "member";
      const ordered = [...hits.filter(holdsX), ...hits.filter((hit) => !holdsX(hit))];
      let failed: Cause | null = null;
      for (const hit of ordered) {
        const split = await splitOf(hit.view);
        if (split.kind === "from") {
          // Both on one first-parent line: the older one is contained.
          out.set(value, { class: hit.index >= split.index ? "line" : "newer", full, line });
          return;
        }
        if (split.kind === "none") {
          out.set(value, { class: "newer", full, line });
          return;
        }
        if (split.kind === "failed") failed ??= split.cause;
      }
      if (failed) {
        out.set(value, unknownPlacement(failed));
        return;
      }
      const answer = await contains(commonDir, full, x);
      if (!answer.ok) out.set(value, unknownPlacement(answer.cause));
      else if (answer.value) out.set(value, { class: "line", full, line });
      // A shallow clone may simply lack the path from X down to the value, so
      // "not an ancestor" there decides nothing: only the positional test on a
      // line can call a shallow clone's value newer (ADR-0059).
      else out.set(value, facts.shallow ? { class: "shallow" } : { class: "newer", full, line });
    });
  };

  const placeInto = async (
    distinct: readonly string[],
    against: string | undefined,
    out: Map<string, Placement>,
  ): Promise<void> => {
    const pending: string[] = [];
    for (const value of distinct) {
      if (VALUE_PATTERN.test(value.toLowerCase())) pending.push(value);
      else out.set(value, unknownPlacement("malformed"));
    }
    if (pending.length === 0) return;
    const commonDir = facts.commonDir;
    if (!commonDir || failure) {
      for (const value of pending) out.set(value, unknownPlacement(failure ?? "git-failed"));
      return;
    }
    // A value on a line git could not name might be newer than HEAD: still
    // compared, as every unplaced value is, but never as a definite answer.
    if (facts.tipsFailure) {
      for (const value of pending) out.set(value, unknownPlacement(facts.tipsFailure));
      return;
    }
    // One reachable walk serves this whole call, a write's included: placing
    // X below and step 4 ask the same question of the same clone.
    let walkedHere: Promise<GitAnswer<FirstParentLine>> | null = null;
    const reachableHere = () => (walkedHere ??= reachable());

    // Step 2: exact membership on the tracking and local lines.
    const offLine: string[] = [];
    const onLine: LineHit[] = [];
    if (facts.basis) {
      const { views, failure: lineFailure } = await lines();
      for (const value of pending) {
        const needle = value.toLowerCase();
        const lookups = views.map((view) => ({ view, found: view.line.lookup(needle) }));
        const members = lookups.flatMap(({ view, found }) =>
          found.kind === "member" ? [{ view, index: found.index, full: found.full }] : [],
        );
        const fulls = new Set(members.map((member) => member.full));
        if (lookups.some(({ found }) => found.kind === "ambiguous") || fulls.size > 1) {
          // Two commits share the prefix: never a guess, and never git's.
          out.set(value, unknownPlacement("ambiguous"));
        } else if (members.length > 0) {
          onLine.push({ value, full: members[0].full, hits: members });
        } else if (lineFailure) {
          // It may be on the line git could not walk.
          out.set(value, unknownPlacement(lineFailure));
        } else {
          offLine.push(value);
        }
      }
    } else {
      offLine.push(...pending);
    }

    // Step 3: containment in X for values on a line.
    if (onLine.length > 0) {
      const x = await placeAgainst(against, reachableHere);
      if (!x.ok) {
        for (const { value } of onLine) out.set(value, unknownPlacement(x.cause));
      } else if (x.value === null) {
        for (const { value } of onLine) out.set(value, unknownPlacement("no-head"));
      } else {
        await containIn(commonDir, x.value, onLine, out);
      }
    }

    // Step 4: reachability, only for values on neither line.
    if (offLine.length === 0) return;
    const walked = await reachableHere();
    for (const value of offLine) {
      if (!walked.ok) {
        out.set(value, unknownPlacement(walked.cause));
        continue;
      }
      const found = walked.value.lookup(value.toLowerCase());
      if (found.kind === "ambiguous") out.set(value, unknownPlacement("ambiguous"));
      else if (found.kind === "member") out.set(value, { class: "off-line", full: found.full });
      else if (facts.shallow) out.set(value, { class: "shallow" });
      else {
        // An undecided shape proves nothing, like a wiki repository, but only
        // a wiki repository's absence has a remedy a write can complete
        // (fetch, then a human's confirmation); see Placement.
        out.set(value, {
          class: "absent",
          proof: absenceProvesOffTrunk(facts.shape)
            ? "in-repo"
            : facts.shape.kind === "wiki-repository"
              ? "wiki-repository"
              : "undecided",
        });
      }
    }
  };

  // Part of the open: a read and a write both need to know, before anything
  // is placed, whether this clone is the repository the wiki documents.
  const settling = performance.now();
  facts.codeRoot = await settleCodeRoot();
  facts.identityError = identityErrorOf(facts, target.wikiDir);
  cost.ms += performance.now() - settling;

  return {
    facts,
    get cost() {
      return { ...cost };
    },
    async place(values, placeOpts = {}) {
      const began = performance.now();
      const out = new Map<string, Placement>();
      const distinct = [...new Set(values)];
      // A clone of another repository can place nothing of this wiki's: no
      // class it gave would describe the code the Pages cite. Every value is
      // unknown, so each is still compared and none names a remedy of its
      // own; the one configuration error says what to fix (ADR-0059:27).
      if (facts.identityError) {
        for (const value of distinct) out.set(value, unknownPlacement("wrong-repository"));
        return out;
      }
      try {
        await placeInto(distinct, placeOpts.against, out);
      } catch {
        // Git never throws through the port; this is a defect elsewhere, and
        // an unplaced value is compared as it always was.
      }
      for (const value of distinct) {
        if (!out.has(value)) out.set(value, unknownPlacement("git-failed"));
      }
      cost.ms += performance.now() - began;
      return out;
    },
    async membership(full) {
      if (!isFullSha(full)) return { ok: false, cause: "git-failed" };
      if (failure || !facts.commonDir) return { ok: false, cause: failure ?? "git-failed" };
      if (facts.tipsFailure) return { ok: false, cause: facts.tipsFailure };
      const needle = full.toLowerCase();
      const { views, failure: lineFailure } = await lines();
      const on = (name: LineName) =>
        views.some((view) => view.name === name && view.line.lookup(needle).kind === "member");
      const walked = (name: LineName) => views.some((view) => view.name === name);
      const wanted = [facts.tracking ? "tracking" : null, facts.local ? "local" : null].filter(
        (name): name is LineName => name !== null,
      );
      if (lineFailure && wanted.some((name) => !walked(name))) {
        return { ok: false, cause: lineFailure };
      }
      return { ok: true, value: { tracking: on("tracking"), local: on("local") } };
    },
    async basisPositions(fulls) {
      const out = new Map<string, number>();
      const basis = facts.basis;
      if (!basis || failure || !facts.commonDir || facts.tipsFailure) return out;
      const { views } = await lines();
      const view = views.find((candidate) => candidate.name === basis.kind);
      if (!view) return out;
      for (const full of new Set(fulls)) {
        if (!isFullSha(full)) continue;
        const found = view.line.lookup(full.toLowerCase());
        if (found.kind === "member") out.set(full, found.index);
      }
      return out;
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Test seam and cache key                                                   */
/* ------------------------------------------------------------------------- */

const FIXED_FACTS: CloneFacts = {
  cwd: "",
  commonDir: null,
  head: null,
  shallow: false,
  shallowKey: "full",
  partialFilters: [],
  filtersFailure: null,
  gitVersion: null,
  history: { trees: true, blobs: true },
  shape: { kind: "unknown", why: "fixed placement", cause: "git" },
  trunk: null,
  trunkDetected: false,
  configError: null,
  trunkNotFound: false,
  tipsFailure: null,
  trunkProbeFailure: null,
  tracking: null,
  local: null,
  basis: null,
  codeRoot: { state: "n/a" },
  identityError: null,
};

function fixedClass(value: string): Placement {
  return VALUE_PATTERN.test(value.toLowerCase())
    ? { class: "line", full: value, line: "local" }
    : { class: "unknown", cause: "malformed" };
}

/**
 * A placement that asks git nothing, for tests of its consumers. By default
 * every well-formed value is on the local line and contained, with `full` the
 * value itself, and the facts describe a clone with full history reads, no
 * HEAD and no basis (so {@link sweepCacheBasisKey} declines to cache).
 */
export function fixedPlacement(
  classify: (value: string) => Placement = fixedClass,
  facts: Partial<CloneFacts> = {},
): EvidencePlacement {
  const fixed: CloneFacts = { ...FIXED_FACTS, ...facts };
  const zero: PlacementCost = {
    gitCalls: 0,
    lineWalks: 0,
    mergeBases: 0,
    ancestorChecks: 0,
    reachabilityWalks: 0,
    ms: 0,
  };
  return {
    facts: fixed,
    get cost() {
      return { ...zero };
    },
    async place(values) {
      return new Map(values.map((value) => [value, classify(value)] as const));
    },
    async membership(full) {
      const placement = classify(full);
      const line =
        placement.class === "line" || placement.class === "newer" ? placement.line : null;
      return { ok: true, value: { tracking: line === "tracking", local: line === "local" } };
    },
    // No line was walked, so no depth is known: Lag walks to its own bound.
    async basisPositions() {
      return new Map();
    },
  };
}

/**
 * The part of the drift sweep cache key placement owns: every fact a sweep's
 * placements depend on. The trunk, the Tracking ref and its tip, the local
 * tip, HEAD, the shallow digest, the shape, the filters, the git version and
 * the `code.root` state with its value each change which values are compared,
 * what a Page's remedy is, or which git reads are allowed, so a change to any
 * of them must re-sweep: recording `code.root`, or changing it, included.
 * Null (do not cache) when the clone's identity, HEAD, trunk tips or trunk
 * refs could not be read, or `code.root` could not be checked: a sweep that
 * degraded past a failed probe must not outlive it.
 */
export function sweepCacheBasisKey(facts: CloneFacts): string | null {
  if (
    !facts.commonDir ||
    !facts.head ||
    facts.tipsFailure ||
    facts.trunkProbeFailure ||
    facts.codeRoot.state === "unchecked"
  ) {
    return null;
  }
  const configError = facts.configError
    ? createHash("sha1").update(facts.configError).digest("hex")
    : "";
  return [
    "placement-v2",
    `trunk=${facts.trunk ?? ""}`,
    `tracking=${facts.tracking ? `${facts.tracking.ref}@${facts.tracking.tip}` : "none"}`,
    `local=${facts.local?.tip ?? "none"}`,
    `basis=${facts.basis?.label ?? "none"}`,
    `head=${facts.head}`,
    `shallow=${facts.shallowKey}`,
    `shape=${facts.shape.kind}`,
    `filters=${facts.partialFilters.join(",")}`,
    `git=${facts.gitVersion?.text ?? "unknown"}`,
    `config=${configError}`,
    `code=${codeRootKey(facts.codeRoot)}`,
  ].join("\u0000");
}

/** A {@link CodeRootState} as its part of the key: the state, and the value it holds. */
function codeRootKey(codeRoot: CodeRootState): string {
  switch (codeRoot.state) {
    case "n/a":
      return "n/a";
    case "not-recorded":
      return `not-recorded:${codeRoot.candidate ?? ""}`;
    case "unverifiable-shallow":
      return `unverifiable-shallow:${codeRoot.value ?? ""}`;
    case "verified":
      return `verified:${codeRoot.value}`;
    case "mismatch":
      return `mismatch:${codeRoot.value}:${codeRoot.absent ? "absent" : "unrelated"}`;
    case "invalid":
      return `invalid:${createHash("sha1").update(codeRoot.raw).digest("hex")}`;
    case "unchecked":
      // Never keyed: sweepCacheBasisKey declines to cache first.
      return `unchecked:${codeRoot.cause}`;
  }
}
