/**
 * The fake GitPort: an in-memory adapter a test substitutes for {@link systemGit}
 * instead of building a temp repository.
 *
 * It lives beside the tests rather than in `src/lib/git.ts` because nothing in
 * production imports it. What it must not do is model a policy of its own, so
 * the shape checks, the answered/unanswered vocabulary and the Tracking-ref
 * resolution order all come from `@/lib/git-internal`, which the real adapter
 * reads from too.
 */

import { resolve } from "node:path";
import {
  fetchHeadUrl,
  indexFirstParentLine,
  parseGitVersion,
  type FileChange,
  type GitPort,
  type TrackingRefComparison,
  type TrunkCommit,
} from "@/lib/git";
import {
  answered,
  GIT_FAILED,
  GIT_TIMED_OUT,
  isBranchName,
  isFullRefname,
  isFullSha,
  isRevisionName,
  isSha,
  pinsAreFull,
  recordsTrackedFetch,
  refsDigestOf,
  REMOTE_PATTERN,
  resolveTrackingRef,
  shallowKeyOf,
  type TrackingRefResolution,
  trunkRemoteFromEnv,
} from "@/lib/git-internal";
import { containsPath, toPosixPath } from "@/lib/util/path";

/**
 * Fixture for {@link createFakeGit}. Every field defaults to the "no usable
 * git" answer (null), so a fake models exactly what the test declares.
 */
export type FakeGitFixture = {
  headSha?: string;
  /**
   * The trunk remote the port is pinned to, as `createSystemGit` pins one.
   * Omitted, the fake reads `CODEWIKI_TRUNK_REMOTE` as the real port does.
   */
  trunkRemote?: string;
  /**
   * Revision name → the full sha `resolveCommit` answers, null for a name
   * that resolves to no commit. A name not listed resolves to none when the
   * fixture lists any (or holds a {@link graph}, whose HEAD, refs and held
   * shas resolve too); with neither, git cannot answer.
   */
  revisions?: Record<string, string | null>;
  /** `"<before>..<after>"` → what `changesBetween` lists. Omit ⇒ `git-failed`. */
  changesBetween?: Record<string, FileChange[]>;
  /** Paths changed since any sha. Omit ⇒ no baseline (`git-failed`). */
  changedFiles?: string[];
  /** Paths dirty against HEAD. Omit ⇒ no usable git (`git-failed`). */
  dirtyFiles?: string[];
  /** old-path → new-path renames. Omit ⇒ `git-failed`. */
  renames?: Record<string, string>;
  /** `"<sha>:<path>"` → file contents for showFileAtSha; any other read is `git-failed`. */
  filesAtSha?: Record<string, string>;
  /** Tracked file listing; also returned for `untracked` listings. Omit ⇒ `git-failed`. */
  files?: string[];
  /** Untracked, non-ignored files returned only for `listFiles({ untracked: true })`. */
  untrackedFiles?: string[];
  /**
   * path → vouched blob sha, or null where the working tree diverges from the
   * index. Omit ⇒ no usable git (null).
   */
  fileShas?: Record<string, string | null>;
  /**
   * First-parent Trunk history, newest first — the Lag fixture (ADR-0041).
   * Omit ⇒ no usable history (null), like every other unset git answer. It
   * also names the trunk's tip: without a {@link graph}, `refTips` answers
   * `refs/heads/<trunk>` with its first commit and nothing else, and
   * `firstParentHistory` answers from that tip alone.
   */
  trunkHistory?: TrunkCommit[];
  /**
   * Branch topology: the trunk's name, the checked-out branch, the remote
   * refs, `<remote>/HEAD` and the fetch time (ADR-0040, ADR-0059).
   *
   * Omit it and a fixture that declares a `headSha` models the ordinary repo,
   * checked out on `main`, which is what the tests that merely need *a* git
   * repo mean. That default is scoped to this one field: without a `headSha`
   * there is still no usable git at all, and every branch answer stays null.
   * Set it to model a feature branch, a detached HEAD, a differently-named
   * trunk, or a missing ref.
   *
   * No flat fixture can stamp: the stamp check (I2) places HEAD's full sha on
   * a first-parent line, which only a {@link graph} describes. A test that
   * writes a Page models its history with `stampingGit` (`src/test`).
   */
  trunk?: FakeTrunkFixture;
  /**
   * A commit graph every history answer is derived from, so the placement
   * primitives, the Lag walk and the Tracking-ref comparison agree by
   * construction (ADR-0059). With one, the fixture declares a repository
   * whether or not it sets `headSha`, and the graph outranks `headSha`,
   * `trunkHistory` and the trunk fixture's `branches`, `remoteRefs`,
   * `upstream` and `tracking`; the trunk fixture still names the trunk, the
   * checked-out branch, `origin/HEAD` and the fetch time, and the flat fields
   * still answer what a graph does not describe (diffs, listings, contents).
   *
   * Without one, every placement primitive cannot answer, so the existing
   * fixtures model exactly what they did before placement existed.
   */
  graph?: FakeCommitGraph;
};

type FakeTrunkFixture = {
  /** Trunk branch name. Default `"main"`. */
  name?: string;
  /** Local branches that exist. Default: just the trunk. */
  branches?: string[];
  /** What `refs/remotes/origin/HEAD` names. Default: the trunk; null = unset. */
  originDefault?: string | null;
  /**
   * What `refs/remotes/<remote>/HEAD` names for remotes other than origin,
   * which `originDefault` covers. Default none: unset for every other remote.
   */
  remoteDefaults?: Record<string, string | null>;
  /** Checked-out branch. Default: the trunk. `"HEAD"` models a detached one. */
  branch?: string;
  /**
   * Remote-tracking refs this clone holds, as `<remote>/<branch>`. Default
   * none: no tracking ref, so a test that declares none gets no annotation.
   */
  remoteRefs?: string[];
  /** The trunk's configured upstream, as `<remote>/<branch>`. Default none. */
  upstream?: string | null;
  /**
   * The trunk against whichever tracking ref resolves, as of the last fetch.
   * Default 0/0: a resolved tracking ref that matches.
   */
  tracking?: Pick<TrackingRefComparison, "trackingOnly" | "localOnly">;
  /** When this clone last fetched, epoch ms. Default null: never recorded. */
  fetchedAt?: number | null;
};

/** One commit in a {@link FakeCommitGraph}. */
export type FakeGraphCommit = {
  /** Full sha. */
  sha: string;
  /** Full shas, first parent first. Default none: a root commit. */
  parents?: string[];
  /** Commit time, epoch ms. Default 0. */
  committedAt?: number;
  /** Paths this commit touched against its first parent. Default none. */
  files?: string[];
};

/**
 * A clone's history as a graph. Every field is read at call time, so a test
 * can move a ref or deepen the shallow boundary in place and the next call
 * sees it, as the next git spawn would.
 */
export type FakeCommitGraph = {
  /**
   * Every commit object the clone holds. One that no ref, HEAD or reflog
   * reaches models a present-but-unreachable object, which is not in the
   * clone as placement means it. Every parent a commit names must be here
   * too, unless the commit is on the `shallow` boundary; the fake
   * refuses a graph that breaks this rather than guess at a line.
   */
  commits: FakeGraphCommit[];
  /** Full refname → full sha: `refs/heads/main`, `refs/remotes/origin/main`. */
  refs: Record<string, string>;
  /** The full sha HEAD resolves to; null models an unborn HEAD. */
  head: string | null;
  /** Commits only a reflog still names; reachable, with their ancestors. */
  reflogOnly?: string[];
  /** A shallow clone: git reads each boundary commit as parentless. */
  shallow?: { boundary: string[] };
  /** What `partialCloneFilters` answers. Default none: a full clone. */
  partialFilters?: string[];
  /** `git version` output, e.g. `"2.45.0"`. Default: unreadable (null). */
  gitVersion?: string;
  /** The trunk's configured upstream, as `<remote>/<branch>`. Default none. */
  upstream?: string | null;
  /**
   * Methods that time out: a {@link GitAnswer} method answers
   * `git-timed-out`, any other its "no usable git" answer.
   */
  timeouts?: (keyof GitPort)[];
  /**
   * The work tree the deployment-shape questions are asked of (ADR-0059).
   * Default none: `showToplevel`, `isIgnored` and `gitlinksAmong` cannot
   * answer, because a commit graph alone describes no filesystem.
   */
  workTree?: FakeWorkTree;
  /**
   * The fetches this clone recorded, one entry per FETCH_HEAD line: `ref` as
   * `<remote>/<branch>`, the `sha` that fetch wrote, and the epoch ms `at` it
   * ran. An entry with `worktree` set models `<common>/worktrees/<name>/
   * FETCH_HEAD`, a fetch run from that linked worktree, which `fetchedSince`
   * ignores exactly as the real one does. Git rewrites the main checkout's
   * file whole on every fetch, so only the entries sharing the newest `at`
   * are in it. Default none: nothing was ever fetched.
   */
  fetchHeads?: Array<{ ref: string; sha: string; at: number; worktree?: string }>;
};

/** What a {@link FakeCommitGraph}'s clone says about its own files. */
export type FakeWorkTree = {
  /**
   * The top level, which `showToplevel` answers for any directory at or under
   * it, spelled with forward slashes as git prints it.
   */
  toplevel: string;
  /**
   * Paths relative to the top level that `check-ignore` reports ignored,
   * matched exactly as asked: a directory with its trailing slash.
   */
  ignored?: string[];
  /** Paths relative to the top level that the index holds as gitlinks. */
  gitlinks?: string[];
};

/** The methods that answer a {@link GitAnswer}, and so can report a timeout. */
const ANSWERING_METHODS: ReadonlySet<keyof GitPort> = new Set<keyof GitPort>([
  "headSha",
  "headFullSha",
  "repoFacts",
  "showToplevel",
  "partialCloneFilters",
  "isIgnored",
  "gitlinksAmong",
  "refTips",
  "currentBranch",
  "localBranchExists",
  "remoteDefaultBranch",
  "firstParentLine",
  "isAncestor",
  "mergeBases",
  "reachableCommits",
  "refsDigest",
  "firstParentHistory",
  "fetchedSince",
  "resolveCommit",
  "changesBetween",
  "changedFilesSince",
  "dirtyFiles",
  "renamedFilesSince",
  "showFileAtSha",
]);

function timedOutAnswer(method: keyof GitPort): unknown {
  if (ANSWERING_METHODS.has(method)) return GIT_TIMED_OUT;
  if (method === "trackingRef") {
    return { ok: true, ref: null, unanswered: "git-timed-out" } satisfies TrackingRefResolution;
  }
  return null;
}

/** Wrap every method so the ones `timeouts()` names answer as timed out. */
function withTimeouts(port: GitPort, timeouts: () => readonly (keyof GitPort)[]): GitPort {
  type Method = (this: unknown, ...args: unknown[]) => Promise<unknown>;
  const wrapped: Partial<Record<keyof GitPort, Method>> = {};
  for (const name of Object.keys(port) as (keyof GitPort)[]) {
    const method = port[name] as Method;
    wrapped[name] = function (this: unknown, ...args: unknown[]) {
      if (timeouts().includes(name)) return Promise.resolve(timedOutAnswer(name));
      return method.apply(this ?? wrapped, args);
    };
  }
  return wrapped as unknown as GitPort;
}

/**
 * Queries over a {@link FakeCommitGraph}, re-reading it on every call.
 *
 * Every parent a commit names must be held, unless the commit is on the
 * shallow boundary. Git does not skip a missing parent the way a filter would
 * (`rev-list --first-parent` dies on a missing first parent), and a fake that
 * skipped it would walk a merge's second parent as its first-parent line. So
 * such a graph is refused outright, on the call that reads it: a shallow
 * clone is modelled with `shallow.boundary`, never by leaving commits out.
 */
function graphModel(graph: FakeCommitGraph) {
  const lower = (sha: string) => sha.trim().toLowerCase();
  const boundary = () => new Set((graph.shallow?.boundary ?? []).map(lower));
  const commits = () => {
    const all = new Map(graph.commits.map((commit) => [lower(commit.sha), commit]));
    const cut = boundary();
    for (const [sha, commit] of all) {
      if (cut.has(sha)) continue;
      const missing = (commit.parents ?? []).map(lower).find((parent) => !all.has(parent));
      if (missing !== undefined) {
        throw new Error(
          `createFakeGit: commit ${sha} names parent ${missing}, which the graph does not ` +
            `hold. List it, or put ${sha} in shallow.boundary to model a shallow clone.`,
        );
      }
    }
    return all;
  };
  const refs = () =>
    new Map(Object.entries(graph.refs).map(([ref, sha]) => [ref, lower(sha)] as const));

  /** The parents git walks from `sha`: none from a shallow boundary commit. */
  const parentsOf = (
    sha: string,
    all: Map<string, FakeGraphCommit>,
    cut: Set<string>,
  ): string[] => (cut.has(sha) ? [] : (all.get(sha)?.parents ?? []).map(lower));

  /** The first-parent line from `tip`, newest first; empty when `tip` is not held. */
  const line = (tip: string): string[] => {
    const all = commits();
    const cut = boundary();
    const out: string[] = [];
    const seen = new Set<string>();
    for (let at: string | undefined = lower(tip); at && all.has(at) && !seen.has(at); ) {
      seen.add(at);
      out.push(at);
      at = parentsOf(at, all, cut)[0];
    }
    return out;
  };

  /** Every held commit reachable from `roots`, the roots included. */
  const ancestors = (roots: readonly string[]): Set<string> => {
    const all = commits();
    const cut = boundary();
    const found = new Set<string>();
    const queue = roots.map(lower).filter((sha) => all.has(sha));
    while (queue.length > 0) {
      const sha = queue.pop()!;
      if (found.has(sha)) continue;
      found.add(sha);
      queue.push(...parentsOf(sha, all, cut));
    }
    return found;
  };

  return {
    has: (sha: string) => commits().has(lower(sha)),
    /**
     * Every held commit, by lower-case sha. Each call re-reads the whole
     * graph, so a caller looking up many commits reads it once.
     */
    held: commits,
    refs,
    head: () => (graph.head ? lower(graph.head) : null),
    boundary: () => [...boundary()].sort(),
    line,
    ancestors,
    reachable: () => {
      const head = graph.head ? [graph.head] : [];
      return ancestors([...refs().values(), ...head, ...(graph.reflogOnly ?? [])]);
    },
    /** `rev-list --first-parent --count exclude..include`, as git counts it. */
    count: (exclude: string, include: string): number => {
      const excluded = ancestors([exclude]);
      return line(include).filter((sha) => !excluded.has(sha)).length;
    },
    /**
     * `merge-base --all a b`: the common ancestors no other common ancestor
     * descends from, sorted. A boundary commit is a root, as git reads it.
     */
    mergeBases: (a: string, b: string): string[] => {
      const fromA = ancestors([a]);
      const common = [...ancestors([b])].filter((sha) => fromA.has(sha));
      return common
        .filter((base) =>
          common.every((other) => other === base || !ancestors([other]).has(base)),
        )
        .sort();
    },
  };
}

/**
 * The URL a fake remote's fetches record, through the real {@link fetchHeadUrl}
 * so a fake FETCH_HEAD line is shaped exactly as git's.
 */
function fakeRemoteUrl(remote: string): string {
  return fetchHeadUrl(`file:///fake/${remote}.git`);
}

/** The test adapter — the second adapter that makes this seam real. */
export function createFakeGit(fixture: FakeGitFixture = {}): GitPort {
  const graphFixture = fixture.graph;
  const graph = graphFixture ? graphModel(graphFixture) : null;
  // Branch answers exist only for a fixture that declared a repo at all.
  const topology = graph || fixture.headSha ? (fixture.trunk ?? {}) : null;
  const trunkName = topology?.name ?? "main";
  const branches = topology?.branches ?? [trunkName];

  const remoteRefExists = (ref: string): boolean =>
    graph
      ? graph.refs().has(`refs/remotes/${ref}`)
      : (topology?.remoteRefs ?? []).includes(ref);

  // The real resolution order over the fixture's refs. Only the trunk carries
  // a modelled upstream; any other branch has none configured.
  const trunkRemote = () => fixture.trunkRemote ?? trunkRemoteFromEnv();
  const trackingRefOf = async (trunk: string): Promise<TrackingRefResolution> => {
    if (!topology) return { ok: true, ref: null };
    const upstream = graph ? graphFixture?.upstream : topology.upstream;
    return resolveTrackingRef(
      trunk,
      {
        upstream: async () => answered(trunk === trunkName ? (upstream ?? null) : null),
        exists: async (ref) => answered(remoteRefExists(ref)),
      },
      trunkRemote(),
    );
  };

  // Without a graph, the Lag fixture's newest commit is the one tip the fake
  // can name: the local trunk's.
  const flatTrunkRef = `refs/heads/${trunkName}`;
  const flatTip = (): string | null =>
    fixture.trunkHistory && branches.includes(trunkName)
      ? (fixture.trunkHistory[0]?.sha.toLowerCase() ?? null)
      : null;

  const port: GitPort = {
    async headSha() {
      const head = graph ? graph.head()?.slice(0, 7) : fixture.headSha;
      return head ? answered(head) : GIT_FAILED;
    },
    async headFullSha() {
      const head = graph?.head();
      return head ? answered(head) : GIT_FAILED;
    },
    async repoFacts(cwd) {
      if (!graph) return GIT_FAILED;
      const cut = graph.boundary();
      // The top level `showToplevel` answers, where a work tree is modelled,
      // so a caller reusing this one sees the same directory.
      const tree = graphFixture?.workTree;
      return answered({
        commonDir: resolve(cwd, ".git"),
        toplevel:
          tree && containsPath(tree.toplevel, cwd) ? toPosixPath(resolve(tree.toplevel)) : resolve(cwd),
        shallow: cut.length > 0,
        shallowKey: cut.length > 0 ? shallowKeyOf(cut.map((sha) => `${sha}\n`).join("")) : "full",
      });
    },
    async showToplevel(dir) {
      const tree = graphFixture?.workTree;
      if (!tree || !containsPath(tree.toplevel, dir)) return GIT_FAILED;
      return answered(toPosixPath(resolve(tree.toplevel)));
    },
    async partialCloneFilters() {
      if (!graph) return GIT_FAILED;
      return answered([...new Set(graphFixture?.partialFilters ?? [])].sort());
    },
    async isIgnored(cwd, path) {
      const tree = graphFixture?.workTree;
      if (!tree || !containsPath(tree.toplevel, cwd)) return GIT_FAILED;
      return answered((tree.ignored ?? []).includes(path));
    },
    async gitlinksAmong(cwd, paths) {
      const tree = graphFixture?.workTree;
      if (!tree || !containsPath(tree.toplevel, cwd)) return GIT_FAILED;
      const gitlinks = new Set(tree.gitlinks ?? []);
      return answered([...new Set(paths.filter((path) => gitlinks.has(path)))].sort());
    },
    async refTips(_cwd, refs) {
      if (!refs.every(isFullRefname)) return GIT_FAILED;
      const tips = new Map<string, string>();
      if (graph) {
        const all = graph.refs();
        for (const ref of refs) {
          const sha = all.get(ref);
          if (sha) tips.set(ref, sha);
        }
        return answered(tips);
      }
      if (!fixture.trunkHistory || refs.some((ref) => ref !== flatTrunkRef)) return GIT_FAILED;
      const tip = flatTip();
      if (tip && refs.length > 0) tips.set(flatTrunkRef, tip);
      return answered(tips);
    },
    async firstParentLine(_cwd, tip) {
      if (!graph || !isFullSha(tip) || !graph.has(tip)) return GIT_FAILED;
      return answered(indexFirstParentLine(graph.line(tip)));
    },
    async isAncestor(_cwd, ancestor, descendant) {
      if (!graph || !isFullSha(ancestor) || !isFullSha(descendant)) return GIT_FAILED;
      if (!graph.has(ancestor) || !graph.has(descendant)) return GIT_FAILED;
      return answered(graph.ancestors([descendant]).has(ancestor.toLowerCase()));
    },
    async mergeBases(_cwd, a, b) {
      if (!graph || !isFullSha(a) || !isFullSha(b)) return GIT_FAILED;
      if (!graph.has(a) || !graph.has(b)) return GIT_FAILED;
      return answered(graph.mergeBases(a, b));
    },
    async reachableCommits() {
      return graph ? answered(graph.reachable()) : GIT_FAILED;
    },
    async refsDigest() {
      if (!graph) return GIT_FAILED;
      const lines = [...graph.refs()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([ref, sha]) => `${sha} ${ref}`);
      return answered(refsDigestOf(lines));
    },
    async headReflogsStamp() {
      // A HEAD reflog moves with HEAD, and holds what only it still names.
      return JSON.stringify([graphFixture?.head ?? null, graphFixture?.reflogOnly ?? []]);
    },
    async gitVersion() {
      return graphFixture?.gitVersion ? parseGitVersion(graphFixture.gitVersion) : null;
    },
    async resolveCommit(_cwd, revision) {
      if (!isRevisionName(revision)) return GIT_FAILED;
      const listed = fixture.revisions;
      if (listed && Object.hasOwn(listed, revision)) return answered(listed[revision]);
      if (!graph) return listed ? answered(null) : GIT_FAILED;
      if (revision === "HEAD") return answered(graph.head());
      const refs = graph.refs();
      for (const ref of [revision, `refs/heads/${revision}`, `refs/remotes/${revision}`]) {
        const sha = refs.get(ref);
        if (sha) return answered(sha);
      }
      if (!isSha(revision)) return answered(null);
      const needle = revision.toLowerCase();
      const matches = [...graph.held().keys()].filter((sha) => sha.startsWith(needle));
      return answered(matches.length === 1 ? matches[0] : null);
    },
    async changesBetween(_cwd, before, after) {
      if (!isSha(before) || !isSha(after)) return GIT_FAILED;
      const listed = fixture.changesBetween?.[`${before}..${after}`];
      return listed
        ? answered(
            listed.map((change) => ({
              ...change,
              path: toPosixPath(change.path),
              ...(change.oldPath ? { oldPath: toPosixPath(change.oldPath) } : {}),
            })),
          )
        : GIT_FAILED;
    },
    async changedFilesSince() {
      return fixture.changedFiles ? answered(new Set(fixture.changedFiles.map(toPosixPath))) : GIT_FAILED;
    },
    async dirtyFiles() {
      return fixture.dirtyFiles ? answered(fixture.dirtyFiles.map(toPosixPath)) : GIT_FAILED;
    },
    async renamedFilesSince() {
      return fixture.renames ? answered(new Map(Object.entries(fixture.renames))) : GIT_FAILED;
    },
    async showFileAtSha(_cwd, sha, path) {
      const key = `${sha}:${toPosixPath(path)}`;
      return fixture.filesAtSha && Object.hasOwn(fixture.filesAtSha, key)
        ? answered(fixture.filesAtSha[key])
        : GIT_FAILED;
    },
    async listFiles(_cwd, opts) {
      if (!fixture.files) return GIT_FAILED;
      return answered(
        opts?.untracked
          ? [...fixture.files, ...(fixture.untrackedFiles ?? [])].map(toPosixPath)
          : fixture.files.map(toPosixPath),
      );
    },
    async listFilesWithShas() {
      if (!fixture.fileShas) return null;
      return new Map(
        Object.entries(fixture.fileShas).map(([path, sha]) => [toPosixPath(path), sha]),
      );
    },

    async currentBranch() {
      if (!topology) return GIT_FAILED;
      if (topology.branch !== undefined || !graph) return answered(topology.branch ?? trunkName);
      // The branch whose tip HEAD sits at, the trunk first; else detached.
      const head = graph.head();
      const all = graph.refs();
      if (head && all.get(flatTrunkRef) === head) return answered(trunkName);
      const local = [...all]
        .filter(([ref, sha]) => ref.startsWith("refs/heads/") && sha === head)
        .map(([ref]) => ref.slice("refs/heads/".length))
        .sort();
      return answered(local[0] ?? "HEAD");
    },

    async localBranchExists(_cwd, branch) {
      if (!topology) return answered(false);
      if (graph) return answered(isBranchName(branch) && graph.refs().has(`refs/heads/${branch}`));
      return answered(branches.includes(branch));
    },

    async firstParentHistory(_cwd, opts) {
      if (!isFullSha(opts.tip)) return GIT_FAILED;
      const bound = (commits: TrunkCommit[]) =>
        opts.limit ? commits.slice(0, Math.max(1, Math.floor(opts.limit))) : commits;
      if (graph) {
        if (!graph.has(opts.tip)) return GIT_FAILED;
        const held = graph.held();
        return answered(
          bound(
            graph.line(opts.tip).map((sha) => {
              const commit = held.get(sha);
              return {
                sha,
                committedAt: commit?.committedAt ?? 0,
                files: (commit?.files ?? []).map(toPosixPath),
              };
            }),
          ),
        );
      }
      const tip = flatTip();
      if (!fixture.trunkHistory || !tip || opts.tip.toLowerCase() !== tip) return GIT_FAILED;
      return answered(bound([...fixture.trunkHistory]));
    },

    trunkRemote,
    async trackingRef(_cwd, trunk) {
      return trackingRefOf(trunk);
    },

    async lastFetchAt(_cwd, trackingRef) {
      // The fixture dates the Tracking ref's last fetch; any other ref, or
      // none, has no fetch on record, as the real adapter reports.
      if (!topology || !trackingRef || !remoteRefExists(trackingRef)) return null;
      return topology.fetchedAt ?? null;
    },

    async fetchedSince(_cwd, trackingRef, sinceMs, { atSha }) {
      if (!graph) return GIT_FAILED;
      const judged = atSha.trim().toLowerCase();
      const slash = trackingRef.indexOf("/");
      const remote = trackingRef.slice(0, Math.max(0, slash));
      const now = graph.refs().get(`refs/remotes/${trackingRef}`);
      // Bound to the tip placement judged, as the real adapter is: a ref that
      // has moved off it since answers false, whatever the file records.
      if (
        !isFullSha(judged) ||
        !isBranchName(trackingRef) ||
        !REMOTE_PATTERN.test(remote) ||
        now !== judged
      ) {
        return answered(false);
      }
      // The main checkout's FETCH_HEAD, as the last fetch run there left it,
      // judged by the same line test the real adapter applies.
      const common = (graphFixture?.fetchHeads ?? []).filter((entry) => entry.worktree === undefined);
      if (common.length === 0) return answered(false);
      const at = Math.max(...common.map((entry) => entry.at));
      const content = common
        .filter((entry) => entry.at === at)
        .map((entry) => {
          const cut = entry.ref.indexOf("/");
          const url = fakeRemoteUrl(entry.ref.slice(0, Math.max(0, cut)));
          return `${entry.sha}\t\tbranch '${entry.ref.slice(cut + 1)}' of ${url}`;
        })
        .join("\n");
      const want = {
        branch: trackingRef.slice(slash + 1),
        url: fakeRemoteUrl(remote),
        sha: judged,
      };
      return answered(at >= sinceMs && recordsTrackedFetch(content, want));
    },

    async compareWithTrackingRef(cwd, branch, opts) {
      const self: GitPort = this ?? port;
      const { localSha, trackingSha } = opts ?? {};
      if (!pinsAreFull(localSha, trackingSha)) return null;
      if (graph) {
        if (!isBranchName(branch)) return null;
        const resolution = await self.trackingRef(cwd, branch);
        const tracking = resolution.ok ? resolution.ref : null;
        if (!tracking) return null;
        const all = graph.refs();
        const local = localSha ?? all.get(`refs/heads/${branch}`);
        const remote = trackingSha ?? all.get(`refs/remotes/${tracking}`);
        // A pin the clone does not hold is git's "bad revision".
        if (!local || !remote || !graph.has(local) || !graph.has(remote)) return null;
        return {
          trackingRef: tracking,
          trackingOnly: graph.count(local, remote),
          localOnly: graph.count(remote, local),
          fetchedAt: await self.lastFetchAt(cwd, tracking),
        };
      }
      // Only the trunk carries modelled counts; any other branch answers as a
      // local-only branch does. A full pin is accepted and ignored: the
      // fixture declares the counts, not the history.
      if (!topology || branch !== trunkName) return null;
      const resolution = await self.trackingRef(cwd, branch);
      const tracking = resolution.ok ? resolution.ref : null;
      if (!tracking) return null;
      return {
        trackingRef: tracking,
        trackingOnly: topology.tracking?.trackingOnly ?? 0,
        localOnly: topology.tracking?.localOnly ?? 0,
        fetchedAt: await self.lastFetchAt(cwd, tracking),
      };
    },

    async remoteDefaultBranch(_cwd, remote) {
      if (!topology) return answered(null);
      if (remote !== "origin") return answered(topology.remoteDefaults?.[remote] ?? null);
      return answered(
        topology.originDefault === undefined ? trunkName : topology.originDefault,
      );
    },
  };

  return graphFixture ? withTimeouts(port, () => graphFixture.timeouts ?? []) : port;
}

