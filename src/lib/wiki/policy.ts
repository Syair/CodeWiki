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
import { isBranchName, systemGit, type GitPort } from "@/lib/git";
import { atomicReplace } from "./atomic-file";

export const WIKI_POLICY_FILE = "policy.json";

export type WikiPolicy = {
  /** The one branch Freshness anchors may be captured on (ADR-0040). */
  trunk: string;
};

export type TrunkResolution =
  | {
      ok: true;
      trunk: string;
      /** True when the value was auto-detected rather than read from disk. */
      detected: boolean;
    }
  | { ok: false; error: string };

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
 */
export async function resolveTrunk(opts: {
  wikiDir: string;
  cwd: string;
  git?: GitPort;
  persist?: boolean;
}): Promise<TrunkResolution> {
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

  const origin = await git.originDefaultBranch(opts.cwd);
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
