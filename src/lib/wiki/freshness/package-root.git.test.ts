/**
 * Drift and Lag from a source root below the repository's top level (a
 * monorepo's `pkg/`), against a real clone.
 *
 * A Reference names its file relative to the source root, as `ls-files` run
 * there prints it. `git diff` and `git log --name-only` print paths against
 * the top level unless asked for `--relative`, so a GitPort answering in that
 * vocabulary names no cited path: a hashless Reference into an edited file
 * reads as Fresh, the dirty selection picks no Page, and a Page's Lag counts
 * none of the commits that touched its files.
 */

import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { systemGit, TRUNK_REMOTE_ENV } from "@/lib/git";
import {
  _resetPlacementMemoForTests,
  openEvidencePlacement,
} from "@/lib/wiki/placement/evidence-placement";
import { fixedPlacement } from "@/test/fixed-placement";
import { _resetTrunkOrderCacheForTests, measureWikiLag } from "./lag-trunk";
import { commit, hermeticScratch, scratchGit, type HermeticScratch } from "@/test/scratch-clones";
import { checkPageDrift } from "@/lib/drift/check";
import { sweepDrift } from "./sweep";

const T = 1_700_000_000;

const LOGIN = `export function login(user: string): boolean {
  return user.trim().length > 0;
}
`;

const EDITED = `export function login(user: string): boolean {
  return user.trim().length >= 3;
}
`;

let scratch: HermeticScratch;
let repos = 0;

beforeAll(async () => {
  scratch = await hermeticScratch();
}, 120_000);

afterAll(async () => {
  await scratch?.cleanup();
});

beforeEach(() => {
  scratch.stubForCodeUnderTest();
  vi.stubEnv(TRUNK_REMOTE_ENV, undefined);
  _resetPlacementMemoForTests();
  _resetTrunkOrderCacheForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A repository whose source root is `pkg/`, with `pkg/src/auth.ts` committed. */
async function packageRepo(): Promise<{ top: string; cwd: string; wikiDir: string; sha: string }> {
  repos += 1;
  const top = join(scratch.dir, `repo${repos}`);
  await scratchGit(scratch.dir, "init", "--quiet", top);
  const sha = await commit(
    top,
    { "README.md": "# monorepo\n", "pkg/src/auth.ts": LOGIN, "pkg/src/old.ts": "export const x = 1;\n" },
    "c1",
    T + 1,
  );
  const cwd = join(top, "pkg");
  const wikiDir = join(cwd, ".codewiki");
  await mkdir(wikiDir, { recursive: true });
  return { top, cwd, wikiDir, sha };
}

describe("drift from a source root below the top level", { timeout: 60_000 }, () => {
  it("reads a hashless Reference into an edited file as Stale, not Fresh", async () => {
    const { cwd, sha } = await packageRepo();
    await writeFile(join(cwd, "src", "auth.ts"), EDITED, "utf8");

    const report = await checkPageDrift(
      { generated_at_sha: sha, type: "module" as const, references: [{ kind: "file", path: "src/auth.ts" }] },
      { cwd, placement: fixedPlacement() },
      { git: systemGit },
    );

    expect(report.refs[0].status).toBe("stale");
  });

  it("selects the Page citing a dirty file", async () => {
    const { cwd, wikiDir, sha } = await packageRepo();
    await writeFile(
      join(wikiDir, "auth.mdx"),
      [
        "---",
        "id: AUTH",
        "title: Auth",
        "type: flow",
        `generated_at_sha: ${sha}`,
        "references:",
        "  - kind: file",
        "    path: src/auth.ts",
        "---",
        "",
        "# Auth",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(join(cwd, "src", "auth.ts"), EDITED, "utf8");

    const result = await sweepDrift({ target: { cwd, wikiDir }, selection: { kind: "dirty" }, git: systemGit });

    expect(result.ok && result.paths).toEqual(["src/auth.ts"]);
    expect(result.ok && result.pages.map((row) => row.slug)).toEqual(["auth"]);
  });

  it("answers every GitPort path in the source root's vocabulary", async () => {
    const { top, cwd, sha } = await packageRepo();
    await writeFile(join(cwd, "src", "auth.ts"), EDITED, "utf8");
    await rename(join(cwd, "src", "old.ts"), join(cwd, "src", "new.ts"));
    await scratchGit(cwd, "add", "--all");
    // Outside the source root: no cited path's concern.
    await writeFile(join(top, "README.md"), "# edited\n", "utf8");

    expect(await systemGit.changedFilesSince(cwd, sha)).toEqual({
      ok: true,
      value: new Set(["src/auth.ts", "src/new.ts", "src/old.ts"]),
    });
    expect(await systemGit.dirtyFiles(cwd)).toEqual({
      ok: true,
      value: ["src/auth.ts", "src/new.ts", "src/old.ts"],
    });
    expect(await systemGit.renamedFilesSince(cwd, sha)).toEqual({
      ok: true,
      value: new Map([["src/old.ts", "src/new.ts"]]),
    });
    expect(await systemGit.showFileAtSha(cwd, sha, "src/auth.ts")).toEqual({ ok: true, value: LOGIN });
    // From the top level the same port answers in the top level's vocabulary.
    expect(await systemGit.dirtyFiles(top)).toMatchObject({
      ok: true,
      value: ["README.md", "pkg/src/auth.ts", "pkg/src/new.ts", "pkg/src/old.ts"],
    });

    // The Lag walk lists every first-parent commit, its files in the same vocabulary.
    const staged = await commit(top, {}, "c2", T + 2);
    const tip = await commit(top, { "README.md": "# edited\n" }, "c3", T + 3);
    expect(await systemGit.firstParentHistory(cwd, { tip })).toMatchObject({
      ok: true,
      value: [
        { sha: tip, files: [] },
        { sha: staged, files: ["src/auth.ts", "src/new.ts", "src/old.ts"] },
        { sha, files: ["src/auth.ts", "src/old.ts"] },
      ],
    });
    expect(await systemGit.firstParentHistory(top, { tip })).toMatchObject({
      ok: true,
      value: [
        { sha: tip, files: ["README.md"] },
        { sha: staged, files: ["pkg/src/auth.ts", "pkg/src/new.ts", "pkg/src/old.ts"] },
        { sha, files: ["README.md", "pkg/src/auth.ts", "pkg/src/old.ts"] },
      ],
    });
  });
});

describe("Lag from a source root below the top level", { timeout: 60_000 }, () => {
  /** The Lag of one Page anchored at `anchor` and citing `file`, measured from `cwd`. */
  async function lagOf(cwd: string, anchor: string, file: string) {
    const placement = await openEvidencePlacement({ cwd, wikiDir: join(cwd, ".codewiki") });
    const measured = await measureWikiLag({
      placement,
      pages: [{ key: "page", anchor, files: [file] }],
    });
    return measured.lag.get("page");
  }

  it("counts the trunk commits that touched a cited file", async () => {
    const { top, cwd, sha } = await packageRepo();
    await commit(top, { "pkg/src/auth.ts": EDITED }, "edit auth", T + 2);
    await commit(top, { "README.md": "# edited\n" }, "edit readme", T + 3);

    expect(await lagOf(cwd, sha, "src/auth.ts")).toMatchObject({ kind: "known", commits: 1 });
  });

  it("walks again for another source root in the same clone", async () => {
    const { top, cwd, sha } = await packageRepo();
    await commit(top, { "pkg/src/auth.ts": EDITED }, "edit auth", T + 2);

    // One clone and one basis tip: only the working directory tells the walks apart.
    expect(await lagOf(top, sha, "pkg/src/auth.ts")).toMatchObject({ kind: "known", commits: 1 });
    expect(await lagOf(cwd, sha, "src/auth.ts")).toMatchObject({ kind: "known", commits: 1 });
  });
});
