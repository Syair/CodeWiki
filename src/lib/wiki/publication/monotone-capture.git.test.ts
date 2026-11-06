/**
 * Monotone capture (I6) and the Missing-evidence confirmation against real
 * clones (ADR-0059): git, not a fake, writes the FETCH_HEAD a confirmation
 * rests on, and says where a linked worktree's fetch lands.
 *
 *   server main:  c1 ─ c2 ─ c3       feature: c3 ─ f1
 *   server only:  c3 ─ pr            (refs/pull/1/head: no clone fetches it)
 *
 * Each case clones C over file:// and, for the wiki repository shape, reads a
 * wiki dir W that sits beside it, outside its work tree. Every wiki dir
 * declares trunk main, so no case depends on how git set up `<remote>/HEAD`
 * (git 2.48+ creates it on fetch unless `followRemoteHEAD` is `never`, which
 * every fetch of a non-origin remote here pins). A value a clone lacks is
 * `pr`, which a fetch of the trunk never brings: the stamp of a branch that
 * was squash-merged, the case a human confirms away.
 *
 * FETCH_HEAD mtimes are pinned with utimes relative to the refusal's read
 * time, so no case depends on the clock or the filesystem's granularity; the
 * read time itself comes from an injected clock.
 *
 * A wiki repository also records C's identity, `code.root` (ADR-0059:27): c1,
 * the first-parent root of the trunk. The code.root describe writes from a
 * clone of an unrelated repository, whose own root is x1. The last describe
 * has a history of its own, for a repair's Location commit.
 */

import { mkdir, readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkDriftForPaths } from "@/lib/wiki/freshness/affected";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { proposeRepairsForPage } from "@/lib/drift/repair";
import { sweepDrift } from "@/lib/wiki/freshness/sweep";
import { _clearSweepCache } from "@/lib/drift/sweep-cache";
import { systemGit, TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import {
  dashboard,
  hashes,
  pageSource,
  pullReason,
  readFreshness,
  readVerdict,
  sweptLag,
} from "@/test/placement-surfaces";
import {
  bareServer,
  cloneVia,
  commit,
  hermeticScratch,
  scratchGit,
  type CloneOptions,
  type HermeticScratch,
} from "@/test/scratch-clones";
import type { CallerAuthority } from "./caller-authority";
import type { MissingEvidenceConfirmation } from "@/lib/wiki/placement/checkout-refusal";
import { _resetPlacementMemoForTests, openEvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { _resetTrunkOrderCacheForTests } from "@/lib/wiki/freshness/lag-trunk";
import { CODE_IDENTITY_BEFORE_CONFIRMING } from "./monotone-capture";
import { pageFreshness } from "@/lib/wiki/freshness/page-freshness";
import { prepare, publish, type PrepareResult, type PublicationIntent } from "./publication";
import { applyAreaRefresh } from "@/lib/wiki/consolidation/refresh-areas-apply";
import { applyRepair } from "@/lib/wiki/refresh/repair-apply";
import { savePage } from "@/lib/wiki/generation/save-page";
import type { WikiTarget } from "@/lib/wiki/store/target";

const T = 1_700_000_000;
/** The refused read's time: a whole hour, so already on the 2 s boundary. */
const READ_AT = Date.UTC(2026, 8, 25, 12, 0, 0);
/** A fetch the human ran after reading the refusal. */
const FETCHED = new Date(READ_AT + 30_000);
const ID = "01MONOTONEGITTESTPAGE00000";
const SLUG = "login-handling";

let scratch: HermeticScratch;
let seed: string;
let server: { path: string; url: string };
/** Another remote, holding the same history, for a fetch that names it instead. */
let upstream: { path: string; url: string };
let dirs = 0;
let c1: string;
let c2: string;
let c3: string;
let pr: string;

/** A stamp as Pages written since P5.2 store one: twelve characters. */
const stamp = (sha: string) => sha.slice(0, 12);

beforeAll(async () => {
  scratch = await hermeticScratch();
  seed = join(scratch.dir, "seed");
  await scratchGit(scratch.dir, "init", "--quiet", seed);
  c1 = await commit(seed, { "src/a.ts": "export const a = 1;\n" }, "c1", T + 1);
  c2 = await commit(seed, { "src/a.ts": "export const a = 2;\n" }, "c2", T + 2);
  c3 = await commit(seed, { "src/a.ts": "export const a = 3;\n" }, "c3", T + 3);
  server = await bareServer(join(scratch.dir, "server.git"));
  upstream = await bareServer(join(scratch.dir, "upstream.git"));
  await scratchGit(seed, "push", "--quiet", server.url, "main");
  await scratchGit(seed, "push", "--quiet", upstream.url, "main");

  await scratchGit(seed, "checkout", "--quiet", "-b", "feature");
  await commit(seed, { "src/feature.ts": "export const f = 1;\n" }, "f1", T + 4);
  await scratchGit(seed, "push", "--quiet", server.url, "feature");
  await scratchGit(seed, "checkout", "--quiet", "--detach", c3);
  pr = await commit(seed, { "src/pr.ts": "export const pr = 1;\n" }, "pr", T + 5);
  await scratchGit(seed, "push", "--quiet", server.url, "HEAD:refs/pull/1/head");
  await scratchGit(seed, "checkout", "--quiet", "main");
}, 120_000);

afterAll(async () => {
  await scratch?.cleanup();
});

beforeEach(() => {
  scratch.stubForCodeUnderTest();
  vi.stubEnv(TRUNK_REMOTE_ENV, undefined);
  _resetPlacementMemoForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A code clone C of `url` (the shared server by default). */
async function codeClone(opts: CloneOptions = {}, url = server.url): Promise<string> {
  dirs += 1;
  const dest = join(scratch.dir, `c${dirs}`);
  await cloneVia(url, dest, opts);
  return dest;
}

/** A server of its own, holding the seed's main, for a case that pushes. */
async function ownServer(): Promise<{ path: string; url: string }> {
  dirs += 1;
  const own = await bareServer(join(scratch.dir, `server${dirs}.git`));
  await scratchGit(seed, "push", "--quiet", own.url, "main");
  return own;
}

/** The Page on disk, holding `anchor` as its Freshness anchor. */
function onDisk(anchor: string): string {
  return [
    "---",
    `id: ${ID}`,
    "title: Login handling",
    "type: module",
    `generated_at_sha: ${anchor}`,
    "references: []",
    "---",
    "",
    "# Login handling",
    "",
    "Prose that is long enough to read as a real page.",
    "",
  ].join("\n");
}

/** A Direct-authoring update's candidate: the prose again, with no stamps of its own. */
const CANDIDATE = [
  "---",
  `id: ${ID}`,
  "title: Login handling",
  "type: module",
  "references: []",
  "---",
  "",
  "# Login handling",
  "",
  "Prose that is long enough to read as a real page, rewritten.",
  "",
].join("\n");

const POLICY = JSON.stringify({ trunk: "main" });

/** A wiki dir holding the Page, `inside` C (in-repo) or beside it (a wiki repository). */
async function wikiWith(anchor: string, inside?: string): Promise<string> {
  dirs += 1;
  const wikiDir = inside ? join(inside, ".codewiki") : join(scratch.dir, `w${dirs}`);
  await mkdir(wikiDir, { recursive: true });
  await writeFile(join(wikiDir, "policy.json"), POLICY, "utf8");
  await writeFile(join(wikiDir, `${SLUG}.mdx`), onDisk(anchor), "utf8");
  return wikiDir;
}

/** One stamping write over the Page, as Publication judges it. */
async function write(
  cwd: string,
  wikiDir: string,
  opts: {
    authority?: CallerAuthority;
    confirmation?: MissingEvidenceConfirmation;
    intent?: PublicationIntent;
    at?: number;
    git?: GitPort;
  } = {},
): Promise<PrepareResult> {
  _resetPlacementMemoForTests();
  const prior = await readFile(join(wikiDir, `${SLUG}.mdx`), "utf8");
  return prepare({
    intent: opts.intent ?? { kind: "direct-update", id: ID },
    source: CANDIDATE,
    prior,
    cwd,
    wikiDir,
    slug: SLUG,
    authority: opts.authority ?? "human",
    ...(opts.confirmation ? { confirmation: opts.confirmation } : {}),
    ...(opts.git ? { git: opts.git } : {}),
    now: () => new Date(opts.at ?? READ_AT + 500),
  });
}

/** Pin the FETCH_HEAD in `gitDir` to `at`. */
async function pin(gitDir: string, at: Date = FETCHED): Promise<void> {
  await utimes(join(gitDir, "FETCH_HEAD"), at, at);
}

/** The refusal's words, for a clone whose main checkout is `main`. */
function mainCheckoutStep(main: string): string {
  return `Run \`git fetch origin\` in the code repository's main checkout (${main})`;
}

const LINKED_EXCLUSION =
  "a fetch run from a linked worktree writes its own FETCH_HEAD, which does not count";

// Every case clones over file:// first, which a loaded Windows runner can
// take seconds over.
describe("a value absent from a wiki repository's code clone", { timeout: 60_000 }, () => {
  it("is refused without a confirmation, then replaced once a human confirms after a fetch in the main checkout", async () => {
    const cwd = await codeClone();
    const wikiDir = await wikiWith(stamp(pr));

    const refused = await write(cwd, wikiDir);
    expect(refused).toMatchObject({
      ok: false,
      code: "evidence-missing",
      refusal: {
        code: "evidence-missing",
        remedy: "fetch-then-confirm",
        values: [stamp(pr)],
        readAt: READ_AT,
      },
    });
    if (refused.ok || !refused.refusal) return;
    expect(refused.refusal.message).toContain(mainCheckoutStep(cwd));
    expect(refused.refusal.message).toContain(LINKED_EXCLUSION);
    // The wiki records no code.root yet, and the confirmed write will record
    // this clone's: the step a human confirms from says to check it first.
    expect(
      refused.refusal.message.endsWith(`${CODE_IDENTITY_BEFORE_CONFIRMING} Nothing was written.`),
    ).toBe(true);

    // A clone writes no FETCH_HEAD: nothing shows a fetch yet.
    const confirmation = { shas: refused.refusal.values, readAt: refused.refusal.readAt! };
    expect(await write(cwd, wikiDir, { confirmation })).toMatchObject({
      ok: false,
      code: "evidence-missing",
    });

    await scratchGit(cwd, "fetch", "--quiet", "origin");
    await pin(join(cwd, ".git"));
    const accepted = await write(cwd, wikiDir, { confirmation });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.page.evidenceReplaced).toEqual([stamp(pr)]);

    const written = await publish(accepted.page, { wikiDir, context: "test" });
    const page = splitPage(await readFile(written.path, "utf8"));
    expect(page?.frontmatter.generated_at_sha).toBe(stamp(c3));
    // The confirmation is never persisted: the Page holds no trace of it,
    // and the policy gains only C's identity, which the first accepted human
    // stamp in a wiki repository records (ADR-0059:27).
    expect(await readFile(written.path, "utf8")).not.toContain(stamp(pr));
    const policy = await readFile(join(wikiDir, "policy.json"), "utf8");
    expect(JSON.parse(policy)).toEqual({ trunk: "main", code: { root: c1 } });
    expect(policy).not.toContain(stamp(pr));
  });

  it("asks for no identity check once the wiki records its code repository", async () => {
    const cwd = await codeClone();
    const wikiDir = await wikiWith(stamp(pr));
    await writeFile(join(wikiDir, "policy.json"), JSON.stringify({ trunk: "main", code: { root: c1 } }));

    const refused = await write(cwd, wikiDir);
    expect(refused).toMatchObject({ ok: false, code: "evidence-missing" });
    if (refused.ok || !refused.refusal) return;
    expect(refused.refusal.message).not.toContain("code identity not recorded");
    expect(refused.refusal.message).toMatch(/Nothing was written\.$/);
  });

  it("does not count a fetch run only in a linked worktree, naming the main checkout, and counts the same fetch run there", async () => {
    const main = await codeClone();
    dirs += 1;
    const linked = join(scratch.dir, `linked${dirs}`);
    await scratchGit(main, "worktree", "add", "--quiet", "--detach", linked);
    const wikiDir = await wikiWith(stamp(pr));
    const confirmation = { shas: [stamp(pr)], readAt: READ_AT };

    // The write runs in the linked worktree (ADR-0059: W is bound to C's
    // clone, not one checkout), and so does the fetch.
    await scratchGit(linked, "fetch", "--quiet", "origin");
    await pin((await scratchGit(linked, "rev-parse", "--absolute-git-dir")).trim());
    const refused = await write(linked, wikiDir, { confirmation, at: READ_AT + 90_500 });
    expect(refused).toMatchObject({
      ok: false,
      code: "evidence-missing",
      refusal: { values: [stamp(pr)], readAt: READ_AT + 90_000 },
    });
    if (refused.ok || !refused.refusal) return;
    const { message } = refused.refusal;
    expect(message).toContain(
      `No fetch of origin/main at ${stamp(c3)}, the tip this write judged its evidence ` +
        `against, is recorded in ${join(main, ".git", "FETCH_HEAD")}`,
    );
    expect(message).toContain(mainCheckoutStep(main));
    expect(message).not.toContain(mainCheckoutStep(linked));
    expect(message).toContain(LINKED_EXCLUSION);

    await scratchGit(main, "fetch", "--quiet", "origin");
    await pin(join(main, ".git"));
    const accepted = await write(linked, wikiDir, { confirmation });
    expect(accepted.ok && accepted.page.evidenceReplaced).toEqual([stamp(pr)]);
  });

  /**
   * The refusal names the fetch as `git --git-dir=<common dir> fetch origin`
   * where the clone has no main checkout (the user's decision of 2026-09-25),
   * with forward slashes, which every shell a human pastes it into keeps, and
   * quoted where the path holds whitespace. Running exactly that command,
   * as a shell hands it to git, is what makes the confirmation count.
   */
  async function refusedThenConfirmedThrough(cwd: string, commonDir: string): Promise<void> {
    const wikiDir = await wikiWith(stamp(pr));
    const refused = await write(cwd, wikiDir);
    expect(refused).toMatchObject({ ok: false, code: "evidence-missing" });
    if (refused.ok || !refused.refusal) return;
    const printed = /\s/.test(commonDir)
      ? `"${commonDir.replace(/\\/g, "/")}"`
      : commonDir.replace(/\\/g, "/");
    const { message } = refused.refusal;
    expect(message).toContain(`Run \`git --git-dir=${printed} fetch origin\``);
    expect(message).not.toContain("main checkout (");
    expect(message).toContain(LINKED_EXCLUSION);

    const confirmation = { shas: refused.refusal.values, readAt: refused.refusal.readAt! };
    expect(await write(cwd, wikiDir, { confirmation })).toMatchObject({
      ok: false,
      code: "evidence-missing",
    });
    // What the shell passes git once it has unquoted the printed argument.
    await scratchGit(scratch.dir, `--git-dir=${printed.replace(/^"|"$/g, "")}`, "fetch", "--quiet", "origin");
    await pin(commonDir);
    const accepted = await write(cwd, wikiDir, { confirmation });
    expect(accepted.ok && accepted.page.evidenceReplaced).toEqual([stamp(pr)]);
  }

  it("names the common dir of a clone with a separate git dir, whose fetch through it counts", async () => {
    dirs += 1;
    // Whitespace in the path, so the printed argument must be quoted.
    const commonDir = join(scratch.dir, `sep ${dirs}`, "code.git");
    const cwd = join(scratch.dir, `c${dirs}`);
    await mkdir(join(scratch.dir, `sep ${dirs}`), { recursive: true });
    await scratchGit(scratch.dir, "clone", "--quiet", `--separate-git-dir=${commonDir}`, "--", server.url, cwd);
    expect((await scratchGit(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim().replace(/\\/g, "/"))
      .toBe(commonDir.replace(/\\/g, "/"));

    await refusedThenConfirmedThrough(cwd, commonDir);
  });

  it("names the common dir of a bare repository written from a linked worktree", async () => {
    dirs += 1;
    const commonDir = join(scratch.dir, `bare${dirs}.git`);
    const cwd = join(scratch.dir, `bare-worktree${dirs}`);
    await scratchGit(scratch.dir, "clone", "--quiet", "--bare", "--", server.url, commonDir);
    // A bare clone maps no Tracking refs until it is told to. This setup
    // fetch records nothing, so only the one the refusal asks for can count.
    await scratchGit(commonDir, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    await scratchGit(commonDir, "fetch", "--quiet", "--no-write-fetch-head", "origin");
    await scratchGit(commonDir, "worktree", "add", "--quiet", "--detach", cwd, "origin/main");

    await refusedThenConfirmedThrough(cwd, commonDir);
  });

  it("does not count a FETCH_HEAD naming another remote, another branch, or a sha the Tracking ref no longer holds", async () => {
    const wikiDir = await wikiWith(stamp(pr));
    const confirmation = { shas: [stamp(pr)], readAt: READ_AT };

    // Another remote's fetch rewrote the file after origin's.
    const aside = await codeClone();
    await scratchGit(aside, "fetch", "--quiet", "origin");
    await scratchGit(aside, "remote", "add", "upstream", upstream.url);
    await scratchGit(aside, "-c", "remote.upstream.followRemoteHEAD=never", "fetch", "--quiet", "upstream");
    await pin(join(aside, ".git"));

    // A narrow fetch of another branch of the right remote.
    const narrow = await codeClone();
    await scratchGit(narrow, "fetch", "--quiet", "origin", "feature");
    await pin(join(narrow, ".git"));

    // A fetch, then a push that moved origin/main on without fetching.
    const pushed = await codeClone({}, (await ownServer()).url);
    await scratchGit(pushed, "fetch", "--quiet", "origin");
    await commit(pushed, { "src/b.ts": "export const b = 1;\n" }, "pushed", T + 10);
    await scratchGit(pushed, "push", "--quiet", "origin", "main");
    await pin(join(pushed, ".git"));
    expect(await readFile(join(pushed, ".git", "FETCH_HEAD"), "utf8")).toContain(c3);

    for (const cwd of [aside, narrow, pushed]) {
      expect(await write(cwd, wikiDir, { confirmation }), cwd).toMatchObject({
        ok: false,
        code: "evidence-missing",
        refusal: { values: [stamp(pr)] },
      });
    }
  });

  it("refuses a confirmation when a fetch lands between placement and the check, then refuses the value that fetch put on the trunk", async () => {
    // C clones at c3; a teammate then pushes V to the trunk and stamps the
    // Page with it, so C lacks V until it fetches.
    const own = await ownServer();
    const cwd = await codeClone({}, own.url);
    const teammate = await codeClone({}, own.url);
    const v = await commit(teammate, { "src/v.ts": "export const v = 1;\n" }, "V", T + 40);
    await scratchGit(teammate, "push", "--quiet", "origin", "main");
    const wikiDir = await wikiWith(stamp(v));
    const confirmation = { shas: [stamp(v)], readAt: READ_AT };

    // The git a write uses, except that a fetch in C's main checkout (an IDE
    // autofetch, or the human's own fetch racing the confirmation) lands
    // after placement found V absent and before FETCH_HEAD is read.
    const racing: GitPort = Object.create(systemGit);
    racing.fetchedSince = async (at, ref, since, opts) => {
      await scratchGit(cwd, "fetch", "--quiet", "origin");
      await pin(join(cwd, ".git"));
      return systemGit.fetchedSince(at, ref, since, opts);
    };
    const raced = await write(cwd, wikiDir, { confirmation, git: racing });
    expect(raced).toMatchObject({
      ok: false,
      code: "evidence-missing",
      refusal: { remedy: "fetch-then-confirm", values: [stamp(v)] },
    });
    if (!raced.ok && raced.refusal) {
      expect(raced.refusal.message).toContain(`No fetch of origin/main at ${stamp(c3)}`);
    }
    // The fetch did land: the ref and FETCH_HEAD both name V now.
    expect((await scratchGit(cwd, "rev-parse", "refs/remotes/origin/main")).trim()).toBe(v);

    // The same confirmation again: placement now finds V on origin/main,
    // newer than the c3 this write would stamp, and never lets it go.
    expect(await write(cwd, wikiDir, { confirmation })).toMatchObject({
      ok: false,
      code: "checkout-behind",
      refusal: { remedy: "pull", values: [stamp(v)] },
    });
  });

  it("refuses a confirmation read after the last fetch, re-issuing the read time", async () => {
    const cwd = await codeClone();
    const wikiDir = await wikiWith(stamp(pr));
    await scratchGit(cwd, "fetch", "--quiet", "origin");
    await pin(join(cwd, ".git"));

    const stale = await write(cwd, wikiDir, {
      confirmation: { shas: [stamp(pr)], readAt: READ_AT + 60_000 },
      at: READ_AT + 123_456,
    });
    expect(stale).toMatchObject({
      ok: false,
      code: "evidence-missing",
      refusal: { remedy: "fetch-then-confirm", values: [stamp(pr)], readAt: READ_AT + 122_000 },
    });
    // The fetch itself counts for a confirmation that answers an earlier read.
    const answered = await write(cwd, wikiDir, { confirmation: { shas: [stamp(pr)], readAt: READ_AT } });
    expect(answered.ok).toBe(true);
  });

  it("takes a confirmation from a human only; an Unattended write is refused with or without one", async () => {
    const cwd = await codeClone();
    const wikiDir = await wikiWith(stamp(pr));
    await scratchGit(cwd, "fetch", "--quiet", "origin");
    await pin(join(cwd, ".git"));
    const confirmation = { shas: [stamp(pr)], readAt: READ_AT };
    const refresh: PublicationIntent = {
      kind: "refresh",
      generatedBy: { agent_id: "fake", version: "1.0" },
    };

    expect(await write(cwd, wikiDir, { authority: "unattended", intent: refresh })).toMatchObject({
      ok: false,
      code: "evidence-missing",
    });
    for (const [authority, intent] of [
      ["unattended", refresh],
      ["direct", undefined],
    ] as const) {
      const result = await write(cwd, wikiDir, { authority, intent, confirmation });
      expect(result, authority).toMatchObject({ ok: false, code: "forbidden" });
      if (!result.ok) expect(result.errors[0]).toContain("Only a human can confirm missing evidence");
    }
    expect((await write(cwd, wikiDir, { confirmation })).ok).toBe(true);
  });

  it("replaces a reflog orphan with no confirmation: it is in the clone, off the trunk", async () => {
    const cwd = await codeClone();
    await scratchGit(cwd, "checkout", "--quiet", "-b", "topic");
    const orphan = await commit(cwd, { "src/topic.ts": "export const t = 1;\n" }, "topic", T + 20);
    await scratchGit(cwd, "checkout", "--quiet", "main");
    await scratchGit(cwd, "branch", "--quiet", "-D", "topic");
    const wikiDir = await wikiWith(stamp(orphan));

    const result = await write(cwd, wikiDir);
    expect(result.ok && result.page.evidenceReplaced).toEqual([]);
  });

});

describe("the in-repo shape never needs a confirmation", { timeout: 60_000 }, () => {
  it("replaces a squashed-away anchor, which an in-repo clone proves off-trunk, and refuses a confirmation as invalid", async () => {
    const cwd = await codeClone({}, (await ownServer()).url);
    await scratchGit(cwd, "checkout", "--quiet", "-b", "topic");
    const topic = await commit(cwd, { "src/topic.ts": "export const t = 1;\n" }, "topic", T + 30);
    await scratchGit(cwd, "checkout", "--quiet", "main");
    await scratchGit(cwd, "merge", "--quiet", "--squash", "topic");
    await commit(cwd, {}, "squash topic", T + 31);
    await scratchGit(cwd, "push", "--quiet", "origin", "main");
    await scratchGit(cwd, "fetch", "--quiet", "origin");
    await scratchGit(cwd, "branch", "--quiet", "-D", "topic");
    // Reached by nothing, not even a reflog: absent, as a squash leaves it.
    await scratchGit(cwd, "reflog", "expire", "--expire=now", "--all");
    const wikiDir = await wikiWith(stamp(topic), cwd);

    const replaced = await write(cwd, wikiDir);
    expect(replaced.ok && replaced.page.evidenceReplaced).toEqual([]);

    const confirmed = await write(cwd, wikiDir, {
      confirmation: { shas: [stamp(topic)], readAt: READ_AT },
    });
    expect(confirmed).toMatchObject({ ok: false, code: "invalid" });
    if (!confirmed.ok) expect(confirmed.errors[0]).toContain("proven off-trunk and replaced without one");
  });

  it("refuses a value past a depth-1 clone's boundary as shallow history", async () => {
    // In-repo, so no code identity is checked first: I6 judges the value.
    const cwd = await codeClone({ depth: 1 });
    const wikiDir = await wikiWith(stamp(c2), cwd);

    expect(await write(cwd, wikiDir)).toMatchObject({
      ok: false,
      code: "shallow-history",
      refusal: { remedy: "fetch-full-history", values: [stamp(c2)] },
    });
  });

  it("stamps from a depth-2 clone whose every value it holds", async () => {
    const cwd = await codeClone({ depth: 2 });
    const wikiDir = await wikiWith(stamp(c2), cwd);

    const result = await write(cwd, wikiDir);
    expect(result.ok && result.page.evidenceReplaced).toEqual([]);
  });
});

/**
 * A wiki repository records C's identity, `code.root`, on its first accepted
 * interactive stamp, and checks it on every read and write after the shallow
 * test (ADR-0059:27), so a mis-pointed CODEWIKI_TARGET is one configuration
 * error. An in-repo wiki never reads or gains the key.
 */
describe("code.root", { timeout: 60_000 }, () => {
  const policyOf = async (wikiDir: string) => readFile(join(wikiDir, "policy.json"), "utf8");

  it("is recorded by the first accepted human stamp in a sibling wiki repository, then verified", async () => {
    const cwd = await codeClone();
    const wikiDir = await wikiWith(stamp(c2));
    _resetPlacementMemoForTests();
    const before = await openEvidencePlacement({ cwd, wikiDir }, { mode: "write" });
    expect(before.facts.codeRoot).toEqual({ state: "not-recorded", candidate: c1 });

    const accepted = await write(cwd, wikiDir);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    // Prepared, not yet written: nothing is recorded before the Page lands.
    expect(await policyOf(wikiDir)).toBe(POLICY);
    await publish(accepted.page, { wikiDir, context: "test" });
    expect(JSON.parse(await policyOf(wikiDir))).toEqual({ trunk: "main", code: { root: c1 } });

    _resetPlacementMemoForTests();
    const after = await openEvidencePlacement({ cwd, wikiDir }, { mode: "write" });
    expect(after.facts.codeRoot).toEqual({ state: "verified", value: c1 });
    expect(after.facts.identityError).toBeNull();
    expect((await write(cwd, wikiDir)).ok).toBe(true);
  });

  it("is never recorded by a refused write", async () => {
    const cwd = await codeClone();
    // pr is absent from C: Monotone capture refuses the stamp as missing evidence.
    const wikiDir = await wikiWith(stamp(pr));

    expect(await write(cwd, wikiDir)).toMatchObject({ ok: false, code: "evidence-missing" });
    expect(await policyOf(wikiDir)).toBe(POLICY);
  });

  it("refuses an update from a clone of another repository as configuration, recording neither code nor trunk", async () => {
    // An unrelated repository, whose trunk begins at its own x1.
    const otherSeed = join(scratch.dir, "other-seed");
    await scratchGit(scratch.dir, "init", "--quiet", otherSeed);
    await commit(otherSeed, { "lib/x.ts": "export const x = 1;\n" }, "x1", T + 50);
    const other = await bareServer(join(scratch.dir, "other.git"));
    await scratchGit(otherSeed, "push", "--quiet", other.url, "main");
    const cwd = await codeClone({}, other.url);

    // The wiki records C's root and declares no trunk, so an accepted write
    // would persist a detected one: this proves the refusal persists neither.
    dirs += 1;
    const wikiDir = join(scratch.dir, `w${dirs}`);
    await mkdir(wikiDir, { recursive: true });
    const recorded = JSON.stringify({ code: { root: c1 } });
    await writeFile(join(wikiDir, "policy.json"), recorded, "utf8");
    await writeFile(join(wikiDir, `${SLUG}.mdx`), onDisk(stamp(c2)), "utf8");

    const refused = await write(cwd, wikiDir);
    expect(refused).toMatchObject({ ok: false, code: "configuration" });
    if (refused.ok) return;
    expect(refused.errors[0]).toContain(`code clone at ${cwd}`);
    expect(refused.errors[0]).toContain(`records code.root ${c1}`);
    expect(await policyOf(wikiDir)).toBe(recorded);

    // Every read carries the one error, and places no value of the Page.
    _resetPlacementMemoForTests();
    const placement = await openEvidencePlacement({ cwd, wikiDir });
    expect(placement.facts.codeRoot).toEqual({ state: "mismatch", value: c1, absent: true });
    expect(placement.facts.identityError).toBe(refused.errors[0].replace("Refusing to anchor this Page: ", ""));
    expect(Object.fromEntries(await placement.place([stamp(c2)]))).toEqual({
      [stamp(c2)]: { class: "unknown", cause: "wrong-repository" },
    });
  });

  it("catches a clone of another repository whose trunk has another name, with no basis to read", async () => {
    // Another repository, whose only branch is master: the wiki's declared
    // trunk main resolves nowhere in it, so there is no Trunk basis. Its
    // absence of c1 alone rules it out, so no Page reads as missing evidence
    // that a fetch and a human's confirmation would then be asked to clear.
    const otherSeed = join(scratch.dir, "master-seed");
    await scratchGit(scratch.dir, "init", "--quiet", otherSeed);
    await commit(otherSeed, { "src/a.ts": "export const a = 99;\n" }, "m1", T + 60);
    const other = await bareServer(join(scratch.dir, "master.git"));
    await scratchGit(otherSeed, "push", "--quiet", other.url, "HEAD:refs/heads/master");
    const cwd = await codeClone({ branch: "master" }, other.url);

    dirs += 1;
    const wikiDir = join(scratch.dir, `w${dirs}`);
    await mkdir(wikiDir, { recursive: true });
    const recorded = JSON.stringify({ trunk: "main", code: { root: c1 } });
    await writeFile(join(wikiDir, "policy.json"), recorded, "utf8");
    await writeFile(join(wikiDir, `${SLUG}.mdx`), onDisk(stamp(c2)), "utf8");

    _resetPlacementMemoForTests();
    const placement = await openEvidencePlacement({ cwd, wikiDir });
    expect(placement.facts.basis).toBeNull();
    expect(placement.facts.codeRoot).toEqual({ state: "mismatch", value: c1, absent: true });
    const identityError = placement.facts.identityError;
    expect(identityError).toContain(`code clone at ${cwd} is not the code repository`);
    expect(identityError).toContain(`records code.root ${c1}`);
    expect(Object.fromEntries(await placement.place([stamp(c2)]))).toEqual({
      [stamp(c2)]: { class: "unknown", cause: "wrong-repository" },
    });

    // The Agent-facing read: the one error, no remedy, nothing for anyone to stamp.
    _resetPlacementMemoForTests();
    const split = splitPage(await readFile(join(wikiDir, `${SLUG}.mdx`), "utf8"));
    if (!split) throw new Error("the fixture Page should parse");
    const freshness = await pageFreshness({ cwd, wikiDir }, { key: SLUG, frontmatter: split.frontmatter });
    expect(freshness).toMatchObject({
      identityError,
      remedy: null,
      recommended: null,
      alternates: [],
      humanOnly: [],
      missing: [],
    });
    expect(freshness.lag).toBe(`No Lag can be counted here. ${identityError}`);

    // And the write is refused on that same error, recording nothing.
    const refused = await write(cwd, wikiDir);
    expect(refused).toEqual({
      ok: false,
      code: "configuration",
      errors: [`Refusing to anchor this Page: ${identityError}`],
    });
    expect(await policyOf(wikiDir)).toBe(recorded);
  });

  it("refuses every stamp from a depth-1 wiki repository clone with shallow history", async () => {
    const cwd = await codeClone({ depth: 1 });
    // c3 is the one commit a depth-1 clone holds: I6 alone would accept it.
    const wikiDir = await wikiWith(stamp(c3));

    const refused = await write(cwd, wikiDir);
    expect(refused).toMatchObject({
      ok: false,
      code: "shallow-history",
      refusal: { code: "shallow-history", remedy: "fetch-full-history", values: [], readAt: null },
    });
    if (!refused.ok) expect(refused.refusal?.message).toContain("code.root");
    expect(await policyOf(wikiDir)).toBe(POLICY);
  });

  it("is never written by a stamp in an in-repo scratch clone", async () => {
    const cwd = await codeClone();
    const wikiDir = await wikiWith(stamp(c2), cwd);

    const accepted = await write(cwd, wikiDir);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    await publish(accepted.page, { wikiDir, context: "test" });
    expect(await policyOf(wikiDir)).toBe(POLICY);
  });
});

/**
 * A repair's Location commit (ADR-0059:94), stamped by CodeWiki itself and
 * then judged by every later reader and writer, on a history of its own:
 *
 *   server main:  e1 ─ m ─ r      e1: src/auth.ts (login), src/session.ts (refresh)
 *                                 m:  src/audit.ts
 *                                 r:  src/session.ts renamed to src/tokens.ts
 *
 * A Page is written at E1 = e1 against src/session.ts and repaired at R = r
 * from a clone at r. A reader or writer whose clone sits between the two, at
 * m, lacks src/tokens.ts: were the repaired Reference compared there it would
 * read Broken, and were the Page stamped there its evidence would move behind
 * the Location commit.
 */
describe("a Location commit a repair stamped", { timeout: 60_000 }, () => {
  const AUTH = "export function login(user: string): boolean {\n  return user.length > 0;\n}\n";
  const SESSION = "export function refresh(token: string): string {\n  return token.trim();\n}\n";
  const AUDIT = "export function audit(event: string): void {\n  console.log(event);\n}\n";

  let e1: string;
  let m: string;
  let r: string;
  /** A clone at R: HEAD, main and origin/main all at r. */
  let atR: string;
  /** A clone between E1 and R: HEAD and main at m, origin/main at r. */
  let between: string;
  let sessionHashes: { body_hash: string; signature_hash: string };

  beforeAll(async () => {
    const seed = join(scratch.dir, "location-seed");
    await scratchGit(scratch.dir, "init", "--quiet", seed);
    e1 = await commit(seed, { "src/auth.ts": AUTH, "src/session.ts": SESSION }, "e1", T + 101);
    m = await commit(seed, { "src/audit.ts": AUDIT }, "m", T + 102);
    r = await commit(seed, { "src/session.ts": null, "src/tokens.ts": SESSION }, "r: rename", T + 103);
    const locationServer = await bareServer(join(scratch.dir, "location.git"));
    await scratchGit(seed, "push", "--quiet", locationServer.url, "main");
    atR = await codeClone({}, locationServer.url);
    between = await codeClone({}, locationServer.url);
    await scratchGit(between, "reset", "--quiet", "--hard", m);
    sessionHashes = await hashes(SESSION, "refresh");
  }, 120_000);

  beforeEach(() => {
    _resetTrunkOrderCacheForTests();
    _clearSweepCache();
  });

  afterEach(() => {
    _clearSweepCache();
  });

  /** A wiki repository beside the clones: policy declaring trunk main, and the given Pages. */
  async function wikiRepository(pages: Record<string, string>): Promise<string> {
    dirs += 1;
    const wikiDir = join(scratch.dir, `w${dirs}`);
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(wikiDir, "policy.json"), POLICY, "utf8");
    for (const [slug, source] of Object.entries(pages)) {
      await writeFile(join(wikiDir, `${slug}.mdx`), source, "utf8");
    }
    return wikiDir;
  }

  /** Every file in the wiki dir, name to bytes: what a refused write must leave alone. */
  async function snapshot(wikiDir: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const name of (await readdir(wikiDir)).filter((file) => /\.(mdx|json)$/.test(file)).sort()) {
      out[name] = await readFile(join(wikiDir, name), "utf8");
    }
    return out;
  }

  /** The Page written at E1: the Reference to repair first, one that never moved second. */
  const movedPage = () =>
    pageSource("moved", stamp(e1), [
      { kind: "symbol", path: "src/session.ts", symbol: "refresh", hashed: SESSION },
      { kind: "symbol", path: "src/auth.ts", symbol: "login", hashed: AUTH },
    ]);

  /** Repair the moved Page's first Reference at R, as the repair dialog does. */
  async function repairAtR(wikiDir: string): Promise<string> {
    const result = await applyRepair(
      "moved",
      0,
      { kind: "symbol", path: "src/session.ts", symbol: "refresh", ...sessionHashes },
      { kind: "symbol", path: "src/tokens.ts", symbol: "refresh" },
      { cwd: atR, wikiDir },
      { authority: "human" },
    );
    expect(result).toEqual({ kind: "ok", locatedAt: stamp(r) });
    return readFile(join(wikiDir, "moved.mdx"), "utf8");
  }

  it("repair: stamps located_at = R, and a clone between E1 and R reads it Checkout behind on every surface", async () => {
    const wikiDir = await wikiRepository({ moved: await movedPage() });

    const source = await repairAtR(wikiDir);
    const repaired = splitPage(source)!.frontmatter;
    expect(repaired.references[0]).toEqual({
      kind: "symbol",
      path: "src/tokens.ts",
      symbol: "refresh",
      ...sessionHashes,
      located_at: stamp(r),
    });
    expect(repaired.generated_at_sha).toBe(stamp(e1));

    // At R itself the repaired Reference is compared, and holds.
    const home = await sweepDrift({ target: { cwd: atR, wikiDir }, selection: { kind: "all" } });
    if (!home.ok) throw new Error(home.message);
    expect(home.pages[0].refs.map((ref) => ref.status)).toEqual(["fresh", "fresh"]);

    // Between E1 and R: the Location commit is newer than HEAD, so that
    // Reference goes uncompared instead of reading Broken, alike on every
    // surface, the same as a hand-written stamp (placement-acceptance.test.ts).
    _clearSweepCache();
    const target: WikiTarget = { cwd: between, wikiDir };
    const located = { cause: "checkout-behind", value: "location", commit: stamp(r) };
    const swept = await sweepDrift({ target, selection: { kind: "all" } });
    if (!swept.ok) throw new Error(swept.message);
    const [row] = swept.pages;
    expect(row.refs.map((ref) => [ref.status, ref.notCompared])).toEqual([
      ["unknown", located],
      ["fresh", undefined],
    ]);
    expect(row.placement).toMatchObject({ newer: [stamp(r)], missing: [], shallow: [] });
    const cached = await sweepDrift({ target, selection: { kind: "all" }, cached: true });
    if (!cached.ok) throw new Error(cached.message);
    expect(cached.pages.map((page) => [page.state, page.placement])).toEqual([["unknown", row.placement]]);

    expect(await checkDriftForPaths(target, ["src/tokens.ts"])).toMatchObject({
      ok: true,
      pages: [],
      checkoutBehind: 1,
    });
    expect(await proposeRepairsForPage("moved", target)).toEqual({ slug: "moved", repairs: [] });

    const read = await readVerdict(target, "moved", source);
    expect(read.verdict).toMatchObject({
      remedy: "pull",
      reason: pullReason(1, 2),
      recommended: null,
      alternates: [],
    });
    expect(await readFreshness(target, "moved", source)).toMatchObject({
      changed: [],
      unchecked: [],
      checkoutBehind: [expect.objectContaining({ path: "src/tokens.ts", symbol: "refresh" })],
    });
    const { rows, summary } = await dashboard(target, swept, await sweptLag(swept));
    expect(rows.map((page) => page.verdict)).toEqual([read.verdict]);
    expect(summary).toMatchObject({ byRemedy: { pull: 1 }, byDrift: { broken: 0 } });
  });

  it("save_page after Location stamp: a direct update from a clone between E1 and R is refused, though its candidate holds no located_at", async () => {
    const wikiDir = await wikiRepository({ moved: await movedPage() });
    await repairAtR(wikiDir);
    const before = await snapshot(wikiDir);
    // A rewrite that cites nothing: the candidate save_page builds carries
    // no Reference, so no Location commit, of its own.
    const update = {
      id: "MOVED",
      title: "moved",
      type: "module" as const,
      body: "# moved\n\nRewritten prose that cites nothing at all.\n",
    };

    const refused = await savePage(update, { cwd: between, wikiDir, authority: "direct" });

    expect(refused).toMatchObject({
      status: "needs-checkout-remedy",
      code: "checkout-behind",
      remedy: "pull",
      values: [stamp(r)],
      readAt: null,
    });
    expect(await snapshot(wikiDir)).toEqual(before);

    // After a pull, the same update lands.
    expect(await savePage(update, { cwd: atR, wikiDir, authority: "direct" })).toMatchObject({
      status: "updated",
    });
  });

  it("Refresh Areas after Location stamp: a re-cluster from a clone between E1 and R is refused whole", async () => {
    const area = (id: string, title: string, path: string) =>
      [
        "---",
        `id: ${id}`,
        `title: ${title}`,
        "type: overview",
        "role: area",
        `generated_at_sha: "${stamp(e1)}"`,
        "references:",
        "  - kind: file",
        `    path: ${path}`,
        "---",
        "",
        "Body.",
        "",
      ].join("\n");
    const wikiDir = await wikiRepository({
      keep: area("AREA_KEEP", "Keep", "src/session.ts"),
      old: area("AREA_OLD", "Old", "src/audit.ts"),
      detail: [
        "---",
        "id: DETAIL",
        "title: Detail",
        "type: module",
        "parent: AREA_OLD",
        `generated_at_sha: "${stamp(e1)}"`,
        "references: []",
        "---",
        "",
        '<CrossLink id="AREA_OLD" page="Old" />',
        "",
      ].join("\n"),
    });
    // The Area's jurisdiction followed the rename, repaired at R.
    const repaired = await applyRepair(
      "keep",
      0,
      { kind: "file", path: "src/session.ts" },
      { kind: "file", path: "src/tokens.ts" },
      { cwd: atR, wikiDir },
      { authority: "human" },
    );
    expect(repaired).toEqual({ kind: "ok", locatedAt: stamp(r) });
    const before = await snapshot(wikiDir);

    // The re-cluster rebuilds Keep's References from its file list, so only
    // the Page on disk still names the Location commit.
    await expect(
      applyAreaRefresh({
        authority: "human",
        wikiDir,
        cwd: between,
        names: [],
        plan: {
          strategy: "recluster",
          beforeUnmapped: 0,
          afterUnmapped: 0,
          assignments: [],
          newAreas: [],
          reclusteredAreas: [
            {
              areaId: "AREA_KEEP",
              title: "Keep",
              slug: "keep",
              files: ["src/audit.ts", "src/tokens.ts"],
              added: ["src/audit.ts"],
              removed: [],
              overlap: 0.5,
            },
          ],
          dissolvedAreas: [
            { areaId: "AREA_OLD", title: "Old", successor: { kind: "existing", areaId: "AREA_KEEP" } },
          ],
          possiblyMisparentedPages: [],
        },
      }),
    ).rejects.toThrow(
      `keep: This Page holds evidence newer than ${stamp(m)}, the commit this write would stamp (${stamp(r)})`,
    );
    // Nothing moved: not the Area, not the one it would absorb, not its child.
    expect(await snapshot(wikiDir)).toEqual(before);
  });
});
