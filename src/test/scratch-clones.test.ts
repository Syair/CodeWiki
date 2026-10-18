import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  bareServer,
  cloneVia,
  commit,
  fullHistoryBlocker,
  hermeticScratch,
  packCount,
  scratchGit,
  scratchGitResult,
  type HermeticScratch,
} from "./scratch-clones";

/**
 * The objects a partial clone lacks, read without fetching them: `--missing`
 * turns lazy fetching off in rev-list, and GIT_NO_LAZY_FETCH does in whatever
 * it spawns.
 */
async function missingObjects(repo: string): Promise<string[]> {
  const result = await scratchGitResult(repo, ["rev-list", "--objects", "--missing=print", "--all"], {
    env: { GIT_NO_LAZY_FETCH: "1" },
  });
  if (result.code !== 0) throw new Error(`rev-list exited ${result.code}: ${result.stderr}`);
  return result.stdout.split(/\r?\n/).filter((line) => line.startsWith("?"));
}

let scratch: HermeticScratch;
let server: { path: string; url: string };
let first: string;
let second: string;
/**
 * A full and a depth-1 clone of the server, cloned once and only ever read.
 * The cases that need one to change (a config edit, a new remote key) clone
 * their own, so no case can see another's writes.
 */
let full: string;
let shallow: string;

beforeAll(async () => {
  scratch = await hermeticScratch();
  const seed = join(scratch.dir, "seed");
  await scratchGit(scratch.dir, "init", "--quiet", seed);
  first = await commit(seed, { "src/a.ts": "export const a = 1;\n" }, "first", 1_700_000_000);
  second = await commit(seed, { "src/a.ts": null, "src/b.ts": "export const b = 2;\n" }, "second", 1_700_086_400);
  server = await bareServer(join(scratch.dir, "server.git"));
  await scratchGit(seed, "push", "--quiet", server.url, "main");
  full = join(scratch.dir, "full");
  await cloneVia(server.url, full);
  shallow = join(scratch.dir, "shallow");
  await cloneVia(server.url, shallow, { depth: 1 });
}, 60_000);

afterAll(async () => {
  await scratch?.cleanup();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// Most cases clone or fetch over file://, some several times, which a loaded
// Windows runner can take seconds over.
describe("scratch clones", { timeout: 60_000 }, () => {
  it("commits exactly the named paths at the pinned second, for author and committer", async () => {
    const seed = join(scratch.dir, "seed");
    expect((await scratchGit(seed, "log", "-1", "--format=%at %ct", first)).trim()).toBe(
      "1700000000 1700000000",
    );
    const touched = await scratchGit(seed, "show", "--name-status", "--format=", second);
    expect(touched.split(/\r?\n/).filter(Boolean).sort()).toEqual(["A\tsrc/b.ts", "D\tsrc/a.ts"]);
    await expect(commit(seed, {}, "ms", Date.now())).rejects.toThrow(/epoch seconds/);
  });

  it("clones full, shallow and blobless through file:// only", async () => {
    expect((await scratchGit(full, "rev-parse", "HEAD")).trim()).toBe(second);
    expect((await scratchGit(full, "rev-parse", "--is-shallow-repository")).trim()).toBe("false");
    expect(await packCount(full)).toBe(1);

    expect((await scratchGit(shallow, "rev-parse", "--is-shallow-repository")).trim()).toBe("true");

    // Git records the filter even when the server ignored it, so only missing
    // objects prove the server applied it (uploadpack.allowFilter).
    const blobless = join(scratch.dir, "blobless");
    await cloneVia(server.url, blobless, { filter: "blob:none", noCheckout: true });
    expect(await missingObjects(blobless)).not.toEqual([]);
    const treeless = join(scratch.dir, "treeless");
    await cloneVia(server.url, treeless, { filter: "tree:0", noCheckout: true });
    expect(await missingObjects(treeless)).not.toEqual([]);

    await expect(cloneVia(server.path, join(scratch.dir, "local"))).rejects.toThrow(/file:\/\//);
  });

  it("serves a sha no ref advertises, over protocol v0", async () => {
    // A commit reachable only from a ref since deleted: protocol v0 hands it
    // over only under uploadpack.allowAnySHA1InWant.
    const seed = join(scratch.dir, "seed");
    const date = "@1700172800 +0000";
    const orphan = (
      await scratchGitResult(seed, ["commit-tree", `${second}^{tree}`, "-p", second, "-m", "orphan"], {
        env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      })
    ).stdout.trim();
    expect(orphan).toMatch(/^[0-9a-f]{40,64}$/);
    await scratchGit(seed, "push", "--quiet", server.url, `${orphan}:refs/heads/orphan`);
    await scratchGit(server.path, "update-ref", "-d", "refs/heads/orphan");
    expect(await scratchGit(seed, "ls-remote", server.url)).not.toContain(orphan);

    const fetcher = join(scratch.dir, "fetcher");
    await scratchGit(scratch.dir, "init", "--quiet", fetcher);
    await scratchGit(
      fetcher,
      "-c", "protocol.version=0",
      "fetch", "--quiet", "--no-tags", server.url, orphan,
    );
    expect((await scratchGit(fetcher, "cat-file", "-t", orphan)).trim()).toBe("commit");
  });

  it("says why a repository cannot supply a commit's full history, and never throws", async () => {
    expect(await fullHistoryBlocker(full, second)).toBeNull();
    expect(await fullHistoryBlocker(full, "0".repeat(40))).toMatch(/is not in the repository/);
    expect(await fullHistoryBlocker(shallow, second)).toMatch(/is shallow/);

    // A --filter clone writes the remote keys, not extensions.partialClone.
    const blobless = join(scratch.dir, "blocker-blobless");
    await cloneVia(server.url, blobless, { filter: "blob:none", noCheckout: true });
    expect(await scratchGitResult(blobless, ["config", "--get", "extensions.partialClone"])).toMatchObject({ code: 1 });
    const viaRemote = await fullHistoryBlocker(blobless, second);
    expect(viaRemote).toMatch(/is a partial clone/);
    expect(viaRemote).toContain("remote.origin.promisor is true");
    expect(viaRemote).toContain("remote.origin.partialclonefilter is blob:none");

    // With the remote keys gone, the promisor pack still marks it.
    await scratchGit(blobless, "config", "--unset", "remote.origin.promisor");
    await scratchGit(blobless, "config", "--unset", "remote.origin.partialclonefilter");
    expect(await fullHistoryBlocker(blobless, second)).toMatch(/is a partial clone \(.*\.promisor exists\)/);

    // Older git's marker.
    const legacy = join(scratch.dir, "blocker-legacy");
    await cloneVia(server.url, legacy);
    await scratchGit(legacy, "config", "extensions.partialClone", "origin");
    expect(await fullHistoryBlocker(legacy, second)).toMatch(/extensions\.partialclone is origin/);

    // A tree git cannot read is a reason, not an error: a .git file naming a
    // git dir that does not exist stops git before it walks further up.
    const broken = join(scratch.dir, "blocker-broken");
    await mkdir(broken);
    await writeFile(join(broken, ".git"), "gitdir: missing\n", "utf8");
    // Git's wording for a gitfile pointing nowhere differs by version and
    // platform — windows-latest stopped matching "not a git repository" in
    // October 2026 — so what this pins is the contract rather than the prose:
    // the unreadable tree comes back as a reason naming that tree and
    // carrying git's own refusal, instead of throwing. Reaching this branch
    // is itself the proof that git stopped at the gitfile; had it walked
    // further up, the common dir would have resolved and there would be no
    // reason to report.
    const brokenReason = await fullHistoryBlocker(broken, second);
    expect(brokenReason).toContain(`no repository could be read at ${broken}: `);
    expect(brokenReason).toMatch(/fatal:/);
  });

  it("points the code under test at the scratch config and clears inherited git variables", () => {
    vi.stubEnv("GIT_DIR", join(scratch.dir, "elsewhere.git"));
    vi.stubEnv("GIT_NO_LAZY_FETCH", "1");
    scratch.stubForCodeUnderTest();
    expect(process.env.GIT_DIR).toBeUndefined();
    expect(process.env.GIT_NO_LAZY_FETCH).toBeUndefined();
    expect(process.env.GIT_CONFIG_GLOBAL).toBe(scratch.env.GIT_CONFIG_GLOBAL);
    expect(process.env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(scratch.env.GIT_CONFIG_GLOBAL).not.toContain("\\");
  });
});
