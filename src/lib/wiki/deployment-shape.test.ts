import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { systemGit, type GitPort } from "@/lib/git";
import {
  bareServer,
  cloneVia,
  commit,
  hermeticScratch,
  scratchGit,
  type HermeticScratch,
} from "@/test/scratch-clones";
import { absenceProvesOffTrunk, deriveDeploymentShape } from "./deployment-shape";

/**
 * The shape is git's answer about a real directory layout, so every case here
 * is a real repository: a fake can only restate what its author believes
 * `check-ignore`, `show-toplevel` and the index say.
 */

let scratch: HermeticScratch;
let count = 0;
/**
 * One plain C shared by the cases that only read it or add an untracked
 * directory of their own, each under a path no other case touches, and one W
 * server that the nested-clone and submodule cases only read. A case that
 * commits to C (the submodule) or needs other tracked content builds its own.
 */
let plain: string;
let wServer: { path: string; url: string };

/** A fresh repository C with one commit holding `files`. */
async function repo(files: Record<string, string> = { "src/a.ts": "export const a = 1;\n" }): Promise<string> {
  count += 1;
  const dir = join(scratch.dir, `c${count}`);
  await scratchGit(scratch.dir, "init", "--quiet", dir);
  await commit(dir, files, "init", 1_700_000_000 + count);
  return dir;
}

/** Records which port methods ran. */
function recording(port: GitPort): { port: GitPort; calls: string[] } {
  const calls: string[] = [];
  const wrapped = new Proxy(port, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name);
      if (typeof member !== "function") return member;
      return (...args: unknown[]) => {
        calls.push(String(name));
        return (member as (...a: unknown[]) => unknown).apply(wrapped, args);
      };
    },
  });
  return { port: wrapped, calls };
}

beforeAll(async () => {
  scratch = await hermeticScratch();
  plain = await repo();
  wServer = await bareServer(join(scratch.dir, "w-server.git"));
  const seed = await repo({ "page.mdx": "w\n" });
  await scratchGit(seed, "push", "--quiet", wServer.url, "main");
}, 60_000);

afterAll(async () => {
  await scratch?.cleanup();
});

beforeEach(() => {
  scratch.stubForCodeUnderTest();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// Each case spawns a dozen or more git processes, which a loaded Windows
// runner can take seconds over.
const GIT_HEAVY = { timeout: 60_000 };

describe("deriveDeploymentShape", GIT_HEAVY, () => {
  it("reads a tracked <C>/.codewiki as in-repo, in git's own top-level spelling", async () => {
    const c = await repo({ ".codewiki/page.mdx": "---\ntitle: x\n---\n" });
    const shape = await deriveDeploymentShape({ cwd: c, wikiDir: join(c, ".codewiki") });

    expect(shape).toEqual({
      kind: "in-repo",
      toplevel: (await scratchGit(c, "rev-parse", "--show-toplevel")).trim(),
      wikiRel: ".codewiki",
    });
    expect(absenceProvesOffTrunk(shape)).toBe(true);
  });

  it("takes the source root's top level from a caller that already read it", async () => {
    const c = plain;
    const facts = await systemGit.repoFacts(c);
    expect(facts.ok).toBe(true);
    const spy = recording(systemGit);
    const shape = await deriveDeploymentShape(
      { cwd: c, wikiDir: join(c, ".codewiki") },
      { git: spy.port, toplevel: facts.ok ? { ok: true, value: facts.value.toplevel } : facts },
    );
    expect(shape).toEqual(await deriveDeploymentShape({ cwd: c, wikiDir: join(c, ".codewiki") }));
    // Only the wiki dir's own top level is asked, never the source root's again.
    expect(spy.calls.filter((call) => call === "showToplevel")).toHaveLength(1);

    // A caller whose read failed passes the failure, worded as the shape's own.
    const failed = await deriveDeploymentShape(
      { cwd: c, wikiDir: join(c, ".codewiki") },
      { git: spy.port, toplevel: { ok: false, cause: "git-timed-out" } },
    );
    expect(failed).toEqual({
      kind: "unknown",
      why: `${c} is not in a git work tree CodeWiki can read (git timed out).`,
      // A git failure, which a stamping write retries rather than refuses.
      cause: "git",
    });
  });

  it("reads an untracked wiki dir that nothing ignores as in-repo, created or not", async () => {
    const c = plain;
    expect(await deriveDeploymentShape({ cwd: c, wikiDir: join(c, ".codewiki") })).toMatchObject({
      kind: "in-repo",
      wikiRel: ".codewiki",
    });
    await mkdir(join(c, ".codewiki"));
    await writeFile(join(c, ".codewiki", "draft.mdx"), "draft\n");
    expect(await deriveDeploymentShape({ cwd: c, wikiDir: join(c, ".codewiki") })).toMatchObject({
      kind: "in-repo",
      wikiRel: ".codewiki",
    });
  });

  it("reads an outputPath elsewhere inside C as in-repo, relative to the top level", async () => {
    const c = plain;
    const target = { cwd: join(c, "src"), wikiDir: join(c, "docs", "wiki") };
    expect(await deriveDeploymentShape(target)).toMatchObject({ kind: "in-repo", wikiRel: "docs/wiki" });
    await mkdir(join(c, "docs", "wiki"), { recursive: true });
    expect(await deriveDeploymentShape(target)).toMatchObject({ kind: "in-repo", wikiRel: "docs/wiki" });
  });

  it("reads a wiki dir C ignores as a wiki repository, even one not created yet", async () => {
    const c = await repo({ ".gitignore": ".codewiki/\ngenerated/\nwiki/\n" });
    for (const wikiDir of [
      join(c, ".codewiki"),
      // Neither exists: only the trailing slash lets a dir-only pattern match.
      join(c, "generated", "wiki"),
      join(c, "wiki"),
      join(c, "docs", "wiki"),
    ]) {
      const shape = await deriveDeploymentShape({ cwd: c, wikiDir });
      expect(shape, wikiDir).toEqual({ kind: "wiki-repository", why: "ignored" });
      expect(absenceProvesOffTrunk(shape)).toBe(false);
    }
  });

  it("reads a sibling W as a wiki repository without asking check-ignore, which would exit 128", async () => {
    const c = plain;
    const spy = recording(systemGit);
    const shape = await deriveDeploymentShape(
      { cwd: c, wikiDir: join(scratch.dir, "sibling-w") },
      { git: spy.port },
    );

    expect(shape).toEqual({ kind: "wiki-repository", why: "outside-work-tree" });
    expect(spy.calls).not.toContain("isIgnored");
    expect(spy.calls).not.toContain("gitlinksAmong");
  });

  it("reads a W cloned inside C as its own repository", async () => {
    const c = plain;
    await cloneVia(wServer.url, join(c, "wiki"));

    for (const wikiDir of [join(c, "wiki"), join(c, "wiki", "not-yet")]) {
      // No gitlinkRel: C's index holds nothing for a plain clone.
      expect(await deriveDeploymentShape({ cwd: c, wikiDir }), wikiDir).toEqual({
        kind: "wiki-repository",
        why: "own-repository",
      });
    }
  });

  it("reads a wiki dir in a submodule as a wiki repository, initialized or not", async () => {
    const c = await repo();
    await scratchGit(c, "submodule", "--quiet", "add", wServer.url, "vendor/wiki");
    await commit(c, {}, "add submodule", 1_700_100_000);
    // Initialized: the submodule is a work tree of its own, and C's index
    // holds its top level as the gitlink C's diff lists once it moves.
    const target = { cwd: c, wikiDir: join(c, "vendor", "wiki", ".codewiki") };
    expect(await deriveDeploymentShape(target)).toEqual({
      kind: "wiki-repository",
      why: "own-repository",
      gitlinkRel: "vendor/wiki",
    });
    // That path annotates a shape already decided: a git failure asking for
    // it leaves it out, and never undecides the shape.
    const failing: GitPort = {
      ...systemGit,
      gitlinksAmong: async () => ({ ok: false, cause: "git-failed" }),
    };
    expect(await deriveDeploymentShape(target, { git: failing })).toEqual({
      kind: "wiki-repository",
      why: "own-repository",
    });

    // Uninitialized: an empty directory of C's own work tree, so only the
    // index's gitlink says it belongs to another repository.
    const clone = join(scratch.dir, "uninitialized");
    await cloneVia(pathToFileURL(c).href, clone);
    expect(existsSync(join(clone, "vendor", "wiki"))).toBe(true);
    expect(existsSync(join(clone, "vendor", "wiki", ".git"))).toBe(false);
    expect(
      await deriveDeploymentShape({ cwd: clone, wikiDir: join(clone, "vendor", "wiki", ".codewiki") }),
    ).toEqual({ kind: "wiki-repository", why: "gitlink", gitlinkRel: "vendor/wiki" });
  });

  it("reads a source root git cannot open as unknown, which proves nothing", async () => {
    const plain = join(scratch.dir, "not-a-repo");
    await mkdir(plain, { recursive: true });
    const shape = await deriveDeploymentShape({ cwd: plain, wikiDir: join(plain, ".codewiki") });

    expect(shape).toMatchObject({ kind: "unknown", cause: "git" });
    expect(absenceProvesOffTrunk(shape)).toBe(false);
  });

  it("reads a wiki dir at C's own top level as unknown for its layout, which no retry changes", async () => {
    const c = plain;
    expect(await deriveDeploymentShape({ cwd: c, wikiDir: c })).toEqual({
      kind: "unknown",
      why: "The wiki dir is the code repository's own top level.",
      cause: "layout",
    });
  });

  it.runIf(process.platform === "win32")(
    "matches a case-folded and 8.3-spelled path to git's long form on Windows",
    async () => {
      // tmpdir() is itself an 8.3 spelling on Windows runners
      // (C:\Users\RUNNER~1\...); git prints the long form with forward slashes.
      const spelled = await mkdtemp(join(tmpdir(), "codewiki-shape-"));
      try {
        await scratchGit(spelled, "init", "--quiet");
        await commit(spelled, { ".codewiki/page.mdx": "x\n" }, "init", 1_700_200_000);
        const upper = spelled.toUpperCase();

        for (const wikiDir of [join(upper, ".CODEWIKI"), join(spelled, ".codewiki")]) {
          expect(await deriveDeploymentShape({ cwd: upper, wikiDir }), wikiDir).toMatchObject({
            kind: "in-repo",
            wikiRel: ".codewiki",
          });
        }
        // A not-yet-created dir keeps the spelling it was given.
        expect(
          await deriveDeploymentShape({ cwd: spelled, wikiDir: join(upper, "Docs", "Wiki") }),
        ).toMatchObject({ kind: "in-repo", wikiRel: "Docs/Wiki" });
        expect(await realpath(spelled)).not.toContain("~");
      } finally {
        await rm(spelled, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    },
  );

  it("reads this repository's own .codewiki as in-repo", async (ctx) => {
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    if (!existsSync(join(root, ".git"))) {
      if (process.env.CI) throw new Error(`${root} has no .git; the check job must check out a repository.`);
      return ctx.skip(`${root} is not a git checkout`);
    }
    expect(await deriveDeploymentShape({ cwd: root, wikiDir: join(root, ".codewiki") })).toMatchObject({
      kind: "in-repo",
      wikiRel: ".codewiki",
    });
  });
});
