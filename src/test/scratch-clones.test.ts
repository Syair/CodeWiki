import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  bareServer,
  cloneVia,
  commit,
  hermeticScratch,
  packCount,
  scratchGit,
  type HermeticScratch,
} from "./scratch-clones";

let scratch: HermeticScratch;
let server: { path: string; url: string };
let first: string;
let second: string;

beforeAll(async () => {
  scratch = await hermeticScratch();
  const seed = join(scratch.dir, "seed");
  await scratchGit(scratch.dir, "init", "--quiet", seed);
  first = await commit(seed, { "src/a.ts": "export const a = 1;\n" }, "first", 1_700_000_000);
  second = await commit(seed, { "src/a.ts": null, "src/b.ts": "export const b = 2;\n" }, "second", 1_700_086_400);
  server = await bareServer(join(scratch.dir, "server.git"));
  await scratchGit(seed, "push", "--quiet", server.url, "main");
}, 60_000);

afterAll(async () => {
  await scratch?.cleanup();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("scratch clones", () => {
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
    const full = join(scratch.dir, "full");
    await cloneVia(server.url, full);
    expect((await scratchGit(full, "rev-parse", "HEAD")).trim()).toBe(second);
    expect((await scratchGit(full, "rev-parse", "--is-shallow-repository")).trim()).toBe("false");
    expect(await packCount(full)).toBe(1);

    const shallow = join(scratch.dir, "shallow");
    await cloneVia(server.url, shallow, { depth: 1 });
    expect((await scratchGit(shallow, "rev-parse", "--is-shallow-repository")).trim()).toBe("true");

    const blobless = join(scratch.dir, "blobless");
    await cloneVia(server.url, blobless, { filter: "blob:none", noCheckout: true });
    expect((await scratchGit(blobless, "config", "--get", "remote.origin.partialclonefilter")).trim()).toBe(
      "blob:none",
    );

    await expect(cloneVia(server.path, join(scratch.dir, "local"))).rejects.toThrow(/file:\/\//);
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
