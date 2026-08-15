import { exec as execCb } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeGit } from "@/lib/git";
import {
  applyRepair,
  MAX_PARSED_FILES,
  proposeRepairsForPage,
  REPAIR_READ_CONCURRENCY,
} from "./repair";
import { checkPageDrift } from "./check";
import { splitPage, joinPage } from "./frontmatter";
import { contentHash } from "./hash";
import { resolveSymbol } from "./treesitter";
import type { Reference } from "@/lib/wiki/schema";
import { WIKI_DIR } from "@/lib/wiki/read";
import { withExpandLock } from "@/lib/wiki/expand-lock";
import { loadRoutingMap, writeRoutingMap } from "@/lib/wiki/routing-map";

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

async function makeRepo(): Promise<{ dir: string; sha: string }> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-repair-")));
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

describe("proposeRepairsForPage", () => {
  let dir: string;
  let sha: string;

  beforeEach(async () => {
    ({ dir, sha } = await makeRepo());
  });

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

    const result = await proposeRepairsForPage("testpage", dir, join(dir, WIKI_DIR));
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

    const result = await proposeRepairsForPage("testpage", dir, join(dir, WIKI_DIR));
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

    const result = await proposeRepairsForPage("testpage", dir, join(dir, WIKI_DIR));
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

    const result = await proposeRepairsForPage("testpage", dir, join(dir, WIKI_DIR));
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

    const result = await proposeRepairsForPage("testpage", dir, join(dir, WIKI_DIR));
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

    const result = await proposeRepairsForPage("testpage", dir, join(dir, WIKI_DIR));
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

    const result = await proposeRepairsForPage("testpage", dir, join(dir, WIKI_DIR));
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

    const result = await proposeRepairsForPage("testpage", dir, join(dir, WIKI_DIR));
    expect(result!.repairs).toHaveLength(1);
    expect(result!.repairs[0].candidates).toHaveLength(0);
  });

  it("does not propose an arbitrary declaration for an ambiguous symbol", async () => {
    await writeFile(join(dir, "ambiguous.ts"), AMBIGUOUS_HANDLE, "utf8");
    await writeWikiPage(dir, sha, [
      { kind: "symbol", path: "login.ts", symbol: "handle", body_hash: "captured" },
    ]);

    const result = await proposeRepairsForPage("testpage", dir, join(dir, WIKI_DIR));
    expect(result!.repairs).toHaveLength(1);
    expect(result!.repairs[0].candidates).toEqual([]);
  });

  it("proposes a qualified declaration when the container is explicit", async () => {
    await writeFile(join(dir, "ambiguous.ts"), AMBIGUOUS_HANDLE, "utf8");
    await writeWikiPage(dir, sha, [
      { kind: "symbol", path: "login.ts", symbol: "api.handle", body_hash: "captured" },
    ]);

    const result = await proposeRepairsForPage("testpage", dir, join(dir, WIKI_DIR));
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

    const result = await proposeRepairsForPage("testpage", dir, join(dir, WIKI_DIR));
    expect(result!.repairs).toHaveLength(0);
  });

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
        dir,
        join(dir, WIKI_DIR),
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
  });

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
      dir,
      join(dir, WIKI_DIR),
      {
        git: fake,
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
});

describe("applyRepair", () => {
  let dir: string;
  let sha: string;

  beforeEach(async () => {
    ({ dir, sha } = await makeRepo());
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("re-points the anchor, preserves hashes, and the page checks out fresh", async () => {
    const hashes = await capturedHashes(TS_FILE, "login");
    await writeFile(
      join(dir, "login.ts"),
      "export function logout(): void {}\n",
      "utf8",
    );
    await writeFile(join(dir, "auth.ts"), LOGIN_DECL + "\n", "utf8");
    await git(dir, "add auth.ts login.ts");
    const original: Reference = {
      kind: "symbol",
      path: "login.ts",
      symbol: "login",
      ...hashes,
    };
    await writeWikiPage(dir, sha, [
      original,
      { kind: "file", path: "login.ts" },
    ], { custom_key: "keep-me" });

    const replacement: Reference = {
      kind: "symbol",
      path: "auth.ts",
      symbol: "login",
      body_hash: "attacker-body-hash",
      signature_hash: "attacker-signature-hash",
    };
    const result = await applyRepair(
      "testpage",
      0,
      original,
      replacement,
      join(dir, WIKI_DIR),
      { cwd: dir },
    );
    expect(result.kind).toBe("ok");

    const source = await readFile(
      join(dir, ".codewiki", "testpage.mdx"),
      "utf8",
    );
    const page = splitPage(source)!;
    expect(page.frontmatter.references[0]).toMatchObject({
      kind: "symbol",
      path: "auth.ts",
      symbol: "login",
      body_hash: hashes.body_hash,
      signature_hash: hashes.signature_hash,
    });
    expect(page.frontmatter.references[0]).not.toMatchObject({
      body_hash: "attacker-body-hash",
      signature_hash: "attacker-signature-hash",
    });
    // Untouched sibling reference and unknown frontmatter keys survive.
    expect(page.frontmatter.references[1]).toMatchObject({
      kind: "file",
      path: "login.ts",
    });
    expect(page.data.custom_key).toBe("keep-me");

    const report = await checkPageDrift(page.frontmatter, dir);
    expect(report.refs[0].status).toBe("fresh");
  });

  it("carries original evidence instead of trusting current or caller hashes", async () => {
    const originalHashes = await capturedHashes(TS_FILE, "login");
    const changedDeclaration = LOGIN_DECL.replace(
      "user.length > 0",
      "user.trim().length > 0",
    );
    await writeFile(
      join(dir, "login.ts"),
      "export function logout(): void {}\n",
      "utf8",
    );
    await writeFile(join(dir, "auth.ts"), changedDeclaration + "\n", "utf8");
    const original: Reference = {
      kind: "symbol",
      path: "login.ts",
      symbol: "login",
      ...originalHashes,
    };
    await writeWikiPage(dir, sha, [original]);
    const replacement: Reference = {
      kind: "symbol",
      path: "auth.ts",
      symbol: "login",
      body_hash: "attacker-current-body-hash",
      signature_hash: "attacker-current-signature-hash",
    };

    const result = await applyRepair(
      "testpage",
      0,
      original,
      replacement,
      join(dir, WIKI_DIR),
      { cwd: dir },
    );

    expect(result.kind).toBe("ok");
    const page = splitPage(await readFile(join(dir, ".codewiki", "testpage.mdx"), "utf8"))!;
    expect(page.frontmatter.references[0]).toMatchObject({
      kind: "symbol",
      path: "auth.ts",
      symbol: "login",
      body_hash: originalHashes.body_hash,
      signature_hash: originalHashes.signature_hash,
    });
    expect(page.frontmatter.references[0]).not.toMatchObject({
      body_hash: "attacker-current-body-hash",
      signature_hash: "attacker-current-signature-hash",
    });
    expect((await checkPageDrift(page.frontmatter, dir)).refs[0].status).toBe("stale");
  });

  it("drops caller hashes when the replacement cannot be attested", async () => {
    const original: Reference = { kind: "symbol", path: "login.ts", symbol: "login" };
    await writeWikiPage(dir, sha, [original]);
    const replacement: Reference = {
      kind: "symbol",
      path: "missing.ts",
      symbol: "login",
      body_hash: "attacker-body-hash",
      signature_hash: "attacker-signature-hash",
    };

    const result = await applyRepair(
      "testpage",
      0,
      original,
      replacement,
      join(dir, WIKI_DIR),
      { cwd: dir },
    );

    expect(result.kind).toBe("ok");
    const page = splitPage(await readFile(join(dir, ".codewiki", "testpage.mdx"), "utf8"))!;
    expect(page.frontmatter.references[0]).toEqual({
      kind: "symbol",
      path: "missing.ts",
      symbol: "login",
    });
  });

  it("publishes the repaired reference in the routing map before succeeding", async () => {
    const original: Reference = {
      kind: "symbol",
      path: "login.ts",
      symbol: "login",
    };
    await writeWikiPage(dir, sha, [original]);
    const wikiDir = join(dir, WIKI_DIR);
    await writeRoutingMap(wikiDir);

    const before = await loadRoutingMap(wikiDir);
    expect(before!.byFile["login.ts"]).toEqual(["TEST_PAGE"]);
    expect(before!.bySymbol["login.ts#login"]).toEqual(["TEST_PAGE"]);

    const result = await applyRepair(
      "testpage",
      0,
      original,
      { kind: "symbol", path: "auth.ts", symbol: "login" },
      wikiDir,
      { cwd: dir },
    );

    expect(result.kind).toBe("ok");
    const after = await loadRoutingMap(wikiDir);
    expect(after!.byFile["login.ts"]).toBeUndefined();
    expect(after!.bySymbol["login.ts#login"]).toBeUndefined();
    expect(after!.byFile["auth.ts"]).toEqual(["TEST_PAGE"]);
    expect(after!.bySymbol["auth.ts#login"]).toEqual(["TEST_PAGE"]);
  });

  it("re-checks the proposal after a concurrent writer releases the wiki lock", async () => {
    const original: Reference = {
      kind: "symbol",
      path: "login.ts",
      symbol: "login",
    };
    const changed: Reference = {
      kind: "symbol",
      path: "login.ts",
      symbol: "logout",
    };
    await writeWikiPage(dir, sha, [original]);
    const wikiDir = join(dir, WIKI_DIR);

    let holderEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      holderEntered = resolve;
    });
    let publishChange!: () => void;
    const changeRequested = new Promise<void>((resolve) => {
      publishChange = resolve;
    });
    const holder = withExpandLock(wikiDir, async () => {
      holderEntered();
      await changeRequested;
      await writeWikiPage(dir, sha, [changed]);
    });
    await entered;

    const pending = applyRepair(
      "testpage",
      0,
      original,
      { kind: "symbol", path: "auth.ts", symbol: "login" },
      wikiDir,
      { cwd: dir, lockWaitMs: 1_000 },
    );
    publishChange();
    await holder;

    await expect(pending).resolves.toMatchObject({ kind: "mismatch" });
    const source = await readFile(join(wikiDir, "testpage.mdx"), "utf8");
    expect(splitPage(source)!.frontmatter.references[0]).toMatchObject(changed);
  });

  it("returns busy rather than writing unlocked when the wiki lock stays occupied", async () => {
    const original: Reference = { kind: "file", path: "login.ts" };
    await writeWikiPage(dir, sha, [original]);
    const wikiDir = join(dir, WIKI_DIR);

    let holderEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      holderEntered = resolve;
    });
    let releaseHolder!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    const holder = withExpandLock(wikiDir, async () => {
      holderEntered();
      await release;
    });
    await entered;

    const result = await applyRepair(
      "testpage",
      0,
      original,
      { kind: "file", path: "auth.ts" },
      wikiDir,
      { cwd: dir, lockWaitMs: 0 },
    );
    releaseHolder();
    await holder;

    expect(result).toMatchObject({ kind: "busy" });
    const source = await readFile(join(wikiDir, "testpage.mdx"), "utf8");
    expect(splitPage(source)!.frontmatter.references[0]).toMatchObject(original);
  });

  it("rejects a proposal whose original no longer matches the page", async () => {
    const original: Reference = {
      kind: "symbol",
      path: "login.ts",
      symbol: "login",
    };
    await writeWikiPage(dir, sha, [
      { kind: "symbol", path: "login.ts", symbol: "logout" },
    ]);

    const result = await applyRepair(
      "testpage",
      0,
      original,
      { kind: "symbol", path: "auth.ts", symbol: "login" },
      join(dir, WIKI_DIR),
      { cwd: dir },
    );
    expect(result.kind).toBe("mismatch");
  });

  it("rejects an out-of-range index", async () => {
    await writeWikiPage(dir, sha, []);
    const ref: Reference = { kind: "file", path: "login.ts" };
    const result = await applyRepair("testpage", 0, ref, ref, join(dir, WIKI_DIR), {
      cwd: dir,
    });
    expect(result.kind).toBe("mismatch");
  });
});

/** 1-based inclusive slice, mirroring how References cite lines. */
function sliceForTest(source: string, start: number, end: number): string {
  return source.split("\n").slice(start - 1, end).join("\n");
}
