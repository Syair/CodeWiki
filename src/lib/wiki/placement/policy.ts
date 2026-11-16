/**
 * **Wiki policy** (CONTEXT.md): the settings a team sharing a wiki must agree
 * on, kept in `policy.json` in the wiki dir.
 *
 * The dividing rule against the home-dir registry is ownership, not
 * convenience: if two developers sharing one wiki could legitimately disagree
 * about a key it is *registry* state; otherwise it is policy. The **Trunk** is
 * a fact about the repository — identical for everyone — so it lives here, and
 * living in the wiki dir is also what lets the **Live endpoint** honour it
 * while continuing to bypass the registry.
 *
 * A key lives in exactly one of the two files, forever, so there is never a
 * precedence order to resolve.
 */

import { mkdir, readFile, stat } from "node:fs/promises";
import {
  FULL_SHA_PATTERN,
  gitCauseText,
  isBranchName,
  systemGit,
  type GitCause,
  type GitPort,
} from "@/lib/git";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { newUlid } from "@/lib/wiki/page/id";
import { hasMintedIdFormat, type MintedId } from "@/lib/wiki/page/id-format";
import { WIKI_POLICY_FILE, wikiPolicyPath as policyPath } from "@/lib/wiki/store/layout";

type WikiPolicy = {
  /** The one branch Freshness anchors may be captured on. */
  trunk: string;
  /** When a Page is too far gone to patch. */
  freshness: FreshnessThresholds;
  /**
   * The code repository a **Wiki repository** documents:
   * `root` is the full sha of the first-parent root of its trunk, so a
   * `CODEWIKI_TARGET` pointed at another repository is one configuration
   * error rather than every Page reading as missing evidence. Written by the
   * first accepted interactive stamping write, never an Unattended one. An
   * in-repo wiki cannot be mis-pointed, and never reads or gains the key.
   */
  code?: { root: string };
  /**
   * The **Project id** (CONTEXT.md): `id` names the documented project in
   * every checkout of this wiki, on every machine. Policy by the dividing
   * rule, since two developers sharing one wiki cannot disagree about which
   * project it documents. Written only by {@link changeProjectId}, never by
   * a read or a Page write.
   */
  project?: { id: string };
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
  return typeof root === "string" && FULL_SHA_PATTERN.test(root)
    ? { kind: "valid", value: root }
    : { kind: "invalid", raw: root };
}

/** A **Project id**: a minted id, as {@link parseProjectId} accepted it. */
export type ProjectId = MintedId<"project">;

/**
 * Where a stored or typed value becomes a {@link ProjectId}; null for anything
 * else. A reader URL's project segment is read in `reader-url.ts` instead,
 * which a browser loads and so cannot import this file.
 */
export function parseProjectId(raw: unknown): ProjectId | null {
  return typeof raw === "string" && hasMintedIdFormat(raw) ? (raw as ProjectId) : null;
}

/**
 * What a policy says about `project.id` ({@link readProjectId}), read as
 * `code.root` is: nothing (`absent`), a ULID (`valid`), or something no
 * link could carry (`invalid`, with what was found), which is a
 * configuration error to correct rather than a key to overwrite.
 */
export type ProjectIdReading =
  | { kind: "absent" }
  | { kind: "valid"; id: ProjectId }
  | { kind: "invalid"; raw: unknown };

/**
 * Read `project.id` from a policy already read from disk. A `project` that
 * is not an object, or an `id` that is not a ULID in its one spelling, is
 * `invalid`: a lowercase or truncated id would be a second name for the
 * project, and links minted from either spelling would not match.
 */
export function readProjectId(policy: Partial<WikiPolicy> | null): ProjectIdReading {
  const project: unknown = policy?.project;
  if (project === undefined) return { kind: "absent" };
  if (project === null || typeof project !== "object" || Array.isArray(project)) {
    return { kind: "invalid", raw: project };
  }
  const raw: unknown = (project as { id?: unknown }).id;
  if (raw === undefined) return { kind: "absent" };
  const id = parseProjectId(raw);
  return id ? { kind: "valid", id } : { kind: "invalid", raw };
}

/**
 * The two numbers the repair recommendation keys on.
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
 * These are guesses, to be calibrated by dogfooding.
 * Half a Page's citations drifting is a lot; forty commits over its cited files
 * is roughly a couple of days at 20-30 commits/day.
 */
export const DEFAULT_FRESHNESS_THRESHOLDS: FreshnessThresholds = {
  staleRatio: 0.5,
  lag: 40,
};

/**
 * The **Trunk** a wiki measures and stamps against. Beside the name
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
type TrunkResolution =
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
 * has landed. Empty when there is nothing to record,
 * when the value is already declared, or when the caller may not persist
 * policy at all (an Unattended run).
 */
export type PolicyWrites = {
  /** A detected Trunk, recorded so it becomes explicit and reviewable. */
  trunk?: string;
  /**
   * A Wiki repository's `code.root`, the first-parent root of
   * the code trunk the stamp was verified on. Never set in the in-repo shape.
   */
  codeRoot?: string;
};

/** Branches probed, in order, when `policy.json` declares no Trunk. */
const TRUNK_PROBES = ["main", "master"] as const;

/**
 * `policy.json` as it is on disk. The four states stay apart because their
 * remedies differ: a `missing` file is no policy yet, a `corrupt` one is a
 * person's to repair, and an `unreadable` one (permissions, a directory in
 * its place) says nothing about what it holds.
 */
type PolicyFile =
  | { kind: "missing" }
  | { kind: "read"; policy: Partial<WikiPolicy> }
  | { kind: "corrupt"; why: "not-json" | "not-object" }
  | { kind: "unreadable"; error: unknown };

async function readPolicyFile(wikiDir: string): Promise<PolicyFile> {
  let raw: string;
  try {
    raw = await readFile(policyPath(wikiDir), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "unreadable", error };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "corrupt", why: "not-json" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "corrupt", why: "not-object" };
  }
  return { kind: "read", policy: parsed as Partial<WikiPolicy> };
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
  const file = await readPolicyFile(wikiDir);
  switch (file.kind) {
    case "missing":
      return null;
    case "read":
      return file.policy;
    case "unreadable":
      throw file.error;
    case "corrupt":
      throw new Error(
        file.why === "not-json"
          ? `${policyPath(wikiDir)} is not valid JSON. Repair or delete it — CodeWiki will not ` +
            `guess a Trunk while a policy file exists.`
          : `${policyPath(wikiDir)} must contain a JSON object.`,
      );
  }
}

/** Why a policy file gave no Project id, worded for the person who must repair it. */
function policyFileProblem(
  wikiDir: string,
  file: Extract<PolicyFile, { kind: "corrupt" | "unreadable" }>,
): string {
  if (file.kind === "unreadable") {
    const cause = file.error instanceof Error ? file.error.message : String(file.error);
    return `${policyPath(wikiDir)} could not be read (${cause}).`;
  }
  return file.why === "not-json"
    ? `${policyPath(wikiDir)} is not valid JSON.`
    : `${policyPath(wikiDir)} must contain a JSON object.`;
}

/**
 * What a wiki dir says about its **Project id**: a {@link ProjectIdReading},
 * or why its policy file gave none. A wiki dir or `policy.json` that does not
 * exist reads `absent`. `corrupt` and `unreadable` are neither absent nor
 * invalid: the file may well hold an id, so nothing may mint over it.
 */
export type WikiProjectIdReading =
  | ProjectIdReading
  | { kind: "corrupt"; problem: string }
  | { kind: "unreadable"; problem: string };

/**
 * Read a wiki dir's Project id. Never throws and never writes: a reader asks
 * this to resolve a link, and a read that minted would hand two checkouts of
 * one unmigrated wiki two different ids.
 */
export async function readWikiProjectId(wikiDir: string): Promise<WikiProjectIdReading> {
  const file = await readPolicyFile(wikiDir);
  if (file.kind === "corrupt" || file.kind === "unreadable") {
    return { kind: file.kind, problem: policyFileProblem(wikiDir, file) };
  }
  return readProjectId(file.kind === "read" ? file.policy : null);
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
 * Persist what an accepted stamping write detected. Called only
 * by the integrators, under the wiki lock and after the Page write succeeds,
 * so a refused or failed write persists nothing.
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

/**
 * The two explicit actions that write a Project id. `init` gives a wiki its
 * first one. `fork` declares this wiki an independent project and replaces
 * the id it was copied with; it names that id, so a retry, or a run against
 * the wrong wiki, finds another id and changes nothing.
 */
export type ProjectIdRequest = { kind: "init" } | { kind: "fork"; from: ProjectId };

/** What {@link changeProjectId} did. Only `minted` and `forked` wrote. */
export type ProjectIdChange =
  | { status: "kept"; id: ProjectId }
  | { status: "minted"; id: ProjectId }
  | { status: "forked"; id: ProjectId; from: ProjectId }
  /** A fork named an id this wiki does not hold: `found` is what it holds, null for none. */
  | { status: "fork-mismatch"; found: ProjectId | null }
  | { status: "invalid"; raw: unknown }
  | { status: "corrupt" | "unreadable" | "unwritable"; problem: string }
  /** The wiki dir does not exist: an id is never what creates one. */
  | { status: "no-wiki" };

/**
 * Give a wiki its Project id, or replace it for a fork. The caller holds the
 * wiki lock and has checked its authority (`establishProjectId` in
 * `wiki/publication/project-id.ts` does both), so the read this decides from
 * is the state it writes over.
 *
 * It converges: the answer is derived from what `policy.json` holds now, so a
 * second `init` keeps the id the first minted, and a second `fork` no longer
 * finds the id it names. A value that reads `invalid`, and a file nobody can
 * parse, are reported and left byte for byte as they are, as
 * {@link applyPolicyWrites} leaves an unusable `code.root`. Every key
 * CodeWiki does not own is preserved, inside `project` too.
 */
export async function changeProjectId(
  wikiDir: string,
  request: ProjectIdRequest,
): Promise<ProjectIdChange> {
  if (!(await wikiDirExists(wikiDir))) return { status: "no-wiki" };
  const file = await readPolicyFile(wikiDir);
  if (file.kind === "corrupt" || file.kind === "unreadable") {
    return { status: file.kind, problem: policyFileProblem(wikiDir, file) };
  }
  const policy = file.kind === "read" ? file.policy : {};
  const reading = readProjectId(policy);
  if (reading.kind === "invalid") return { status: "invalid", raw: reading.raw };
  const held = reading.kind === "valid" ? reading.id : null;
  if (request.kind === "init" && held) return { status: "kept", id: held };
  if (request.kind === "fork" && held !== request.from) {
    return { status: "fork-mismatch", found: held };
  }

  const id = newUlid() as ProjectId;
  try {
    await writePolicy(wikiDir, { ...policy, project: { ...policy.project, id } });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    return {
      status: "unwritable",
      problem: `${policyPath(wikiDir)} could not be written (${cause}).`,
    };
  }
  return request.kind === "fork"
    ? { status: "forked", id, from: request.from }
    : { status: "minted", id };
}

type ResolveTrunkInput = {
  wikiDir: string;
  cwd: string;
  git?: GitPort;
};

/**
 * Resolve the **Trunk** for a wiki: the declared
 * `policy.json` value, or a detected one. Reads and stamping writes resolve it
 * the same way.
 *
 * - A trunk is accepted when it exists as a local branch *or* as its Tracking
 *   ref, so a clone that never created a local `main` (a CI checkout, a
 *   detached work tree) still has a Trunk basis and may still stamp.
 * - Detection reads `<remote>/HEAD` for the port's trunk remote
 *   (`CODEWIKI_TRUNK_REMOTE` by default), else origin's, then probes `main`
 *   and `master`. Hardcoding `"main"` would break every `master` repo and
 *   every team on `develop`.
 * - A Tracking-ref configuration error (a stale or malformed
 *   `CODEWIKI_TRUNK_REMOTE`) fails the resolution with that error, naming the
 *   variable, rather than silently measuring against another remote. During
 *   detection it fails only a candidate that exists locally; a candidate with
 *   neither side is simply not the trunk, and the error is reported only when
 *   no other candidate resolves.
 * - Nothing is persisted here, ever: a read must not materialize policy (the
 *   same rule that keeps a GET from minting a `.codewiki/`), and which remote
 *   holds the trunk is a per-clone fact that never belongs in `policy.json`.
 *   A detected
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
      `Git could not ${what} in ${opts.cwd} (${gitCauseText(cause)}), ` +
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
  // into policy.json.
  const remote = git.trunkRemote() ?? "origin";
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
 * Read the freshness thresholds, falling back per key to the default.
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
