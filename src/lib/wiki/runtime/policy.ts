/**
 * **Wiki policy** (CONTEXT.md): the settings a team sharing a wiki must agree
 * on, kept in `policy.json` in the wiki dir (ADR-0040).
 *
 * The dividing rule against the home-dir registry (ADR-0009) is ownership, not
 * convenience: if two developers sharing one wiki could legitimately disagree
 * about a key it is *registry* state; otherwise it is policy. The **Trunk** is
 * a fact about the repository — identical for everyone — so it lives here, and
 * living in the wiki dir is also what lets the **Live endpoint** honour it
 * while continuing to bypass the registry (ADR-0020).
 *
 * A key lives in exactly one of the two files, forever, so there is never a
 * precedence order to resolve.
 */

import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  isBranchName,
  systemGit,
  TRUNK_REMOTE_ENV,
  type GitCause,
  type GitPort,
} from "@/lib/git";
import { atomicReplace } from "@/lib/fs/atomic-file";

export const WIKI_POLICY_FILE = "policy.json";

export type WikiPolicy = {
  /** The one branch Freshness anchors may be captured on (ADR-0040). */
  trunk: string;
  /** When a Page is too far gone to patch (ADR-0041). */
  freshness: FreshnessThresholds;
  /**
   * The code repository a **Wiki repository** documents (ADR-0059:27):
   * `root` is the full sha of the first-parent root of its trunk, so a
   * `CODEWIKI_TARGET` pointed at another repository is one configuration
   * error rather than every Page reading as missing evidence. Written by the
   * first accepted interactive stamping write, never an Unattended one. An
   * in-repo wiki cannot be mis-pointed, and never reads or gains the key.
   */
  code?: { root: string };
};

/**
 * What `policy.json` says about `code.root` ({@link readCodeRoot}): nothing
 * (`absent`), a full lowercase sha (`valid`), or something no check can use
 * (`invalid`, with what was found), which is a configuration error to
 * correct rather than a key to overwrite.
 */
export type CodeRootReading =
  | { kind: "absent" }
  | { kind: "valid"; value: string }
  | { kind: "invalid"; raw: unknown };

/** A recorded code.root: a full SHA-1 or SHA-256 name, lowercase as git prints it. */
const CODE_ROOT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Read `code.root` from a policy already read from disk. A `code` that is not
 * an object, or a `root` that is not a full lowercase sha, is `invalid`: an
 * abbreviation would be resolved by git against every object in the store,
 * and a value nobody can check must be corrected, not silently replaced.
 */
export function readCodeRoot(policy: Partial<WikiPolicy> | null): CodeRootReading {
  const code: unknown = policy?.code;
  if (code === undefined) return { kind: "absent" };
  if (code === null || typeof code !== "object" || Array.isArray(code)) {
    return { kind: "invalid", raw: code };
  }
  const root: unknown = (code as { root?: unknown }).root;
  if (root === undefined) return { kind: "absent" };
  return typeof root === "string" && CODE_ROOT_PATTERN.test(root)
    ? { kind: "valid", value: root }
    : { kind: "invalid", raw: root };
}

/**
 * The two numbers the repair recommendation keys on (ADR-0041).
 *
 * They live here rather than as constants because "when is a Page too far gone
 * to patch" is a judgement a team sharing a wiki should make together, and a
 * global constant is wrong for every repository at a different velocity. The
 * recommendation is advisory in every surface, so a badly-chosen threshold
 * costs a poor suggestion, never a blocked action.
 */
export type FreshnessThresholds = {
  /**
   * Fraction of a Page's References that drifted, at or above which the Page
   * is read as describing a world that moved rather than one that shifted.
   */
  staleRatio: number;
  /**
   * Lag, in Trunk commits touching cited files, at or above which surrounding
   * churn escalates the recommendation even when few citations drifted.
   */
  lag: number;
};

/**
 * ADR-0041 is explicit that these are guesses to be calibrated by dogfooding.
 * Half a Page's citations drifting is a lot; forty commits over its cited files
 * is roughly a couple of days at 20-30 commits/day.
 */
export const DEFAULT_FRESHNESS_THRESHOLDS: FreshnessThresholds = {
  staleRatio: 0.5,
  lag: 40,
};

/**
 * The **Trunk** a wiki measures and stamps against (ADR-0059). Beside the name
 * it carries what the reads and the stamp check need next: whether the trunk
 * exists as a local branch, and the clone's **Tracking ref** for it
 * (`<remote>/<branch>`, null when it has none). A Tracking-ref configuration
 * error is a failed resolution, never a fall-through to the local branch.
 *
 * A probe git could not answer is kept apart from a negative answer all the
 * way through: a trunk found without its Tracking ref being checked carries
 * `trackingUnanswered`, and a resolution a failed probe left undecided fails
 * with `unanswered`. Reads may degrade past either; a stamp may not, because
 * the Tracking ref it must lie on may exist (I2).
 */
export type TrunkResolution =
  | {
      ok: true;
      trunk: string;
      /** True when the value was auto-detected rather than read from disk. */
      detected: boolean;
      /** True when git said the local branch exists; false when it said not, or could not say. */
      localExists: boolean;
      trackingRef: string | null;
      /**
       * Why git could not say whether the trunk has a Tracking ref; null when
       * it said. `trackingRef` is then null without meaning "none".
       */
      trackingUnanswered: GitCause | null;
    }
  | {
      ok: false;
      error: string;
      /**
       * True when nothing is misconfigured: no trunk is declared, and
       * detection found no branch or Tracking ref to call one. Lag keeps its
       * long-standing no-trunk wording then, and quotes `error` only for a
       * real configuration error.
       */
      notFound: boolean;
      /**
       * Set when the resolution failed only because git could not answer a
       * probe it needed: nothing may be misconfigured, and retrying may
       * resolve it. Null for a configuration error or a trunk not found.
       */
      unanswered: GitCause | null;
    };

/**
 * Auto-detected policy an accepted stamping write may persist once its Page
 * has landed (ADR-0047:31, ADR-0059). Empty when there is nothing to record,
 * when the value is already declared, or when the caller may not persist
 * policy at all (an Unattended run).
 */
export type PolicyWrites = {
  /** A detected Trunk, recorded so it becomes explicit and reviewable. */
  trunk?: string;
  /**
   * A Wiki repository's `code.root` (ADR-0059:27), the first-parent root of
   * the code trunk the stamp was verified on. Never set in the in-repo shape.
   */
  codeRoot?: string;
};

/** Branches probed, in order, when `policy.json` declares no Trunk. */
const TRUNK_PROBES = ["main", "master"] as const;

function policyPath(wikiDir: string): string {
  return join(wikiDir, WIKI_POLICY_FILE);
}

/**
 * Read `policy.json`. A missing file is "no policy yet" (null); a corrupt one
 * is *not* silently treated as missing — a policy file nobody can parse must
 * not quietly become an auto-detected Trunk, because the whole point of
 * declaring it is that everyone sharing the wiki agrees on the same value.
 */
export async function readWikiPolicy(
  wikiDir: string,
): Promise<Partial<WikiPolicy> | null> {
  let raw: string;
  try {
    raw = await readFile(policyPath(wikiDir), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `${policyPath(wikiDir)} is not valid JSON. Repair or delete it — CodeWiki will not ` +
        `guess a Trunk while a policy file exists.`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${policyPath(wikiDir)} must contain a JSON object.`);
  }
  return parsed as Partial<WikiPolicy>;
}

/**
 * Replace `policy.json` with `next`, the policy already read from disk with
 * CodeWiki's additions merged in, so every key CodeWiki does not own is
 * preserved. The caller read it under the wiki lock, so nothing lands between
 * that read and this replace.
 */
async function writePolicy(wikiDir: string, next: Partial<WikiPolicy>): Promise<void> {
  await mkdir(wikiDir, { recursive: true });
  await atomicReplace(policyPath(wikiDir), JSON.stringify(next, null, 2) + "\n");
}

/**
 * Is `wikiDir` an existing directory? A stamping write persists a detected
 * Trunk only into a wiki that already exists: a generation that later fails
 * must not leave a lone `policy.json` behind in a repo that has no wiki, and
 * the next write persists the value instead.
 */
export async function wikiDirExists(wikiDir: string): Promise<boolean> {
  try {
    return (await stat(wikiDir)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Persist what an accepted stamping write detected (ADR-0047:31). Called only
 * by the integrators, under the wiki lock and after the Page write succeeds,
 * so a refused or failed write persists nothing (ADR-0059).
 *
 * Each key is added only while it is absent: a value someone declared in the
 * meantime wins, even an unusable one, which the next write then refuses by
 * name rather than having it silently replaced. A `policy.json` nobody can
 * parse is left alone for the same reason, and so is a `code` that is not an
 * object: `code.root` is merged into it, beside any key it already holds.
 * Idempotent, and a no-op for empty writes, so a batch may apply the same
 * writes once per Page.
 */
export async function applyPolicyWrites(
  wikiDir: string,
  writes: PolicyWrites,
): Promise<void> {
  if (writes.trunk === undefined && writes.codeRoot === undefined) return;
  let existing: Partial<WikiPolicy> | null;
  try {
    existing = await readWikiPolicy(wikiDir);
  } catch {
    return;
  }
  const next: Partial<WikiPolicy> = { ...(existing ?? {}) };
  let changed = false;
  if (writes.trunk !== undefined && next.trunk === undefined) {
    next.trunk = writes.trunk;
    changed = true;
  }
  if (writes.codeRoot !== undefined && readCodeRoot(next).kind === "absent") {
    // Absent means `code` is missing or an object without `root`; an
    // unusable `code` reads invalid and is left for a person to correct.
    next.code = { ...(next.code ?? {}), root: writes.codeRoot };
    changed = true;
  }
  if (changed) await writePolicy(wikiDir, next);
}

type ResolveTrunkInput = {
  wikiDir: string;
  cwd: string;
  git?: GitPort;
};

/**
 * Resolve the **Trunk** for a wiki (ADR-0040, ADR-0059): the declared
 * `policy.json` value, or a detected one. Reads and stamping writes resolve it
 * the same way.
 *
 * - A trunk is accepted when it exists as a local branch *or* as its Tracking
 *   ref, so a clone that never created a local `main` (a CI checkout, a
 *   detached work tree) still has a Trunk basis and may still stamp.
 * - Detection reads `<remote>/HEAD` for the remote `CODEWIKI_TRUNK_REMOTE`
 *   names, else origin's, then probes `main` and `master`. Hardcoding
 *   `"main"` would break every `master` repo and every team on `develop`.
 * - A Tracking-ref configuration error (a stale or malformed
 *   `CODEWIKI_TRUNK_REMOTE`) fails the resolution with that error, naming the
 *   variable, rather than silently measuring against another remote. During
 *   detection it fails only a candidate that exists locally; a candidate with
 *   neither side is simply not the trunk, and the error is reported only when
 *   no other candidate resolves.
 * - Nothing is persisted here, ever: a read must not materialize policy (the
 *   same rule that keeps a GET from minting a `.codewiki/`), and which remote
 *   holds the trunk is a per-clone fact that never belongs in `policy.json`
 *   (ADR-0059, "Stamps, Commit carries and the Trunk basis"). A detected
 *   trunk is written back only by {@link applyPolicyWrites}, after an
 *   accepted stamping write has landed, so it becomes explicit and reviewable
 *   rather than silently re-derived per machine.
 */
export async function resolveTrunk(opts: ResolveTrunkInput): Promise<TrunkResolution> {
  const git = opts.git ?? systemGit;

  let policy: Partial<WikiPolicy> | null;
  try {
    policy = await readWikiPolicy(opts.wikiDir);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      notFound: false,
      unanswered: null,
    };
  }
  const misconfigured = (error: string): TrunkResolution => ({
    ok: false,
    error,
    notFound: false,
    unanswered: null,
  });
  const unanswered = (cause: GitCause, what: string): TrunkResolution => ({
    ok: false,
    error:
      `Git could not ${what} in ${opts.cwd} (${cause === "git-timed-out" ? "git timed out" : "git failed"}), ` +
      `so the trunk cannot be resolved this time. Retry.`,
    notFound: false,
    unanswered: cause,
  });

  /**
   * Both sides of one candidate. `found` when either side exists, with the
   * Tracking ref's own failure carried along; `unanswered` when neither side
   * was seen and a failed probe means one still might exist.
   */
  const sides = async (branch: string) => {
    const [local, tracking] = await Promise.all([
      git.localBranchExists(opts.cwd, branch),
      git.trackingRef(opts.cwd, branch),
    ]);
    const localExists = local.ok && local.value;
    if (!tracking.ok) {
      return { kind: "misconfigured" as const, error: tracking.error, localExists, local };
    }
    const trackingUnanswered = tracking.ref === null ? (tracking.unanswered ?? null) : null;
    if (localExists || tracking.ref) {
      return { kind: "found" as const, localExists, trackingRef: tracking.ref, trackingUnanswered };
    }
    const cause = !local.ok ? local.cause : trackingUnanswered;
    return cause ? { kind: "unanswered" as const, cause } : { kind: "absent" as const };
  };

  const declared = policy?.trunk;
  if (declared !== undefined) {
    if (typeof declared !== "string" || !isBranchName(declared)) {
      return misconfigured(
        `${WIKI_POLICY_FILE} declares an unusable trunk (${JSON.stringify(declared)}). ` +
          `Set "trunk" to a branch name.`,
      );
    }
    const side = await sides(declared);
    if (side.kind === "misconfigured") return misconfigured(side.error);
    if (side.kind === "unanswered") {
      return unanswered(side.cause, `check whether trunk "${declared}" has a local branch or Tracking ref`);
    }
    if (side.kind === "absent") {
      return misconfigured(
        `${WIKI_POLICY_FILE} declares trunk "${declared}", which has no local branch or ` +
          `Tracking ref in ${opts.cwd}. Fetch it, or correct the policy.`,
      );
    }
    return {
      ok: true,
      trunk: declared,
      detected: false,
      localExists: side.localExists,
      trackingRef: side.trackingRef,
      trackingUnanswered: side.trackingUnanswered,
    };
  }

  // Detection stops at the first candidate git could not check, as the
  // Tracking-ref resolution does: that candidate might be the trunk, and a
  // later one detected in its place would be stamped against and persisted
  // into policy.json (ADR-0059).
  const remote = process.env[TRUNK_REMOTE_ENV]?.trim() || "origin";
  const remoteDefault = await git.remoteDefaultBranch(opts.cwd, remote);
  if (!remoteDefault.ok) return unanswered(remoteDefault.cause, `read ${remote}/HEAD`);
  const candidates = [
    ...new Set([...(remoteDefault.value ? [remoteDefault.value] : []), ...TRUNK_PROBES]),
  ];
  let configError: string | null = null;
  for (const candidate of candidates) {
    if (!isBranchName(candidate)) continue;
    const side = await sides(candidate);
    if (side.kind === "misconfigured") {
      if (side.localExists) return misconfigured(side.error);
      if (!side.local.ok) {
        return unanswered(side.local.cause, `check whether "${candidate}" has a local branch`);
      }
      configError ??= side.error;
      continue;
    }
    if (side.kind === "unanswered") {
      return unanswered(side.cause, `check whether "${candidate}" has a local branch or Tracking ref`);
    }
    if (side.kind === "absent") continue;
    return {
      ok: true,
      trunk: candidate,
      detected: true,
      localExists: side.localExists,
      trackingRef: side.trackingRef,
      trackingUnanswered: side.trackingUnanswered,
    };
  }
  if (configError) return misconfigured(configError);

  return {
    ok: false,
    error:
      `Cannot determine the trunk for ${opts.cwd}: no ${remote}/HEAD, and neither ` +
      `${TRUNK_PROBES.map((b) => `"${b}"`).join(" nor ")} has a local branch or Tracking ref. ` +
      `Declare one in ${WIKI_POLICY_FILE} (e.g. {"trunk": "develop"}).`,
    notFound: true,
    unanswered: null,
  };
}


/**
 * Read the freshness thresholds, falling back per key to the ADR-0041 default.
 *
 * Never throws and never writes: a reader surface asks this on every render, so
 * a corrupt or absent `policy.json` degrades to the defaults rather than
 * breaking the page or materializing a file. (`resolveTrunk` is the opposite
 * case — it must refuse rather than guess, because an anchor captured against
 * the wrong branch is wrong forever.)
 */
export async function resolveFreshnessThresholds(
  wikiDir: string,
): Promise<FreshnessThresholds> {
  const policy = await readWikiPolicy(wikiDir).catch(() => null);
  const declared = (policy as Partial<WikiPolicy> | null)?.freshness;
  return {
    staleRatio: ratio(declared?.staleRatio) ?? DEFAULT_FRESHNESS_THRESHOLDS.staleRatio,
    lag: commits(declared?.lag) ?? DEFAULT_FRESHNESS_THRESHOLDS.lag,
  };
}

/** A usable fraction, or null for anything that would make the rule nonsense. */
function ratio(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : null;
}

/** A usable commit count, or null. */
function commits(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : null;
}
