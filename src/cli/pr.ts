import { execFile as execFileCb } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { isBranchName, runGit, systemGit, type GitPort, type GitRun } from "@/lib/git";
import { formatCount } from "@/lib/format";
import { toPosixPath } from "@/lib/util/path";
import { openEvidencePlacement, type CloneFacts, type EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { LABEL_SHA_LENGTH } from "@/lib/wiki/placement/placement-summary";
import { ROUTING_MAP_FILE, WIKI_GITATTRIBUTES_FILE, WIKI_GITIGNORE_FILE } from "@/lib/wiki/store/layout";
import { isPrAllowlisted, pageSlugOf } from "@/lib/wiki/store/pr-allowlist";
import { checkRoutingMap, writeRoutingMap, type RoutingMapCheck } from "@/lib/wiki/store/routing-map";
import { checkWikiDirHygiene, ensureWikiDirHygiene } from "@/lib/wiki/store/wiki-dir-hygiene";
import { booleanFlag, parseArgs, stringFlag } from "./args";
import { CliError, EXIT, type CliIo, type ExitCode } from "./io";
import { readSweepRecord, renderPrBody } from "./pr-body";
import type { SweepReport } from "./sweep-schema";
import { resolveCliTarget, TARGET_FLAGS } from "./target";

const execFile = promisify(execFileCb);

export const PR_USAGE = `Usage: codewiki pr [--from <sweep.json>] [--topic <name>] [--message <title>]
                   [--remote <name>] [--no-push] [--dry-run] [--source <dir>] [--wiki <dir>]

Commit the wiki dir's changes for review (ADR-0059): stage only the files
CodeWiki owns there (Pages, index.json, policy.json, the hygiene files and the
committed audit trails), commit them on a new branch codewiki/<topic>-<sha12>
with a CodeWiki-Anchor trailer, push it, and open a pull request with gh (or
print the commands when gh is not installed).

The wiki dir's own repository takes the commit. In the in-repo shape that is
the code repository, which must be on its trunk with nothing dirty outside the
wiki dir. A wiki repository must be on the branch the PR should target.

  --from <file>     a codewiki sweep --refresh --json record: its Run anchor
                    and outcomes become the trailer and the PR description
  --topic <name>    the branch's topic (default: refresh with --from, else update)
  --message <title> the commit and PR title
  --remote <name>   where to push (default: the base branch's remote, else origin)
  --no-push         commit only, then print the push and gh commands
  --dry-run         show what would be staged and committed; change nothing
`;

export type GhRun = { kind: "ok"; stdout: string } | { kind: "missing" } | { kind: "failed"; stderr: string };

export type PrDeps = {
  git: GitPort;
  /** Run `gh`; `missing` when it is not installed. */
  gh: (cwd: string, args: readonly string[]) => Promise<GhRun>;
};

const PUSH_TIMEOUT_MS = 120_000;

async function systemGh(cwd: string, args: readonly string[]): Promise<GhRun> {
  try {
    const { stdout } = await execFile("gh", [...args], { cwd, timeout: PUSH_TIMEOUT_MS });
    return { kind: "ok", stdout };
  } catch (err) {
    const failed = err as { code?: unknown; stderr?: unknown; message?: string };
    if (failed.code === "ENOENT") return { kind: "missing" };
    return { kind: "failed", stderr: typeof failed.stderr === "string" ? failed.stderr : (failed.message ?? "") };
  }
}

const defaultDeps: PrDeps = { git: systemGit, gh: systemGh };

/** One `git status --porcelain -z` entry, path relative to the repository's top. */
type StatusEntry = { xy: string; path: string };

/** The anchor the trailer names: the code commit the wiki change describes. */
type Anchor = { ref: string; sha: string };

export async function prCommand(
  argv: readonly string[],
  io: CliIo,
  deps: PrDeps = defaultDeps,
): Promise<ExitCode> {
  const args = parseArgs(argv, {
    ...TARGET_FLAGS,
    from: "string",
    topic: "string",
    message: "string",
    remote: "string",
    "no-push": "boolean",
    "dry-run": "boolean",
    help: "boolean",
  });
  if (booleanFlag(args, "help")) {
    io.stdout(PR_USAGE);
    return EXIT.ok;
  }
  if (args.positionals.length > 0) {
    throw new CliError(`unexpected argument ${args.positionals[0]} (try --help)`, EXIT.usage);
  }
  const from = stringFlag(args, "from");
  const topic = stringFlag(args, "topic") ?? (from ? "refresh" : "update");
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/i.test(topic)) {
    throw new CliError("--topic expects letters, digits and dashes", EXIT.usage);
  }
  const remoteFlag = stringFlag(args, "remote");
  if (remoteFlag !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(remoteFlag)) {
    throw new CliError("--remote expects a remote's name", EXIT.usage);
  }
  const title = stringFlag(args, "message");
  if (title !== undefined && title.trim() === "") throw new CliError("--message is empty", EXIT.usage);
  const dryRun = booleanFlag(args, "dry-run");
  const push = !booleanFlag(args, "no-push");

  const sweep = from === undefined ? null : await readSweepRecord(from, io.cwd);
  const target = await resolveCliTarget(args, io);
  const refuse = (message: string, code: ExitCode = EXIT.refused): ExitCode => {
    io.stderr(`codewiki pr: ${message}\n`);
    return code;
  };

  // ---- The wiki dir's repository, by shape --------------------------------
  const placement = await openEvidencePlacement(target, { git: deps.git });
  const { facts } = placement;
  const { shape } = facts;
  if (shape.kind === "unknown") {
    return refuse(`CodeWiki cannot tell which repository holds the wiki dir: ${shape.why}`, EXIT.config);
  }
  let top: string;
  let wikiRel: string;
  if (shape.kind === "in-repo") {
    top = shape.toplevel;
    wikiRel = shape.wikiRel;
  } else {
    const own = await runGit(target.wikiDir, ["rev-parse", "--show-toplevel"]);
    const code = await runGit(target.cwd, ["rev-parse", "--show-toplevel"]);
    if (!own.ok) {
      return refuse(
        `${target.wikiDir} is not in a git repository, so there is nothing to open a PR from. ` +
          `Make the wiki dir a repository of its own (git init) or keep it in the code repository.`,
      );
    }
    const [ownTop, codeTop] = await Promise.all([
      realpath(own.stdout.trim()),
      code.ok ? realpath(code.stdout.trim()).catch(() => null) : null,
    ]);
    if (ownTop === codeTop) {
      return refuse(
        `the code repository ignores ${target.wikiDir} and it is not a repository of its own, ` +
          `so no commit can hold it. Make it one (git init) or stop ignoring it.`,
      );
    }
    top = ownTop;
    wikiRel = toPosixPath(relative(ownTop, await realpath(target.wikiDir)));
  }
  const wikiPrefix = wikiRel === "" ? "" : `${wikiRel}/`;
  const git = (gitArgs: readonly string[], timeoutMs?: number) =>
    runGit(top, gitArgs, timeoutMs ? { timeoutMs } : {});

  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (!head.ok) return refuse(`${top} has no commit yet; a PR needs a branch to target.`);
  const headSha = head.stdout.trim();
  const branchRun = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const currentBranch = branchRun.ok ? branchRun.stdout.trim() : null;

  // ---- Where the PR goes ---------------------------------------------------
  let base: string;
  if (shape.kind === "in-repo") {
    // Capture needs HEAD on the trunk (I2), and a PR branch cut anywhere else
    // would carry unrelated commits into the wiki review.
    const tips = [facts.local?.tip, facts.tracking?.tip].filter(Boolean);
    if (facts.trunk === null || !tips.includes(headSha)) {
      return refuse(
        `HEAD (${headSha.slice(0, LABEL_SHA_LENGTH)}) is not the tip of ${facts.trunk ?? "the trunk"}. ` +
          `Switch to ${facts.trunk ?? "the trunk"} and pull before opening a wiki PR.`,
      );
    }
    base = facts.trunk;
  } else {
    if (currentBranch === null) {
      return refuse(`the wiki repository at ${top} has a detached HEAD; check out the branch the PR should target.`);
    }
    if (currentBranch.startsWith("codewiki/")) {
      return refuse(
        `the wiki repository is already on ${currentBranch}. Stacking on a codewiki/* branch is not ` +
          `shipped yet; check out the branch the PR should target.`,
      );
    }
    base = currentBranch;
  }

  // ---- What changed --------------------------------------------------------
  const owned = (path: string) => path.startsWith(wikiPrefix) && isPrAllowlisted(path.slice(wikiPrefix.length));
  // Refusals first, so a refused run writes nothing.
  const before = await statusEntries(git);
  if (!before.ok) return refuse(`git status failed in ${top}: ${before.error}`, EXIT.failure);
  if (shape.kind === "in-repo") {
    const outside = before.entries.filter((entry) => !entry.path.startsWith(wikiPrefix)).map((entry) => entry.path);
    if (outside.length > 0) {
      return refuse(
        `the code repository has changes outside ${wikiRel}: ${listed(outside)}. ` +
          `Commit or stash them first, so the wiki PR holds only the wiki.`,
      );
    }
  }
  // The commit takes the whole index, so anything already staged must be
  // something this command would stage itself.
  const cached = await git(["diff", "--cached", "--name-only", "-z", "--no-renames"]);
  if (!cached.ok) return refuse(`git diff --cached failed in ${top}: ${gitFailure(cached)}`, EXIT.failure);
  const foreign = cached.stdout.split("\0").filter((path) => path && !owned(path));
  if (foreign.length > 0) {
    return refuse(
      `${listed(foreign)} ${foreign.length === 1 ? "is" : "are"} already staged and not CodeWiki's to commit. ` +
        `Unstage ${foreign.length === 1 ? "it" : "them"} (git restore --staged) first.`,
    );
  }

  // The hygiene files and a current Routing map belong in every wiki commit
  // (ADR-0013, ADR-0023 amendment); both writes are idempotent.
  const routing = await checkRoutingMap(target.wikiDir);
  let rebuiltIndex = false;
  if (!dryRun) {
    await ensureWikiDirHygiene(target.wikiDir);
    if (routing.state !== "current") {
      await writeRoutingMap(target.wikiDir);
      rebuiltIndex = true;
    }
  }
  const after = dryRun ? before : await statusEntries(git);
  if (!after.ok) return refuse(`git status failed in ${top}: ${after.error}`, EXIT.failure);
  // A dry run writes neither, so it lists what the real run would write.
  const pending = dryRun ? await pendingWrites(target.wikiDir, wikiPrefix, routing.state) : [];
  const inWiki = [
    ...after.entries.filter((entry) => entry.path.startsWith(wikiPrefix)),
    ...pending.filter((write) => !after.entries.some((entry) => entry.path === write.path)),
  ];
  const stage = inWiki.filter((entry) => owned(entry.path));
  const leftOut = inWiki.filter((entry) => !owned(entry.path));
  for (const entry of leftOut) {
    io.stderr(`codewiki pr: leaving ${entry.path} unstaged; it is not a file CodeWiki owns.\n`);
  }
  if (stage.length === 0) {
    io.stdout("Nothing to commit: the wiki dir has no changes to the files CodeWiki owns.\n");
    return EXIT.ok;
  }

  // ---- The commit ----------------------------------------------------------
  const anchor = await anchorOf(sweep, placement, facts);
  if (anchor === null) {
    io.stderr(
      "codewiki pr: the code clone's HEAD is not on its trunk, so the commit carries no CodeWiki-Anchor trailer.\n",
    );
  }
  const branch = `codewiki/${topic}-${(anchor?.sha ?? headSha).slice(0, LABEL_SHA_LENGTH)}`;
  if (!isBranchName(branch)) return refuse(`${branch} is not a usable branch name.`, EXIT.usage);
  const pages = stage.map((entry) => pageSlugOf(entry.path.slice(wikiPrefix.length))).filter((slug) => slug !== null);
  const subject = title?.trim() ?? defaultTitle(sweep, pages.length, anchor);
  const message = [subject, "", ...(anchor ? [`CodeWiki-Anchor: ${anchor.ref}@${anchor.sha}`] : [])].join("\n");
  const body = sweep ? renderPrBody(sweep) : updateBody(stage, wikiPrefix, anchor);

  if (dryRun) {
    io.stdout(
      [
        `Would commit ${formatCount(stage.length, "file")} in ${top} (${shape.kind}) on a new branch ${branch} ` +
          `for a PR into ${base}:`,
        ...stage.map(
          (entry) =>
            `  ${entry.xy.trim()} ${entry.path}` +
            (pending.some((write) => write.path === entry.path) ? " (CodeWiki writes it first)" : ""),
        ),
        "",
        message,
        "",
      ].join("\n"),
    );
    return EXIT.ok;
  }

  const switched = await git(["switch", "-c", branch]);
  if (!switched.ok) return refuse(`could not create ${branch}: ${gitFailure(switched)}`, EXIT.failure);
  for (let i = 0; i < stage.length; i += 100) {
    const chunk = stage.slice(i, i + 100).map((entry) => `:(literal)${entry.path}`);
    const added = await git(["add", "--all", "--", ...chunk]);
    if (!added.ok) return refuse(`git add failed: ${gitFailure(added)}`, EXIT.failure);
  }
  const scratch = await mkdtemp(join(tmpdir(), "codewiki-pr-"));
  const messageFile = join(scratch, "message.txt");
  const bodyFile = join(scratch, "body.md");
  await writeFile(messageFile, `${message}\n`, "utf8");
  await writeFile(bodyFile, body, "utf8");
  // Hooks run: a repository's commit checks apply to CodeWiki's commits too.
  const committed = await git(["commit", "--quiet", "-F", messageFile], PUSH_TIMEOUT_MS);
  if (!committed.ok) {
    return refuse(
      `git commit failed on ${branch} (the files stay staged): ${gitFailure(committed)}`,
      EXIT.failure,
    );
  }
  io.stdout(
    `Committed ${formatCount(stage.length, "file")} on ${branch}` +
      (rebuiltIndex ? " (index.json rebuilt first)" : "") +
      ".\n",
  );

  // ---- Push and PR ---------------------------------------------------------
  const remote = remoteFlag ?? (await remoteFor(git, base));
  const ghArgs = ["pr", "create", "--base", base, "--head", branch, "--title", subject, "--body-file", bodyFile];
  const printRest = (steps: string[]) => {
    io.stdout(["Then:", ...steps.map((step) => `  ${step}`), ""].join("\n"));
  };
  const ghLine = `gh ${ghArgs.map(shellQuote).join(" ")}`;
  const pushLine = `git -C ${shellQuote(top)} push -u ${remote ?? "<remote>"} ${branch}`;
  if (!push || remote === null) {
    if (push) io.stderr("codewiki pr: the repository has no remote to push to.\n");
    printRest([pushLine, ghLine]);
    return push ? EXIT.failure : EXIT.ok;
  }
  const pushed = await git(["push", "--quiet", "-u", remote, branch], PUSH_TIMEOUT_MS);
  if (!pushed.ok) {
    io.stderr(`codewiki pr: git push failed: ${gitFailure(pushed)}\n`);
    printRest([pushLine, ghLine]);
    return EXIT.failure;
  }
  const opened = await deps.gh(top, ghArgs);
  if (opened.kind === "ok") {
    io.stdout(opened.stdout.endsWith("\n") ? opened.stdout : `${opened.stdout}\n`);
    return EXIT.ok;
  }
  if (opened.kind === "missing") {
    io.stdout(`Pushed ${branch} to ${remote}. gh is not installed; open the PR with:\n  ${ghLine}\n`);
    return EXIT.ok;
  }
  io.stderr(`codewiki pr: gh pr create failed: ${opened.stderr.trim()}\n`);
  printRest([ghLine]);
  return EXIT.failure;
}

/**
 * The anchor for the trailer: the sweep's Run anchor, which every Page it
 * refreshed was stamped at; else the code clone's HEAD when it is on the
 * trunk's first-parent line, which is where a direct write captures (I2).
 */
async function anchorOf(
  sweep: SweepReport | null,
  placement: EvidencePlacement,
  facts: CloneFacts,
): Promise<Anchor | null> {
  if (sweep?.run?.anchor) return { ref: sweep.run.anchor.ref, sha: sweep.run.anchor.sha };
  if (facts.head === null || facts.trunk === null) return null;
  const on = await placement.membership(facts.head);
  if (!on.ok) return null;
  if (on.value.tracking && facts.tracking) return { ref: facts.tracking.ref, sha: facts.head };
  if (on.value.local) return { ref: facts.trunk, sha: facts.head };
  return null;
}

function defaultTitle(sweep: SweepReport | null, pages: number, anchor: Anchor | null): string {
  const at = anchor ? ` at ${anchor.ref}@${anchor.sha.slice(0, LABEL_SHA_LENGTH)}` : "";
  if (sweep?.run) {
    const updated = sweep.run.pages.filter((page) => page.status === "updated").length;
    return `Refresh ${formatCount(updated, "CodeWiki Page")}${at}`;
  }
  return pages > 0 ? `Update ${formatCount(pages, "CodeWiki Page")}${at}` : `Update the CodeWiki wiki${at}`;
}

/** The PR description without a sweep record: what changed, and the one check every wiki PR gets. */
function updateBody(stage: readonly StatusEntry[], wikiPrefix: string, anchor: Anchor | null): string {
  const verb = (xy: string) => (xy.includes("D") ? "deleted" : xy === "??" || xy.includes("A") ? "added" : "modified");
  return [
    "## CodeWiki update",
    "",
    ...(anchor ? [`Describes the code at \`${anchor.ref}@${anchor.sha.slice(0, LABEL_SHA_LENGTH)}\`.`, ""] : []),
    ...stage.map((entry) => `- \`${entry.path.slice(wikiPrefix.length)}\` (${verb(entry.xy)})`),
    "",
    "### Reviewer checklist",
    "",
    "- [ ] `codewiki index --check` passes",
    "",
  ].join("\n");
}

/**
 * The wiki-dir files a real run writes before staging: the hygiene files
 * when their block is missing rules, and `index.json` when it is not the map
 * the Pages build.
 */
async function pendingWrites(
  wikiDir: string,
  wikiPrefix: string,
  routing: RoutingMapCheck["state"],
): Promise<StatusEntry[]> {
  const hygiene = await checkWikiDirHygiene(wikiDir);
  const files = [
    ...(hygiene.gitignore ? [WIKI_GITIGNORE_FILE] : []),
    ...(hygiene.gitattributes ? [WIKI_GITATTRIBUTES_FILE] : []),
    ...(routing === "current" ? [] : [ROUTING_MAP_FILE]),
  ];
  return files.map((file) => ({
    xy: existsSync(join(wikiDir, file)) ? " M" : "??",
    path: `${wikiPrefix}${file}`,
  }));
}

/** The base branch's configured remote, else `origin` when it exists, else null. */
async function remoteFor(
  git: (args: readonly string[]) => Promise<GitRun>,
  base: string,
): Promise<string | null> {
  const configured = await git(["config", "--get", `branch.${base}.remote`]);
  if (configured.ok && configured.stdout.trim() && configured.stdout.trim() !== ".") {
    return configured.stdout.trim();
  }
  const remotes = await git(["remote"]);
  if (!remotes.ok) return null;
  const names = remotes.stdout.split(/\r?\n/).filter(Boolean);
  return names.includes("origin") ? "origin" : (names[0] ?? null);
}

/**
 * The work tree's changes as `XY path` entries, paths relative to the top
 * (porcelain ignores status.relativePaths). `-z` leaves paths unquoted, and
 * `--no-renames` keeps every entry to one path.
 */
async function statusEntries(
  git: (args: readonly string[]) => Promise<GitRun>,
): Promise<{ ok: true; entries: StatusEntry[] } | { ok: false; error: string }> {
  const status = await git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
  if (!status.ok) return { ok: false, error: gitFailure(status) };
  const entries = status.stdout
    .split("\0")
    .filter((record) => record.length > 3)
    .map((record) => ({ xy: record.slice(0, 2), path: record.slice(3) }));
  return { ok: true, entries };
}

function gitFailure(run: GitRun): string {
  if (run.ok) return "";
  return run.stderr.trim() || `${run.kind} ${run.code ?? ""}`.trim();
}

function listed(paths: readonly string[]): string {
  return paths.length <= 5 ? paths.join(", ") : `${paths.slice(0, 5).join(", ")} and ${paths.length - 5} more`;
}

/** Quote one argument for a POSIX shell line the user may paste. */
function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_./:@=-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}
