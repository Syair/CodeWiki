import { exec as execCb } from "node:child_process";
import { mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type GitPort } from "@/lib/git";
import { createFakeGit } from "@/test/fake-git";
import { fixedPlacement } from "@/test/fixed-placement";
import {
  MAX_PARSED_FILES,
  proposeRepairsForPage,
  REPAIR_READ_CONCURRENCY,
} from "./repair";
import { joinPage } from "@/lib/wiki/page/frontmatter";
import { contentHash } from "@/lib/code/hash";
import { resolveSymbol } from "@/lib/code/symbol-index";
import type { Reference } from "@/lib/wiki/page/schema";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";

const exec = promisify(execCb);

const TS_FILE = `export function login(user: string): boolean {
  return user.length > 0;
}

export function logout(): void {}
`;

const LOGIN_DECL = `export function login(user: string): boolean {
  return user.length > 0;
}`;

const AMBIGUOUS_HANDLE = `export const api = {
  handle(req: string) { return req; },
};

export const legacy = {
  handle(req: string) { return req.trim(); },
};
`;

const GROUPED_TS = `export const first = 1, second = 2;
`;

async function git(cwd: string, args: string): Promise<string> {
  const { stdout } = await exec(
    `git -c user.email=test@codewiki -c user.name=codewiki-test -c commit.gpgsign=false ${args}`,
    { cwd },
  );
  return stdout.trim();
}

/**
 * For a case on a real fixture repository: a proposal opens an Evidence
 * placement, checks drift and reads git history for renames and
 * originals, 2-5s here under a full suite, which a loaded Windows runner can
 * stretch past vitest's default 5s; the fixture's init and commit, past the
 * default 10s hook timeout.
 */
const GIT_REPO = { timeout: 30_000 };
const GIT_REPO_HOOK_MS = 20_000;

async function makeRepo(): Promise<{ dir: string; sha: string }> {
  const dir = await scratchDir("codewiki-repair-");
  await git(dir, "init -q");
  await writeFile(join(dir, "login.ts"), TS_FILE, "utf8");
  await git(dir, "add login.ts");
  await git(dir, 'commit -q -m "init"');
  const sha = await git(dir, "rev-parse HEAD");
  return { dir, sha };
}

async function writeWikiPage(
  dir: string,
  sha: string,
  references: Reference[],
  extraFrontmatter: Record<string, unknown> = {},
): Promise<void> {
  await mkdir(join(dir, ".codewiki"), { recursive: true });
  const source = joinPage(
    {
      id: "TEST_PAGE",
      title: "Test page",
      type: "flow",
      generated_at_sha: sha,
      references,
      ...extraFrontmatter,
    },
    "Body text.\n",
  );
  await writeFile(join(dir, ".codewiki", "testpage.mdx"), source, "utf8");
}

async function capturedHashes(
  source: string,
  symbol: string,
): Promise<{ body_hash: string; signature_hash: string }> {
  const resolved = (await resolveSymbol(source, "typescript", symbol))!;
  return {
    body_hash: contentHash(resolved.text),
    signature_hash: contentHash(resolved.signature),
  };
}

/** The WikiTarget a fixture repo documents: its own in-repo `.codewiki/`. */
function target(dir: string): WikiTarget {
  return { cwd: dir, wikiDir: join(dir, WIKI_DIR) };
}

describe("proposeRepairsForPage", GIT_REPO, () => {
  let dir: string;
  let sha: string;

  beforeEach(async () => {
    ({ dir, sha } = await makeRepo());
  }, GIT_REPO_HOOK_MS);

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("proposes an exact candidate when a symbol moved to another file unchanged", async () => {
    const hashes = await capturedHashes(TS_FILE, "login");
    // Move login out of login.ts into a new file, verbatim.
    await writeFile(
      join(dir, "login.ts"),
      "export function logout(): void {}\n",
      "utf8",
    );
    await writeFile(join(dir, "auth.ts"), LOGIN_DECL + "\n", "utf8");
    await writeWikiPage(dir, sha, [
      { kind: "symbol", path: "login.ts", symbol: "login", ...hashes },
    ]);

    const result = await proposeRepairsForPage("testpage", target(dir));
    expect(result).not.toBeNull();
    expect(result!.repairs).toHaveLength(1);
    const [repair] = result!.repairs;
    expect(repair.refIndex).toBe(0);
    expect(repair.candidates.length).toBeGreaterThan(0);
    const best = repair.candidates[0];
    expect(best.confidence).toBe("exact");
    expect(best.ref).toMatchObject({
      kind: "symbol",
      path: "auth.ts",
      symbol: "login",
      body_hash: hashes.body_hash,
    });
  });

  it("uses the individual grouped declarator hash when proposing a moved symbol", async () => {
    const hashes = await capturedHashes(GROUPED_TS, "first");
    await writeFile(join(dir, "login.ts"), "export function logout(): void {}\n", "utf8");
    await writeFile(join(dir, "auth.ts"), GROUPED_TS, "utf8");
    await writeWikiPage(dir, sha, [
      { kind: "symbol", path: "login.ts", symbol: "first", ...hashes },
    ]);

    const result = await proposeRepairsForPage("testpage", target(dir));
    const best = result!.repairs[0].candidates[0];
    expect(best.confidence).toBe("exact");
    expect(best.ref).toMatchObject({ path: "auth.ts", symbol: "first" });
  });

  it("recovers original hashes from git when the broken ref was never captured", async () => {
    await writeFile(
      join(dir, "login.ts"),
      "export function logout(): void {}\n",
      "utf8",
    );
    await writeFile(join(dir, "auth.ts"), LOGIN_DECL + "\n", "utf8");
    // No body_hash on the reference — pre-capture page.
    await writeWikiPage(dir, sha, [
      { kind: "symbol", path: "login.ts", symbol: "login" },
    ]);

    const result = await proposeRepairsForPage("testpage", target(dir));
    const best = result!.repairs[0].candidates[0];
    expect(best.confidence).toBe("exact");
    expect(best.ref).toMatchObject({ kind: "symbol", path: "auth.ts" });
  });

  it("follows a git rename for a broken symbol whose file moved", async () => {
    const hashes = await capturedHashes(TS_FILE, "login");
    await git(dir, "mv login.ts session.ts");
    await git(dir, 'commit -q -m "rename"');
    await writeWikiPage(dir, sha, [
      { kind: "symbol", path: "login.ts", symbol: "login", ...hashes },
    ]);

    const result = await proposeRepairsForPage("testpage", target(dir));
    const best = result!.repairs[0].candidates[0];
    expect(best.confidence).toBe("exact");
    expect(best.ref).toMatchObject({ kind: "symbol", path: "session.ts" });
    expect(best.reason).toContain("renamed");
  });

  it("marks a moved symbol whose body changed as signature confidence", async () => {
    const hashes = await capturedHashes(TS_FILE, "login");
    await writeFile(
      join(dir, "login.ts"),
      "export function logout(): void {}\n",
      "utf8",
    );
    await writeFile(
      join(dir, "auth.ts"),
      LOGIN_DECL.replace("user.length > 0", "user.trim().length > 0") + "\n",
      "utf8",
    );
    await writeWikiPage(dir, sha, [
      { kind: "symbol", path: "login.ts", symbol: "login", ...hashes },
    ]);

    const result = await proposeRepairsForPage("testpage", target(dir));
    const best = result!.repairs[0].candidates[0];
    expect(best.confidence).toBe("signature");
    expect(best.ref).toMatchObject({ kind: "symbol", path: "auth.ts" });
  });

  it("relocates a broken lines ref by searching for the originally cited text", async () => {
    // Cite lines 5–6 (logout + trailing context), then shrink the file so the
    // range falls off the end but the cited text survives at the top.
    const cited = sliceForTest(TS_FILE, 4, 5);
    await writeWikiPage(dir, sha, [
      {
        kind: "lines",
        path: "login.ts",
        lines: [4, 5],
        body_hash: contentHash(cited),
      },
    ]);
    await writeFile(join(dir, "login.ts"), cited + "\n", "utf8");

    const result = await proposeRepairsForPage("testpage", target(dir));
    const [repair] = result!.repairs;
    expect(repair.candidates.length).toBeGreaterThan(0);
    const best = repair.candidates[0];
    expect(best.confidence).toBe("exact");
    expect(best.ref).toMatchObject({
      kind: "lines",
      path: "login.ts",
      lines: [1, 2],
    });
  });

  it("proposes the rename target for a broken file ref", async () => {
    await git(dir, "mv login.ts session.ts");
    await git(dir, 'commit -q -m "rename"');
    await writeWikiPage(dir, sha, [{ kind: "file", path: "login.ts" }]);

    const result = await proposeRepairsForPage("testpage", target(dir));
    const [repair] = result!.repairs;
    expect(repair.candidates).toHaveLength(1);
    expect(repair.candidates[0]).toMatchObject({
      confidence: "rename",
      ref: { kind: "file", path: "session.ts" },
    });
  });

  it("returns no candidates when the cited code is gone for good", async () => {
    const hashes = await capturedHashes(TS_FILE, "login");
    await unlink(join(dir, "login.ts"));
    await writeWikiPage(dir, sha, [
      { kind: "symbol", path: "login.ts", symbol: "login", ...hashes },
    ]);

    const result = await proposeRepairsForPage("testpage", target(dir));
    expect(result!.repairs).toHaveLength(1);
    expect(result!.repairs[0].candidates).toHaveLength(0);
  });

  it("does not propose an arbitrary declaration for an ambiguous symbol", async () => {
    await writeFile(join(dir, "ambiguous.ts"), AMBIGUOUS_HANDLE, "utf8");
    await writeWikiPage(dir, sha, [
      { kind: "symbol", path: "login.ts", symbol: "handle", body_hash: "captured" },
    ]);

    const result = await proposeRepairsForPage("testpage", target(dir));
    expect(result!.repairs).toHaveLength(1);
    expect(result!.repairs[0].candidates).toEqual([]);
  });

  it("proposes a qualified declaration when the container is explicit", async () => {
    await writeFile(join(dir, "ambiguous.ts"), AMBIGUOUS_HANDLE, "utf8");
    await writeWikiPage(dir, sha, [
      { kind: "symbol", path: "login.ts", symbol: "api.handle", body_hash: "captured" },
    ]);

    const result = await proposeRepairsForPage("testpage", target(dir));
    const candidates = result!.repairs[0].candidates;
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates[0].ref).toMatchObject({
      kind: "symbol",
      path: "ambiguous.ts",
      symbol: "api.handle",
    });
  });

  it("skips refs that are merely stale", async () => {
    const hashes = await capturedHashes(TS_FILE, "login");
    await writeFile(
      join(dir, "login.ts"),
      TS_FILE.replace("user.length > 0", "user.trim().length > 0"),
      "utf8",
    );
    await writeWikiPage(dir, sha, [
      { kind: "symbol", path: "login.ts", symbol: "login", ...hashes },
    ]);

    const result = await proposeRepairsForPage("testpage", target(dir));
    expect(result!.repairs).toHaveLength(0);
  });

  // Parses two bounded candidate corpora with deliberately staggered file reads.
  it("bounds one shared candidate corpus and preserves order despite delayed reads", async () => {
    const candidateFiles = Array.from(
      { length: 10_000 },
      (_, index) => `src/candidate-${String(index).padStart(5, "0")}.ts`,
    );
    const references: Reference[] = Array.from({ length: 20 }, (_, index) => ({
      kind: "symbol",
      path: `missing-${index}.ts`,
      symbol: "needle",
      body_hash: "captured",
    }));
    await writeWikiPage(dir, sha, references);
    const fake = createFakeGit({
      headSha: sha,
      changedFiles: [],
      files: candidateFiles,
    });

    const run = async (reverseDelay: boolean) => {
      const reads = new Map<string, number>();
      let active = 0;
      let maxActive = 0;
      const result = await proposeRepairsForPage(
        "testpage",
        target(dir),
        {
          git: fake,
          maxParsedFiles: MAX_PARSED_FILES,
          readConcurrency: 5,
          readFile: async (_cwd, path) => {
            reads.set(path, (reads.get(path) ?? 0) + 1);
            active += 1;
            maxActive = Math.max(maxActive, active);
            const index = Number(path.match(/(\d+)\.ts$/)?.[1] ?? 0);
            await new Promise((resolve) =>
              setTimeout(resolve, reverseDelay ? 3 + (index % 5) : index % 5),
            );
            active -= 1;
            return { kind: "ok", text: "export function needle() {}\n" };
          },
        },
      );
      return { result, reads, maxActive };
    };

    const first = await run(false);
    expect(first.reads.size).toBe(MAX_PARSED_FILES);
    expect([...first.reads.values()].every((count) => count === 1)).toBe(true);
    expect(first.maxActive).toBeLessThanOrEqual(5);
    expect(first.maxActive).toBeLessThanOrEqual(REPAIR_READ_CONCURRENCY);
    expect(first.reads.size).toBeLessThanOrEqual(MAX_PARSED_FILES);
    expect(first.result?.repairs).toHaveLength(references.length);
    expect(first.result?.repairs[0].candidates.map((candidate) => candidate.ref.path)).toEqual(
      candidateFiles.slice(0, 5),
    );

    const second = await run(true);
    expect(second.reads.size).toBe(MAX_PARSED_FILES);
    expect(second.maxActive).toBeLessThanOrEqual(5);
    expect(second.result?.repairs).toEqual(first.result?.repairs);
  }, 15_000);

  it("continues after a duplicate rank so later per-ref candidates are reserved", async () => {
    const original = "needle\nsecond\n";
    await writeFile(join(dir, "A.ts"), "changed", "utf8");
    await writeFile(join(dir, "B.ts"), "changed", "utf8");
    const references: Reference[] = [
      {
        kind: "lines",
        path: "A.ts",
        lines: [2, 2],
        body_hash: contentHash("second"),
      },
      {
        kind: "lines",
        path: "B.ts",
        lines: [2, 2],
        body_hash: contentHash("second"),
      },
    ];
    await writeWikiPage(dir, sha, references);
    const fake = createFakeGit({
      headSha: sha,
      changedFiles: [],
      renames: { "A.ts": "B.ts", "B.ts": "A.ts" },
      files: ["A.ts", "B.ts", "dir/A.ts", "dir/B.ts"],
      filesAtSha: {
        [`${sha}:A.ts`]: original,
        [`${sha}:B.ts`]: original,
      },
    });
    const reads: string[] = [];
    const result = await proposeRepairsForPage(
      "testpage",
      target(dir),
      {
        git: fake,
        // The fake has no commit graph: place the stamp as a full clone would.
        placement: fixedPlacement(),
        maxParsedFiles: 4,
        readConcurrency: 2,
        readFile: async (_cwd, path) => {
          reads.push(path);
          return { kind: "ok", text: original };
        },
      },
    );

    expect(reads).toHaveLength(4);
    expect(reads).toEqual(["A.ts", "B.ts", "dir/A.ts", "dir/B.ts"]);
    expect(result?.repairs[0].candidates.map((candidate) => candidate.ref.path)).toContain(
      "dir/A.ts",
    );
    expect(result?.repairs[1].candidates.map((candidate) => candidate.ref.path)).toContain(
      "dir/B.ts",
    );
  });

  describe("Evidence placement", () => {
    /** A fake that records every history read, with the originals it holds. */
    function historyGit(original: string, shaKey: string) {
      const asked: Array<[string, string]> = [];
      const fake = createFakeGit({
        headSha: sha,
        changedFiles: [],
        renames: { "gone.ts": "moved.ts" },
        files: ["moved.ts"],
        filesAtSha: { [`${shaKey}:gone.ts`]: original },
      });
      const git: GitPort = {
        ...fake,
        async showFileAtSha(cwd, at, path) {
          asked.push(["show", at]);
          return fake.showFileAtSha(cwd, at, path);
        },
        async renamedFilesSince(cwd, since) {
          asked.push(["renames", since]);
          return fake.renamedFilesSince(cwd, since);
        },
      };
      return { git, asked };
    }

    const brokenLines: Reference = {
      kind: "lines",
      path: "gone.ts",
      lines: [1, 1],
      body_hash: contentHash("needle"),
    };

    it("proposes nothing for a Reference the checkout is behind", async () => {
      const newer = "c0ffee1";
      await writeWikiPage(dir, newer, [brokenLines]);
      const { git, asked } = historyGit("needle\n", sha);

      const result = await proposeRepairsForPage("testpage", target(dir), {
        git,
        placement: fixedPlacement(() => ({
          class: "newer",
          full: `${newer}${"0".repeat(33)}`,
          line: "tracking",
        })),
        readFile: async () => ({ kind: "ok", text: "needle\n" }),
      });

      // Compared, the missing file would be Broken: behind, it is Unknown.
      expect(result).toEqual({ slug: "testpage", repairs: [] });
      expect(asked).toEqual([]);
    });

    it("reads history at the full sha placement found, not the stored abbreviation", async () => {
      const short = sha.slice(0, 7);
      await writeWikiPage(dir, short, [brokenLines]);
      const { git, asked } = historyGit("needle\n", sha);

      const result = await proposeRepairsForPage("testpage", target(dir), {
        git,
        placement: fixedPlacement(() => ({ class: "line", full: sha, line: "local" })),
        readFile: async () => ({ kind: "ok", text: "needle\n" }),
      });

      expect(asked).toEqual([
        ["renames", sha],
        ["show", sha],
      ]);
      expect(result?.repairs[0].candidates.map((candidate) => candidate.ref.path)).toContain(
        "moved.ts",
      );
    });

    it("never hands git a stamp placement could not find, or one it may not read", async () => {
      await writeWikiPage(dir, sha, [brokenLines]);
      const readFile = async () => ({ kind: "ok" as const, text: "needle\n" });

      const absent = historyGit("needle\n", sha);
      const unplaced = await proposeRepairsForPage("testpage", target(dir), {
        git: absent.git,
        placement: fixedPlacement(() => ({ class: "absent", proof: "wiki-repository" })),
        readFile,
      });
      expect(absent.asked).toEqual([]);
      // The existing degrade path: no rename hint, no original to search for.
      expect(unplaced?.repairs).toHaveLength(1);
      expect(unplaced?.repairs[0].candidates).toEqual([]);

      const treeless = historyGit("needle\n", sha);
      await proposeRepairsForPage("testpage", target(dir), {
        git: treeless.git,
        placement: fixedPlacement(undefined, { history: { trees: true, blobs: false } }),
        readFile,
      });
      expect(treeless.asked).toEqual([]);
    });
  });
});
/** 1-based inclusive slice, mirroring how References cite lines. */
function sliceForTest(source: string, start: number, end: number): string {
  return source.split("\n").slice(start - 1, end).join("\n");
}
