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

/**
 * The **Trunk** a wiki measures and stamps against (ADR-0059). Beside the name
 * it carries what the reads and the stamp check need next: whether the trunk
 * exists as a local branch, and the clone's **Tracking ref** for it
 * (`<remote>/<branch>`, null when it has none). A Tracking-ref configuration
 * error is a failed resolution, never a fall-through to the local branch.
 */
export type TrunkResolution =
  | {
      ok: true;
      trunk: string;
      /** True when the value was auto-detected rather than read from disk. */
      detected: boolean;
      localExists: boolean;
      trackingRef: string | null;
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
 * Merge `trunk` into the policy already read from disk, preserving every key
 * CodeWiki does not own. The caller read `existing` under the wiki lock, so
 * nothing lands between that read and this replace.
 */
async function writeTrunk(
  wikiDir: string,
  existing: Partial<WikiPolicy>,
  trunk: string,
): Promise<void> {
  await mkdir(wikiDir, { recursive: true });
  await atomicReplace(
    policyPath(wikiDir),
    JSON.stringify({ ...existing, trunk }, null, 2) + "\n",
  );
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
 * parse is left alone for the same reason. Idempotent, and a no-op for empty
 * writes, so a batch may apply the same writes once per Page.
 */
export async function applyPolicyWrites(
  wikiDir: string,
  writes: PolicyWrites,
): Promise<void> {
  if (writes.trunk === undefined) return;
  let existing: Partial<WikiPolicy> | null;
  try {
    existing = await readWikiPolicy(wikiDir);
  } catch {
    return;
  }
  if (existing && existing.trunk !== undefined) return;
  await writeTrunk(wikiDir, existing ?? {}, writes.trunk);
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
