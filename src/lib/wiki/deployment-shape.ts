/**
 * The **deployment shape** of a WikiTarget (ADR-0059), derived from git in
 * each operation and never declared: whether the wiki dir belongs to the code
 * repository C's own history (the **In-repo shape**) or lives anywhere else (a
 * **Wiki repository**).
 *
 * The shape decides what an absent evidence value proves. An in-repo clone
 * that holds a Page holds every trunk commit that Page was stamped on, because
 * the Page arrived with the code, so a value it lacks was never on the trunk.
 * A wiki repository moves independently of C, so there a missing value may
 * simply be newer than C's last fetch.
 *
 * Server-only: it spawns git and reads the filesystem. Never memoized across
 * requests, because a `.gitignore` edit or a new submodule changes the answer.
 */

import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { systemGit, type GitAnswer, type GitPort } from "@/lib/git";
import { toPosixPath } from "@/lib/util/path";
import type { WikiTarget } from "./target";

export type DeploymentShape =
  /**
   * The wiki dir is part of C's own work tree and history. `toplevel` is C's
   * top level exactly as git prints it; `wikiRel` is the wiki dir relative to
   * it, in posix spelling.
   */
  | { kind: "in-repo"; toplevel: string; wikiRel: string }
  /**
   * Every other wiki dir. `why` names the first rule that ruled out the
   * in-repo shape. `gitlinkRel` is the path C's index holds as a gitlink at or
   * above the wiki dir, relative to C's top level: the uninitialized submodule
   * for `gitlink`, and for `own-repository` the wiki's own top level when C
   * records it as a submodule. C's diff lists that path whenever the wiki's
   * checkout moves or is dirty, and it is the wiki's, not source.
   */
  | {
      kind: "wiki-repository";
      why: "outside-work-tree" | "own-repository" | "gitlink" | "ignored";
      gitlinkRel?: string;
    }
  /**
   * The shape could not be decided. Read as a wiki repository, which proves
   * nothing about an absent value. `cause` says whether retrying can help,
   * because a stamping write refuses the two differently (ADR-0059, I2):
   *
   * - `git`: a `showToplevel`, `gitlinksAmong` or `isIgnored` call failed or
   *   timed out. The layout may be fine, so the write is refused as retryable.
   * - `layout`: a path could not be resolved, or the wiki dir is the code
   *   repository's own top level. Retrying changes nothing, so the write is
   *   refused as a configuration error quoting `why`.
   */
  | { kind: "unknown"; why: string; cause: "git" | "layout" };

/**
 * Windows and default macOS volumes treat `Wiki` and `wiki` as one directory,
 * so paths are compared case-folded there, as the registry does for wiki-dir
 * collisions (ADR-0023). Keyed off the OS rather than probed: the folded path
 * is compared, never opened.
 */
const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

function fold(path: string): string {
  return CASE_INSENSITIVE_FS ? path.toLowerCase() : path;
}

/** Is `path` the directory `root` or beneath it? Both must already be real paths. */
function within(root: string, path: string): boolean {
  const top = fold(root);
  const at = fold(path);
  return at === top || at.startsWith(top.endsWith(sep) ? top : top + sep);
}

/**
 * The wiki dir's nearest existing directory, and the segments below it that do
 * not exist yet. A wiki is often derived before its first write creates the
 * directory, and git can only be asked about a directory that exists.
 */
async function nearestExistingDir(path: string): Promise<{ dir: string; tail: string[] }> {
  let dir = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try {
      if ((await stat(dir)).isDirectory()) return { dir, tail };
    } catch {
      // Missing, or unreadable: keep walking up to one git can be run in.
    }
    const parent = dirname(dir);
    if (parent === dir) return { dir, tail };
    tail.unshift(basename(dir));
    dir = parent;
  }
}

function unknown(why: string, cause: "git" | "layout"): DeploymentShape {
  return { kind: "unknown", why, cause };
}

function causeOf(answer: Extract<GitAnswer<unknown>, { ok: false }>): string {
  return answer.cause === "git-timed-out" ? "git timed out" : "git failed";
}

/**
 * The gitlink a wiki cloned inside C's work tree sits at, when C records it as
 * a submodule: its top level relative to C's, if C's index holds that path as
 * a gitlink. An initialized submodule is shape (c), never (d), so without this
 * the path C's diff lists for it (a moved or dirty checkout) would read as
 * source (ADR-0059:149). The shape is decided before it is asked, so a git
 * failure leaves it out rather than undeciding the shape, and its reader then
 * counts the gitlink, the conservative side.
 */
async function submoduleAt(
  git: GitPort,
  realTop: string,
  realWikiTop: string,
): Promise<{ gitlinkRel?: string }> {
  const rel = toPosixPath(relative(realTop, realWikiTop));
  if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return {};
  const gitlinks = await git.gitlinksAmong(realTop, [rel]);
  return gitlinks.ok && gitlinks.value.includes(rel) ? { gitlinkRel: rel } : {};
}

/**
 * Derive the shape of `target`, in ADR-0059's order:
 *
 *   (a) C's top level, `Ctop`, from `rev-parse --show-toplevel` in the source root;
 *   (b) the wiki dir's nearest existing ancestor `E`, compared with `Ctop`
 *       through `realpath` (Node's promise `realpath` is the native one, which
 *       expands Windows 8.3 short names as git does) and case-folded where the
 *       filesystem folds case. Outside `Ctop` it is a wiki repository, decided
 *       without `check-ignore`, which exits 128 for a path outside the work
 *       tree;
 *   (c) `E`'s own top level must be `Ctop`: a wiki cloned inside C, or inside
 *       an initialized submodule, is its own repository. When C's index holds
 *       that top level as a gitlink (the wiki is the submodule), it is kept as
 *       `gitlinkRel`;
 *   (d) no path component from `Ctop` to the wiki dir may be a gitlink. An
 *       uninitialized submodule is an empty directory of C's work tree, so only
 *       the index says it belongs to another repository;
 *   (e) `check-ignore` must not ignore `<wikiRel>/`. The trailing slash lets a
 *       directory-only pattern match a directory that does not exist yet, and
 *       `--no-index` is never passed: a tracked path is in the repository
 *       whatever the ignore rules say.
 *
 * Lying inside C's work tree is not enough for the in-repo shape; the wiki dir
 * must travel with C's commits.
 *
 * `toplevel` is (a)'s answer when the caller already has it from the source
 * root (placement's `repoFacts` prints the same `--show-toplevel`), so it is
 * not asked twice.
 */
export async function deriveDeploymentShape(
  target: WikiTarget,
  opts: { git?: GitPort; toplevel?: GitAnswer<string> } = {},
): Promise<DeploymentShape> {
  const git = opts.git ?? systemGit;

  const [top, nearest] = await Promise.all([
    opts.toplevel ?? git.showToplevel(target.cwd),
    nearestExistingDir(target.wikiDir),
  ]);
  if (!top.ok) {
    return unknown(`${target.cwd} is not in a git work tree CodeWiki can read (${causeOf(top)}).`, "git");
  }

  let realTop: string;
  let realWiki: string;
  try {
    [realTop, realWiki] = await Promise.all([realpath(top.value), realpath(nearest.dir)]);
  } catch (err) {
    return unknown(`A path could not be resolved: ${err instanceof Error ? err.message : String(err)}`, "layout");
  }
  if (!within(realTop, realWiki)) return { kind: "wiki-repository", why: "outside-work-tree" };

  const wikiTop = await git.showToplevel(realWiki);
  if (!wikiTop.ok) {
    return unknown(`Git could not read the work tree holding ${nearest.dir} (${causeOf(wikiTop)}).`, "git");
  }
  let realWikiTop: string;
  try {
    realWikiTop = await realpath(wikiTop.value);
  } catch (err) {
    return unknown(`A path could not be resolved: ${err instanceof Error ? err.message : String(err)}`, "layout");
  }
  if (fold(realWikiTop) !== fold(realTop)) {
    return { kind: "wiki-repository", why: "own-repository", ...(await submoduleAt(git, realTop, realWikiTop)) };
  }

  const wikiRel = toPosixPath(join(relative(realTop, realWiki), ...nearest.tail));
  if (!wikiRel || wikiRel === ".") {
    return unknown("The wiki dir is the code repository's own top level.", "layout");
  }

  const segments = wikiRel.split("/");
  const components = segments.map((_, index) => segments.slice(0, index + 1).join("/"));
  const gitlinks = await git.gitlinksAmong(realTop, components);
  if (!gitlinks.ok) {
    return unknown(`Git could not list the index entries above the wiki dir (${causeOf(gitlinks)}).`, "git");
  }
  const gitlinkRel = components.find((component) => gitlinks.value.includes(component));
  if (gitlinkRel !== undefined) return { kind: "wiki-repository", why: "gitlink", gitlinkRel };

  const ignored = await git.isIgnored(realTop, `${wikiRel}/`);
  if (!ignored.ok) {
    return unknown(`Git could not say whether the wiki dir is ignored (${causeOf(ignored)}).`, "git");
  }
  if (ignored.value) return { kind: "wiki-repository", why: "ignored" };

  return { kind: "in-repo", toplevel: top.value, wikiRel };
}

/**
 * Does an evidence value missing from this clone prove it never reached the
 * trunk? Only in the in-repo shape (ADR-0059, "Evidence placement"): an
 * unknown shape proves nothing, like a wiki repository.
 */
export function absenceProvesOffTrunk(shape: DeploymentShape): boolean {
  return shape.kind === "in-repo";
}
