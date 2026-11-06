/**
 * The stamp check against real clones (ADR-0059, I2): a stamping write accepts
 * HEAD only on the Tracking ref's first-parent line, and git, not a fake, says
 * where that line runs after a push, a fetch or a `--no-ff` merge.
 *
 *   server main:  c1 ─ c2 ─ m      (m merges side commit s1 off c1, --no-ff)
 *
 * Every wiki dir declares its trunk, so no case depends on how the clone's
 * origin/HEAD was set up, and none persists a detected one.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { TRUNK_REMOTE_ENV } from "@/lib/git";
import {
  bareServer,
  cloneVia,
  commit,
  hermeticScratch,
  scratchGit,
  scratchGitResult,
  type HermeticScratch,
} from "@/test/scratch-clones";
import { _resetPlacementMemoForTests } from "@/lib/wiki/placement/evidence-placement";
import {
  prepare,
  preparedAttestation,
  publish,
  resolveAnchor,
  type PageIdentity,
} from "./publication";

const T = 1_700_000_000;

let scratch: HermeticScratch;
let seed: string;
/** The server every read-only case clones; a case that pushes gets its own. */
let shared: { path: string; url: string };
let servers = 0;
let clones = 0;
let c1: string;
let s1: string;
let c2: string;
let m: string;

async function merge(repo: string, branch: string, message: string, at: number): Promise<string> {
  const date = `@${at} +0000`;
  const merged = await scratchGitResult(repo, ["merge", "--quiet", "--no-ff", "-m", message, branch], {
    env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
  if (merged.code !== 0) throw new Error(`merge exited ${merged.code}: ${merged.stderr}`);
  return (await scratchGit(repo, "rev-parse", "HEAD")).trim();
}

/** A server holding the seed's main, for a case that pushes to it. */
async function ownServer(): Promise<{ path: string; url: string }> {
  servers += 1;
  const server = await bareServer(join(scratch.dir, `server${servers}.git`));
  await scratchGit(seed, "push", "--quiet", server.url, "main");
  return server;
}

/** A full clone of `server` whose wiki dir declares trunk main. */
async function cloneWithWiki(server: { url: string }): Promise<{ cwd: string; wikiDir: string }> {
  clones += 1;
  const cwd = join(scratch.dir, `clone${clones}`);
  await cloneVia(server.url, cwd);
  const wikiDir = join(cwd, ".codewiki");
  await mkdir(wikiDir, { recursive: true });
  await writeFile(join(wikiDir, "policy.json"), JSON.stringify({ trunk: "main" }), "utf8");
  return { cwd, wikiDir };
}

const head = async (cwd: string) => (await scratchGit(cwd, "rev-parse", "HEAD")).trim();

beforeAll(async () => {
  scratch = await hermeticScratch();
  seed = join(scratch.dir, "seed");
  await scratchGit(scratch.dir, "init", "--quiet", seed);
  c1 = await commit(seed, { "src/a.ts": "export const a = 1;\n" }, "c1", T + 1);
  await scratchGit(seed, "checkout", "--quiet", "-b", "side");
  s1 = await commit(seed, { "src/side.ts": "export const side = 1;\n" }, "s1", T + 2);
  await scratchGit(seed, "checkout", "--quiet", "main");
  c2 = await commit(seed, { "src/a.ts": "export const a = 2;\n" }, "c2", T + 3);
  m = await merge(seed, "side", "merge side", T + 4);
  shared = await bareServer(join(scratch.dir, "shared.git"));
  await scratchGit(seed, "push", "--quiet", shared.url, "main");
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

const IDENTITY: PageIdentity = {
  id: "01TESTTESTTESTTESTTESTTEST",
  provenance: "outline",
  parent: null,
  role: null,
  generatedBy: { agent_id: "fake", version: "1.0" },
};

const DRAFT = [
  "---",
  "title: Login handling",
  "type: module",
  "references: []",
  "---",
  "",
  "# Login handling",
  "",
  "Prose that is long enough to read as a real page.",
  "",
].join("\n");

// Every case clones over file:// first, which a loaded Windows runner can
// take seconds over.
describe("the stamp check in real clones", { timeout: 60_000 }, () => {
  it("refuses a commit on local main until it is pushed and fetched, then stamps it", async () => {
    const { cwd, wikiDir } = await cloneWithWiki(await ownServer());
    const local = await commit(cwd, { "src/new.ts": "export const n = 1;\n" }, "unpushed", T + 10);

    const before = await resolveAnchor({ cwd, wikiDir, authority: "human" });
    expect(before).toMatchObject({ ok: false, code: "off-trunk" });
    if (before.ok) return;
    expect(before.errors[0]).toContain(`HEAD (${local.slice(0, 12)}) is on local main but not on origin/main`);
    expect(before.errors[0]).toContain("push it, fetch, and retry");
    // A refusal writes nothing: no Page, and the declared policy as it was.
    expect(await readFile(join(wikiDir, "policy.json"), "utf8")).toBe('{"trunk":"main"}');

    await scratchGit(cwd, "push", "--quiet", "origin", "main");
    await scratchGit(cwd, "fetch", "--quiet", "origin");

    const after = await resolveAnchor({ cwd, wikiDir, authority: "human" });
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.anchor).toMatchObject({
      sha: local.slice(0, 12),
      full: local,
      trunk: "main",
      ref: "origin/main",
      // Declared, so nothing is detected to persist.
      policyWrites: {},
    });

    // The Page that lands carries the same twelve characters.
    const prepared = await prepare({
      intent: { kind: "generate", identity: IDENTITY },
      source: DRAFT,
      prior: null,
      cwd,
      wikiDir,
      authority: "human",
      anchor: after.anchor,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    const written = await publish(prepared.page, { wikiDir, context: "test" });
    const page = splitPage(await readFile(written.path, "utf8"));
    expect(page?.frontmatter.generated_at_sha).toBe(local.slice(0, 12));
  });

  it("stamps a --no-ff merge and the first-parent line under it, and refuses the merged side commit", async () => {
    const { cwd, wikiDir } = await cloneWithWiki(shared);
    expect(await head(cwd)).toBe(m);

    const merged = await resolveAnchor({ cwd, wikiDir, authority: "human" });
    expect(merged.ok && merged.anchor.full).toBe(m);

    // c1 is s1's parent as well, but it is on the first-parent line.
    for (const older of [c2, c1]) {
      await scratchGit(cwd, "checkout", "--quiet", "--detach", older);
      const stamped = await resolveAnchor({ cwd, wikiDir, authority: "human" });
      expect(stamped.ok && stamped.anchor, older).toMatchObject({ full: older, ref: "origin/main" });
    }

    // s1 is in origin/main's history, but only through m's second parent.
    await scratchGit(cwd, "checkout", "--quiet", "--detach", s1);
    const side = await resolveAnchor({ cwd, wikiDir, authority: "human" });
    expect(side).toMatchObject({ ok: false, code: "off-trunk" });
    if (side.ok) return;
    expect(side.errors[0]).toContain(`HEAD is detached at ${s1.slice(0, 12)}`);
    expect(side.errors[0]).toContain("git switch --detach origin/main");
  });

  it("stamps HEAD detached at origin/main over a local main the fetch left behind", async () => {
    const server = await ownServer();
    const { cwd, wikiDir } = await cloneWithWiki(server);
    // Another clone moves the trunk on; this one only fetches it.
    const other = await cloneWithWiki(server);
    const n1 = await commit(other.cwd, { "src/n.ts": "export const n = 1;\n" }, "n1", T + 20);
    await scratchGit(other.cwd, "push", "--quiet", "origin", "main");
    await scratchGit(cwd, "fetch", "--quiet", "origin");
    expect((await scratchGit(cwd, "rev-parse", "refs/heads/main")).trim()).toBe(m);

    // n1 is on no local line: only the Tracking ref's line can accept it.
    await scratchGit(cwd, "checkout", "--quiet", "--detach", "origin/main");
    const detached = await resolveAnchor({ cwd, wikiDir, authority: "human" });
    expect(detached.ok).toBe(true);
    if (!detached.ok) return;
    expect(detached.anchor).toMatchObject({ full: n1, sha: n1.slice(0, 12), ref: "origin/main" });

    // The stale local main is still on origin/main's line, so it stamps too.
    await scratchGit(cwd, "checkout", "--quiet", "main");
    const stale = await resolveAnchor({ cwd, wikiDir, authority: "human" });
    expect(stale.ok && stale.anchor.full).toBe(m);
  });
});

/**
 * `verified_source_clean` against git's own diff (ADR-0059:149): the paths
 * `git diff --name-only HEAD` prints for the wiki's files, in-repo and for a
 * Wiki repository added as a submodule, are what the shape must name.
 */
describe("a Revalidation's clean check in real clones", { timeout: 60_000 }, () => {
  /** A Page whose evidence is c1: on every clone's trunk line, older than HEAD. */
  const page = () =>
    [
      "---",
      `id: ${IDENTITY.id}`,
      "title: Login handling",
      "type: module",
      `generated_at_sha: ${c1.slice(0, 12)}`,
      "references: []",
      "---",
      "",
      "# Login handling",
      "",
      "Prose that is long enough to read as a real page.",
      "",
    ].join("\n");

  /** Revalidate the Page at `login-handling` as it stands; did the source read clean? */
  async function sourceClean(cwd: string, wikiDir: string): Promise<boolean> {
    const prior = await readFile(join(wikiDir, "login-handling.mdx"), "utf8");
    const result = await prepare({
      intent: { kind: "revalidate", authority: "human" },
      source: prior,
      prior,
      slug: "login-handling",
      cwd,
      wikiDir,
      authority: "human",
    });
    if (!result.ok) throw new Error(`refused ${result.code}: ${result.errors.join(" ")}`);
    return preparedAttestation(result.page)!.sourceClean;
  }

  const edit = async (path: string) =>
    writeFile(path, `${await readFile(path, "utf8")}\nEdited.\n`, "utf8");

  const changed = async (cwd: string) =>
    (await scratchGit(cwd, "diff", "--name-only", "HEAD")).split(/\r?\n/).filter(Boolean);

  it("leaves an in-repo wiki dir's edited Page out, from the top level or a package below it", async () => {
    const server = await ownServer();
    clones += 1;
    const cwd = join(scratch.dir, `clone${clones}`);
    await cloneVia(server.url, cwd);
    const wikiDir = join(cwd, ".codewiki");
    await commit(
      cwd,
      { ".codewiki/policy.json": JSON.stringify({ trunk: "main" }), ".codewiki/login-handling.mdx": page() },
      "wiki",
      T + 30,
    );
    await scratchGit(cwd, "push", "--quiet", "origin", "main");

    await edit(join(wikiDir, "login-handling.mdx"));
    expect(await changed(cwd)).toEqual([".codewiki/login-handling.mdx"]);
    expect(await sourceClean(cwd, wikiDir)).toBe(true);
    // Git prints paths against the top level from any directory below it.
    expect(await sourceClean(join(cwd, "src"), wikiDir)).toBe(true);

    await edit(join(cwd, "src", "a.ts"));
    expect(await sourceClean(cwd, wikiDir)).toBe(false);
  });

  it("still reads a source file moved into an in-repo wiki dir as unclean source", async () => {
    // A staged rename that git pairs would print only its new path, under the
    // wiki dir, which the check leaves out: the source's deletion would then
    // vanish, and the Revalidation would record a clean tree that is not.
    const server = await ownServer();
    clones += 1;
    const cwd = join(scratch.dir, `clone${clones}`);
    await cloneVia(server.url, cwd);
    const wikiDir = join(cwd, ".codewiki");
    await commit(
      cwd,
      { ".codewiki/policy.json": JSON.stringify({ trunk: "main" }), ".codewiki/login-handling.mdx": page() },
      "wiki",
      T + 35,
    );
    await scratchGit(cwd, "push", "--quiet", "origin", "main");
    expect(await sourceClean(cwd, wikiDir)).toBe(true);

    await scratchGit(cwd, "mv", "src/a.ts", ".codewiki/a.ts");
    expect(await sourceClean(cwd, wikiDir)).toBe(false);
  });

  it("leaves a submodule Wiki repository's gitlink out once its checkout is dirty", async () => {
    const wServer = await bareServer(join(scratch.dir, "wiki-server.git"));
    const wSeed = join(scratch.dir, "wiki-seed");
    await scratchGit(scratch.dir, "init", "--quiet", wSeed);
    await commit(
      wSeed,
      { ".codewiki/policy.json": JSON.stringify({ trunk: "main" }), ".codewiki/login-handling.mdx": page() },
      "wiki",
      T + 40,
    );
    await scratchGit(wSeed, "push", "--quiet", wServer.url, "main");

    const server = await ownServer();
    clones += 1;
    const cwd = join(scratch.dir, `clone${clones}`);
    await cloneVia(server.url, cwd);
    await scratchGit(cwd, "submodule", "--quiet", "add", wServer.url, "wiki");
    await commit(cwd, {}, "add the wiki", T + 41);
    await scratchGit(cwd, "push", "--quiet", "origin", "main");
    const wikiDir = join(cwd, "wiki", ".codewiki");

    // C's diff lists the submodule once the wiki's checkout is dirty.
    await edit(join(wikiDir, "login-handling.mdx"));
    expect(await changed(cwd)).toEqual(["wiki"]);
    expect(await sourceClean(cwd, wikiDir)).toBe(true);

    await edit(join(cwd, "src", "a.ts"));
    expect(await sourceClean(cwd, wikiDir)).toBe(false);
  });
});
