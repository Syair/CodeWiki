/**
 * Applying an accepted repair (ADR-0028/0047): the anchor is re-pointed under
 * the strict wiki lock, attested evidence rides along untouched, and a stale
 * proposal is refused rather than clobbering a Page that moved on.
 */

import { exec as execCb } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkPageDrift } from "@/lib/drift";
import { fixedPlacement } from "@/lib/wiki/evidence-placement";
import { splitPage, joinPage } from "@/lib/drift/frontmatter";
import { contentHash } from "@/lib/drift/hash";
import { resolveSymbol } from "@/lib/drift/symbol-index";
import type { Reference } from "@/lib/wiki/schema";
import type { WikiTarget } from "@/lib/wiki/target";
import { WIKI_DIR } from "@/lib/wiki/read";
import { withExpandLock } from "@/lib/wiki/expand-lock";
import { loadRoutingMap, writeRoutingMap } from "@/lib/wiki/routing-map";
import * as publication from "./publication";
import { applyRepair } from "./repair-apply";

// Called through. A repair carries its evidence and judges nothing against its
// prior, so only the prior it hands Publication shows that it names the Page
// it read under its lock (ADR-0059).
vi.mock("./publication", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./publication")>();
  return { ...actual, prepare: vi.fn(actual.prepare) };
});

const exec = promisify(execCb);

const TS_FILE = `export function login(user: string): boolean {
  return user.length > 0;
}

export function logout(): void {}
`;

const LOGIN_DECL = `export function login(user: string): boolean {
  return user.length > 0;
}`;

async function git(cwd: string, args: string): Promise<string> {
  const { stdout } = await exec(
    `git -c user.email=test@codewiki -c user.name=codewiki-test -c commit.gpgsign=false ${args}`,
    { cwd },
  );
  return stdout.trim();
}

/**
 * For a case on a real fixture repository: an apply publishes the Page under
 * the wiki lock, reading HEAD and the dirty files and rebuilding the Routing
 * map, 1-3s here under a full suite, which a loaded Windows runner can stretch
 * past vitest's default 5s; the fixture's init and commit, past the default
 * 10s hook timeout.
 */
const GIT_REPO = { timeout: 20_000 };
const GIT_REPO_HOOK_MS = 20_000;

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

/** The WikiTarget a fixture repo documents: its own in-repo `.codewiki/`. */
function target(dir: string): WikiTarget {
  return { cwd: dir, wikiDir: join(dir, WIKI_DIR) };
}

describe("applyRepair", GIT_REPO, () => {
  let dir: string;
  let sha: string;

  beforeEach(async () => {
    ({ dir, sha } = await makeRepo());
  }, GIT_REPO_HOOK_MS);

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
      target(dir),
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

    const report = await checkPageDrift(page.frontmatter, { cwd: dir, placement: fixedPlacement() });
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
      target(dir),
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
    expect((await checkPageDrift(page.frontmatter, { cwd: dir, placement: fixedPlacement() })).refs[0].status).toBe("stale");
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
      target(dir),
    );

    expect(result.kind).toBe("ok");
    const page = splitPage(await readFile(join(dir, ".codewiki", "testpage.mdx"), "utf8"))!;
    expect(page.frontmatter.references[0]).toEqual({
      kind: "symbol",
      path: "missing.ts",
      symbol: "login",
    });
  });

  it("hands Publication the bytes it read under its lock as the prior (ADR-0059)", async () => {
    const original: Reference = { kind: "symbol", path: "login.ts", symbol: "login" };
    await writeWikiPage(dir, sha, [original]);
    const path = join(dir, ".codewiki", "testpage.mdx");
    const before = await readFile(path, "utf8");
    const prepare = vi.mocked(publication.prepare);
    const callThrough = prepare.getMockImplementation()!;
    const seen: Array<{ prior: string | null; onDisk: string }> = [];
    prepare.mockImplementation(async (input) => {
      seen.push({ prior: input.prior, onDisk: readFileSync(path, "utf8") });
      return callThrough(input);
    });
    try {
      const result = await applyRepair(
        "testpage",
        0,
        original,
        { kind: "symbol", path: "auth.ts", symbol: "login" },
        target(dir),
      );
      expect(result.kind).toBe("ok");
    } finally {
      prepare.mockImplementation(callThrough);
    }
    expect(seen).toEqual([{ prior: before, onDisk: before }]);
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
      target(dir),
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
      target(dir),
      { lockWaitMs: 1_000 },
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
      target(dir),
      { lockWaitMs: 0 },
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
      target(dir),
    );
    expect(result.kind).toBe("mismatch");
  });

  it("rejects an out-of-range index", async () => {
    await writeWikiPage(dir, sha, []);
    const ref: Reference = { kind: "file", path: "login.ts" };
    const result = await applyRepair("testpage", 0, ref, ref, target(dir));
    expect(result.kind).toBe("mismatch");
  });
});
