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
import { isBranchName, systemGit, TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import { atomicReplace } from "./atomic-file";

export const WIKI_POLICY_FILE = "policy.json";

export type WikiPolicy = {
  /** The one branch Freshness anchors may be captured on (ADR-0040). */
  trunk: string;
  /** When a Page is too far gone to patch (ADR-0041). */
  freshness: FreshnessThresholds;
};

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

export type TrunkResolution =
  | {
      ok: true;
      trunk: string;
      /** True when the value was auto-detected rather than read from disk. */
      detected: boolean;
    }
  | { ok: false; error: string };

/**
 * A Trunk resolved in `basis` mode, for the reads that project on the
 * **Trunk basis** (ADR-0059). It adds what those reads need next: whether the
 * trunk exists as a local branch, and the clone's **Tracking ref** for it
 * (`<remote>/<branch>`, null when it has none). A Tracking-ref configuration
 * error is a failed resolution, never a fall-through to the local branch.
 */
export type BasisTrunkResolution =
  | (Extract<TrunkResolution, { ok: true }> & {
      localExists: boolean;
      trackingRef: string | null;
    })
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

/** Merge one key into `policy.json`, preserving every key CodeWiki doesn't own. */
async function writeTrunk(wikiDir: string, trunk: string): Promise<void> {
  const existing = (await readWikiPolicy(wikiDir).catch(() => null)) ?? {};
  await mkdir(wikiDir, { recursive: true });
  await atomicReplace(
    policyPath(wikiDir),
    JSON.stringify({ ...existing, trunk }, null, 2) + "\n",
  );
}

async function wikiDirExists(wikiDir: string): Promise<boolean> {
  try {
    return (await stat(wikiDir)).isDirectory();
  } catch {
    return false;
  }
}

type ResolveTrunkInput = {
  wikiDir: string;
  cwd: string;
  git?: GitPort;
};

/**
 * Resolve the **Trunk** for a wiki: the declared `policy.json` value, or a
 * detected one on first use.
 *
 * Detection reads `refs/remotes/origin/HEAD` and falls back to probing `main`
 * then `master` — hardcoding `"main"` would break every `master` repo and every
 * team on `develop`. The detected value is *written back* so it becomes
 * explicit and reviewable rather than silently re-derived per machine, which is
 * the property that makes a shared wiki's anchors comparable at all.
 *
 * `persist` is the caller's assertion that this resolution belongs to an
 * anchor-capturing **Publication** — the only context allowed to create the
 * file. A read must never materialize policy (the same rule that keeps a GET
 * from minting a `.codewiki/`), and detection on a wiki dir that does not exist
 * yet is deliberately *not* persisted: a generation that later fails must not
 * leave a lone `policy.json` behind in a repo that has no wiki.
 *
 * `mode` selects the rule. `local`, the default, is the rule above: the trunk
 * must exist as a local branch. Every write keeps it until P5.2. `basis` is
 * the read-side rule of ADR-0059 ({@link resolveBasisTrunk}), which never
 * persists.
 */
export async function resolveTrunk(
  opts: ResolveTrunkInput & { mode: "basis"; persist?: never },
): Promise<BasisTrunkResolution>;
export async function resolveTrunk(
  opts: ResolveTrunkInput & { mode?: "local"; persist?: boolean },
): Promise<TrunkResolution>;
export async function resolveTrunk(
  opts: ResolveTrunkInput & { mode?: "local" | "basis"; persist?: boolean },
): Promise<TrunkResolution | BasisTrunkResolution> {
  if (opts.mode === "basis") return resolveBasisTrunk(opts);
  const git = opts.git ?? systemGit;

  let policy: Partial<WikiPolicy> | null;
  try {
    policy = await readWikiPolicy(opts.wikiDir);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const declared = policy?.trunk;
  if (declared !== undefined) {
    if (typeof declared !== "string" || !isBranchName(declared)) {
      return {
        ok: false,
        error:
          `${WIKI_POLICY_FILE} declares an unusable trunk (${JSON.stringify(declared)}). ` +
          `Set "trunk" to a local branch name.`,
      };
    }
    if (!(await git.localBranchExists(opts.cwd, declared))) {
      return {
        ok: false,
        error:
          `${WIKI_POLICY_FILE} declares trunk "${declared}", which does not exist in ${opts.cwd}. ` +
          `Fetch or rename the branch, or correct the policy.`,
      };
    }
    return { ok: true, trunk: declared, detected: false };
  }

  const origin = await git.remoteDefaultBranch(opts.cwd, "origin");
  const candidates = [...(origin ? [origin] : []), ...TRUNK_PROBES];
  for (const candidate of candidates) {
    if (!isBranchName(candidate)) continue;
    if (!(await git.localBranchExists(opts.cwd, candidate))) continue;
    if (opts.persist && (await wikiDirExists(opts.wikiDir))) {
      await writeTrunk(opts.wikiDir, candidate);
    }
    return { ok: true, trunk: candidate, detected: true };
  }

  return {
    ok: false,
    error:
      `Cannot determine the trunk for ${opts.cwd}: no origin/HEAD, and neither ` +
      `${TRUNK_PROBES.map((b) => `"${b}"`).join(" nor ")} exists locally. ` +
      `Declare one in ${WIKI_POLICY_FILE} (e.g. {"trunk": "develop"}).`,
  };
}

/**
 * `resolveTrunk`'s `basis` mode (ADR-0059). `local` mode, above, is
 * today's rule and stays the only mode `resolveAnchor` uses until P5.2 moves
 * stamping onto the Tracking ref; the reads use this one.
 *
 * - A trunk is accepted when it exists as a local branch *or* as its Tracking
 *   ref, so a clone that never created a local `main` (a CI checkout, a
 *   detached work tree) still has a Trunk basis.
 * - Detection reads `<remote>/HEAD` for the remote `CODEWIKI_TRUNK_REMOTE`
 *   names, else origin's, then probes `main` and `master`.
 * - A Tracking-ref configuration error (a stale or malformed
 *   `CODEWIKI_TRUNK_REMOTE`) fails the resolution with that error, naming the
 *   variable, rather than silently measuring against another remote. During
 *   detection it fails only a candidate that exists locally; a candidate with
 *   neither side is simply not the trunk, and the error is reported only when
 *   no other candidate resolves.
 * - Nothing is persisted, ever: a read must not materialize policy, and which
 *   remote holds the trunk is a per-clone fact that never belongs in
 *   `policy.json` (ADR-0059, "Stamps, Commit carries and the Trunk basis").
 */
async function resolveBasisTrunk(opts: ResolveTrunkInput): Promise<BasisTrunkResolution> {
  const git = opts.git ?? systemGit;

  let policy: Partial<WikiPolicy> | null;
  try {
    policy = await readWikiPolicy(opts.wikiDir);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), notFound: false };
  }

  const sides = async (branch: string) => {
    const [localExists, tracking] = await Promise.all([
      git.localBranchExists(opts.cwd, branch),
      git.trackingRef(opts.cwd, branch),
    ]);
    return { localExists, tracking };
  };

  const declared = policy?.trunk;
  if (declared !== undefined) {
    if (typeof declared !== "string" || !isBranchName(declared)) {
      return {
        ok: false,
        error:
          `${WIKI_POLICY_FILE} declares an unusable trunk (${JSON.stringify(declared)}). ` +
          `Set "trunk" to a branch name.`,
        notFound: false,
      };
    }
    const { localExists, tracking } = await sides(declared);
    if (!tracking.ok) return { ok: false, error: tracking.error, notFound: false };
    if (!localExists && !tracking.ref) {
      return {
        ok: false,
        error:
          `${WIKI_POLICY_FILE} declares trunk "${declared}", which has no local branch or ` +
          `Tracking ref in ${opts.cwd}. Fetch it, or correct the policy.`,
        notFound: false,
      };
    }
    return { ok: true, trunk: declared, detected: false, localExists, trackingRef: tracking.ref };
  }

  const remote = process.env[TRUNK_REMOTE_ENV]?.trim() || "origin";
  const remoteDefault = await git.remoteDefaultBranch(opts.cwd, remote);
  const candidates = [...new Set([...(remoteDefault ? [remoteDefault] : []), ...TRUNK_PROBES])];
  let configError: string | null = null;
  for (const candidate of candidates) {
    if (!isBranchName(candidate)) continue;
    const { localExists, tracking } = await sides(candidate);
    if (!tracking.ok) {
      if (localExists) return { ok: false, error: tracking.error, notFound: false };
      configError ??= tracking.error;
      continue;
    }
    if (!localExists && !tracking.ref) continue;
    return { ok: true, trunk: candidate, detected: true, localExists, trackingRef: tracking.ref };
  }
  if (configError) return { ok: false, error: configError, notFound: false };

  return {
    ok: false,
    error:
      `Cannot determine the trunk for ${opts.cwd}: no ${remote}/HEAD, and neither ` +
      `${TRUNK_PROBES.map((b) => `"${b}"`).join(" nor ")} has a local branch or Tracking ref. ` +
      `Declare one in ${WIKI_POLICY_FILE} (e.g. {"trunk": "develop"}).`,
    notFound: true,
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
