/**
 * Applying an accepted repair (ADR-0028/0047): the anchor is re-pointed under
 * the strict wiki lock, attested evidence rides along untouched, and a stale
 * proposal is refused rather than clobbering a Page that moved on. In a wiki
 * repository the repaired Reference is also stamped with a Location commit,
 * after the trunk checks an anchor gets (ADR-0059:94); the last describe runs
 * those against real clones.
 */

import { exec as execCb } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, rm, utimes, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkPageDrift } from "@/lib/drift/check";
import { TRUNK_REMOTE_ENV } from "@/lib/git";
import {
  _resetPlacementMemoForTests,
  openEvidencePlacement,
} from "@/lib/wiki/placement/evidence-placement";
import { fixedPlacement } from "@/test/fixed-placement";
import { splitPage, joinPage } from "@/lib/wiki/page/frontmatter";
import { contentHash } from "@/lib/code/hash";
import { resolveSymbol } from "@/lib/code/symbol-index";
import type { Reference } from "@/lib/wiki/page/schema";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { withWikiWriteOrBusy } from "@/lib/wiki/store/write-lock";
import { writeRoutingMap } from "@/lib/wiki/store/routing-map";
import { readCommittedRoutingMap } from "@/test/routing-map-file";
import {
  bareServer,
  cloneVia,
  commit,
  hermeticScratch,
  scratchGit,
  type HermeticScratch,
} from "@/test/scratch-clones";
import * as publication from "@/lib/wiki/publication/publication";
import { applyRepair, type ApplyRepairOptions } from "./repair-apply";
import { scratchDir } from "@/test/scratch-dir";

// Called through. The prior a repair hands Publication shows that it names
// the Page it read under its lock (ADR-0059); a publish can be made to race an
// outside edit.
vi.mock("@/lib/wiki/publication/publication", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki/publication/publication")>();
  return { ...actual, prepare: vi.fn(actual.prepare), publish: vi.fn(actual.publish) };
});

/** The web app's authority: a person choosing among ranked proposals. */
const HUMAN: ApplyRepairOptions = { authority: "human" };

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
      HUMAN,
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
      HUMAN,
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
      HUMAN,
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
        HUMAN,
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

    const before = await readCommittedRoutingMap(wikiDir);
    expect(before!.byFile["login.ts"]).toEqual(["TEST_PAGE"]);
    expect(before!.bySymbol["login.ts#login"]).toEqual(["TEST_PAGE"]);

    const result = await applyRepair(
      "testpage",
      0,
      original,
      { kind: "symbol", path: "auth.ts", symbol: "login" },
      target(dir),
      HUMAN,
    );

    expect(result.kind).toBe("ok");
    const after = await readCommittedRoutingMap(wikiDir);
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
    const holder = withWikiWriteOrBusy(wikiDir, async () => {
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
      { ...HUMAN, lockWaitMs: 1_000 },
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
    const holder = withWikiWriteOrBusy(wikiDir, async () => {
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
      { ...HUMAN, lockWaitMs: 0 },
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
      HUMAN,
    );
    expect(result.kind).toBe("mismatch");
  });

  it("rejects an out-of-range index", async () => {
    await writeWikiPage(dir, sha, []);
    const ref: Reference = { kind: "file", path: "login.ts" };
    const result = await applyRepair("testpage", 0, ref, ref, target(dir), HUMAN);
    expect(result.kind).toBe("mismatch");
  });

  it("refuses an Unattended repair, writing nothing (ADR-0059)", async () => {
    const original: Reference = { kind: "file", path: "login.ts" };
    await writeWikiPage(dir, sha, [original]);
    const path = join(dir, WIKI_DIR, "testpage.mdx");
    const before = await readFile(path, "utf8");

    const result = await applyRepair(
      "testpage",
      0,
      original,
      { kind: "file", path: "auth.ts" },
      target(dir),
      { authority: "unattended" },
    );

    expect(result).toEqual({
      kind: "forbidden",
      message: expect.stringContaining("An Unattended run never repairs"),
    });
    expect(await readFile(path, "utf8")).toBe(before);
  });

  it("reports a Page an outside edit moved during the repair as a mismatch, keeping the edit", async () => {
    const original: Reference = { kind: "file", path: "login.ts" };
    await writeWikiPage(dir, sha, [original]);
    const path = join(dir, WIKI_DIR, "testpage.mdx");
    const outside = joinPage({ id: "TEST_PAGE", title: "Edited", type: "flow", references: [] }, "Theirs.\n");
    const publish = vi.mocked(publication.publish);
    const callThrough = publish.getMockImplementation()!;
    // An editor writes the file after the repair read it under the lock,
    // which nothing outside CodeWiki waits on.
    publish.mockImplementationOnce(async (page, opts) => {
      await writeFile(path, outside, "utf8");
      return callThrough(page, opts);
    });

    const result = await applyRepair(
      "testpage",
      0,
      original,
      { kind: "file", path: "auth.ts" },
      target(dir),
      HUMAN,
    );

    expect(result).toEqual({
      kind: "mismatch",
      message: expect.stringContaining("changed on disk after this write read it"),
    });
    expect(await readFile(path, "utf8")).toBe(outside);
  });
});

/**
 * A wiki repository W beside a code clone C (ADR-0059:94), on real git: the
 * repair stamps the Reference it re-points with HEAD's Location commit, after
 * I2 and I6. The in-repo shape stamps nothing, on any branch.
 *
 *   server main:  c1 ─ c2      c1: src/session.ts (refresh)
 *                              c2: src/session.ts renamed to src/tokens.ts
 *   server only:  c2 ─ pr      (refs/pull/1/head: no clone fetches it)
 */
describe("a repair's Location commit, on real clones (ADR-0059:94)", { timeout: 60_000 }, () => {
  const T = 1_700_000_000;
  /** The refused read's time: a whole hour, so already on the 2 s boundary. */
  const READ_AT = Date.UTC(2026, 8, 25, 12, 0, 0);
  const SESSION = `export function refresh(token: string): string {
  return token.trim();
}
`;
  const twelve = (sha: string) => sha.slice(0, 12);

  let scratch: HermeticScratch;
  let server: { path: string; url: string };
  let c1: string;
  let c2: string;
  let pr: string;
  let dirs = 0;
  let original: Reference;
  const replacement: Reference = { kind: "symbol", path: "src/tokens.ts", symbol: "refresh" };

  beforeAll(async () => {
    scratch = await hermeticScratch();
    const seed = join(scratch.dir, "seed");
    await scratchGit(scratch.dir, "init", "--quiet", seed);
    c1 = await commit(seed, { "src/session.ts": SESSION }, "c1", T + 1);
    c2 = await commit(seed, { "src/session.ts": null, "src/tokens.ts": SESSION }, "c2: rename", T + 2);
    server = await bareServer(join(scratch.dir, "server.git"));
    await scratchGit(seed, "push", "--quiet", server.url, "main");
    await scratchGit(seed, "checkout", "--quiet", "--detach", c2);
    pr = await commit(seed, { "src/pr.ts": "export const pr = 1;\n" }, "pr", T + 3);
    await scratchGit(seed, "push", "--quiet", server.url, "HEAD:refs/pull/1/head");
    original = {
      kind: "symbol",
      path: "src/session.ts",
      symbol: "refresh",
      ...(await capturedHashes(SESSION, "refresh")),
    };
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

  async function codeClone(): Promise<string> {
    dirs += 1;
    const dest = join(scratch.dir, `c${dirs}`);
    await cloneVia(server.url, dest);
    return dest;
  }

  /**
   * A wiki dir holding the Page written at c1 against src/session.ts, beside
   * C (a wiki repository) or `inside` it (in-repo). It declares trunk main,
   * so nothing depends on how git set up `origin/HEAD`.
   */
  async function wikiWith(located?: string, inside?: string): Promise<string> {
    dirs += 1;
    const wikiDir = inside ? join(inside, WIKI_DIR) : join(scratch.dir, `w${dirs}`);
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(wikiDir, "policy.json"), JSON.stringify({ trunk: "main" }), "utf8");
    const ref = located ? { ...original, located_at: located } : original;
    await writeFile(
      join(wikiDir, "testpage.mdx"),
      joinPage(
        { id: "TEST_PAGE", title: "Test page", type: "flow", generated_at_sha: twelve(c1), references: [ref] },
        "Body text.\n",
      ),
      "utf8",
    );
    return wikiDir;
  }

  const onDisk = async (wikiDir: string) => {
    const source = await readFile(join(wikiDir, "testpage.mdx"), "utf8");
    return { source, page: splitPage(source)! };
  };
  const policyOf = (wikiDir: string) => readFile(join(wikiDir, "policy.json"), "utf8");

  it("stamps the repaired Reference with HEAD's Location commit, and it checks out fresh there", async () => {
    const cwd = await codeClone();
    const wikiDir = await wikiWith();

    const result = await applyRepair("testpage", 0, original, replacement, { cwd, wikiDir }, HUMAN);

    expect(result).toEqual({ kind: "ok", locatedAt: twelve(c2) });
    const { page } = await onDisk(wikiDir);
    // Re-pointed, its hashes carried, and located at c2, where it moved.
    expect(page.frontmatter.references[0]).toEqual({
      ...original,
      ...replacement,
      located_at: twelve(c2),
    });
    // Placement-only: the Page's anchor is its own.
    expect(page.frontmatter.generated_at_sha).toBe(twelve(c1));
    // The first accepted human stamp in a wiki repository records C's identity.
    expect(JSON.parse(await policyOf(wikiDir))).toEqual({ trunk: "main", code: { root: c1 } });

    const placement = await openEvidencePlacement({ cwd, wikiDir });
    expect((await checkPageDrift(page.frontmatter, { cwd, placement })).refs[0].status).toBe("fresh");
  });

  it("refuses the repair from a feature branch of C as off-trunk, writing nothing", async () => {
    const cwd = await codeClone();
    await scratchGit(cwd, "checkout", "--quiet", "-b", "feature");
    await commit(cwd, { "src/feature.ts": "export const f = 1;\n" }, "feature work", T + 10);
    const wikiDir = await wikiWith();
    const before = await onDisk(wikiDir);
    const policy = await policyOf(wikiDir);

    const result = await applyRepair("testpage", 0, original, replacement, { cwd, wikiDir }, HUMAN);

    expect(result).toEqual({
      kind: "refused",
      code: "off-trunk",
      message: expect.stringContaining('HEAD is on branch "feature"'),
    });
    expect((await onDisk(wikiDir)).source).toBe(before.source);
    expect(await policyOf(wikiDir)).toBe(policy);
  });

  it("refuses a Location commit the clone lacks until a human confirms after a fetch in the main checkout", async () => {
    // A teammate's repair located the Reference at pr, a commit this clone
    // never fetched: it may simply be newer than C's last fetch.
    const cwd = await codeClone();
    const wikiDir = await wikiWith(twelve(pr));
    const before = await onDisk(wikiDir);
    const at = { now: () => new Date(READ_AT + 500) };

    const refused = await applyRepair("testpage", 0, original, replacement, { cwd, wikiDir }, {
      ...HUMAN,
      ...at,
    });
    expect(refused).toMatchObject({
      kind: "needs-checkout-remedy",
      code: "evidence-missing",
      remedy: "fetch-then-confirm",
      values: [twelve(pr)],
      readAt: READ_AT,
    });
    if (refused.kind !== "needs-checkout-remedy") return;
    expect(refused.message).toContain(`in the code repository's main checkout (${cwd})`);
    // A Location stamp, worded as one: the confirmation lets the repair go
    // ahead, which replaces only this Reference's own Location commit.
    expect(refused.message).toContain("to let this repair go ahead");
    expect(refused.message).not.toContain("for a write to replace it");
    expect((await onDisk(wikiDir)).source).toBe(before.source);

    await scratchGit(cwd, "fetch", "--quiet", "origin");
    const fetched = new Date(READ_AT + 30_000);
    await utimes(join(cwd, ".git", "FETCH_HEAD"), fetched, fetched);
    const confirmation = { shas: refused.values, readAt: refused.readAt! };

    // Only a human vouches for missing evidence.
    expect(
      await applyRepair("testpage", 0, original, replacement, { cwd, wikiDir }, {
        authority: "direct",
        confirmation,
      }),
    ).toMatchObject({ kind: "forbidden", message: expect.stringContaining("Only a human") });

    const accepted = await applyRepair("testpage", 0, original, replacement, { cwd, wikiDir }, {
      ...HUMAN,
      ...at,
      confirmation,
    });
    expect(accepted).toEqual({ kind: "ok", locatedAt: twelve(c2) });
    const { source, page } = await onDisk(wikiDir);
    expect(page.frontmatter.references[0].located_at).toBe(twelve(c2));
    expect(source).not.toContain(twelve(pr));
  });

  it("repairs from an in-repo feature branch, stamping no Location commit", async () => {
    const cwd = await codeClone();
    const wikiDir = await wikiWith(undefined, cwd);
    await scratchGit(cwd, "checkout", "--quiet", "-b", "feature");
    await commit(cwd, { "src/feature.ts": "export const f = 1;\n" }, "feature work", T + 20);
    const policy = await policyOf(wikiDir);

    const result = await applyRepair("testpage", 0, original, replacement, { cwd, wikiDir }, HUMAN);

    expect(result).toEqual({ kind: "ok" });
    const { page } = await onDisk(wikiDir);
    expect(page.frontmatter.references[0]).toMatchObject(replacement);
    expect(page.frontmatter.references[0]).not.toHaveProperty("located_at");
    // An in-repo wiki never records code.root (ADR-0059:27).
    expect(await policyOf(wikiDir)).toBe(policy);
  });
});
