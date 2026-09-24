import { exec as execCb } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkAllPagesDetailedCached } from "./check";
import { _clearSweepCache } from "./sweep-cache";
import { contentHash } from "./hash";
import { resolveSymbol } from "./symbol-index";
import { createFakeGit, systemGit, type GitPort } from "@/lib/git";

const exec = promisify(execCb);

const TS_FILE = `export function login(user: string): boolean {
  return user.length > 0;
}

export function logout(): void {}
`;

async function git(cwd: string, args: string): Promise<string> {
  // Fixture repos get inline identity/signing config so tests pass on
  // machines with no global git config (CI) and with commit signing on.
  const { stdout } = await exec(
    `git -c user.email=test@codewiki -c user.name=codewiki-test -c commit.gpgsign=false ${args}`,
    { cwd },
  );
  return stdout.trim();
}

/** A fixture repo with login.ts committed, returning the commit sha. */
async function makeRepo(): Promise<{ dir: string; sha: string }> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-git-")));
  await git(dir, "init -q");
  await writeFile(join(dir, "login.ts"), TS_FILE, "utf8");
  await git(dir, "add login.ts");
  await git(dir, 'commit -q -m "init"');
  const sha = await git(dir, "rev-parse HEAD");
  return { dir, sha };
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


describe("checkAllPagesDetailedCached", () => {
  let dir: string;
  let sha: string;
  let wikiDir: string;

  beforeEach(async () => {
    _clearSweepCache();
    ({ dir, sha } = await makeRepo());
    wikiDir = join(dir, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
  });

  afterEach(async () => {
    _clearSweepCache();
    await rm(dir, { recursive: true, force: true });
  });

  /** Real git for identity (repositoryContentKey needs it), instrumented so a
   *  sweep — which always diffs — is distinguishable from a cache hit. */
  function countingSystemGit(asked: string[]): GitPort {
    return {
      ...systemGit,
      async changedFilesSince(cwd, since) {
        asked.push(since);
        return systemGit.changedFilesSince(cwd, since);
      },
    };
  }

  async function writePage(slug: string, refPath: string): Promise<void> {
    await writeFile(
      join(wikiDir, `${slug}.mdx`),
      `---\ntitle: ${slug}\ntype: module\ngenerated_at_sha: ${sha}\n` +
        `references:\n  - kind: file\n    path: ${refPath}\n---\n\nBody.\n`,
      "utf8",
    );
  }

  it("serves the cached sweep when neither repo nor wiki changed", async () => {
    await writePage("page-a", "login.ts");
    const asked: string[] = [];
    const git = countingSystemGit(asked);

    const first = await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });
    expect(asked).not.toHaveLength(0);

    asked.length = 0;
    const second = await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });
    expect(asked).toHaveLength(0);
    expect(second).toBe(first);
  });

  it("re-sweeps when a wiki page changes", async () => {
    await writePage("page-a", "login.ts");
    const asked: string[] = [];
    const git = countingSystemGit(asked);

    await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });
    await writePage("page-b", "login.ts");

    asked.length = 0;
    const second = await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });
    expect(asked).not.toHaveLength(0);
    expect(second.map((p) => p.slug)).toEqual(["page-a", "page-b"]);
  });

  it("re-sweeps when a source file changes", async () => {
    await writePage("page-a", "login.ts");
    const asked: string[] = [];
    const git = countingSystemGit(asked);

    const first = await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });
    expect(first[0].state).toBe("fresh");

    // Dirty the cited file: the repository content key must move.
    await writeFile(join(dir, "login.ts"), TS_FILE + "\nexport const x = 1;\n", "utf8");
    asked.length = 0;
    const second = await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });
    expect(asked).not.toHaveLength(0);
    expect(second[0].state).toBe("stale");
  });

  // git ls-files never reports ignored paths, so the content key alone cannot
  // see an edit to a cited-but-ignored file — the stat stamps must catch it.
  it("re-sweeps when a cited gitignored file changes under an unchanged key", async () => {
    await writeFile(join(dir, ".gitignore"), "gen/\n.codewiki/\n", "utf8");
    await git(dir, "add .gitignore");
    await git(dir, 'commit -q -m "ignore"');
    await mkdir(join(dir, "gen"), { recursive: true });
    await writeFile(join(dir, "gen", "api.ts"), TS_FILE, "utf8");

    const hashes = await capturedHashes(TS_FILE, "login");
    await writeFile(
      join(wikiDir, "page-a.mdx"),
      `---\ntitle: page-a\ntype: module\ngenerated_at_sha: ${sha}\n` +
        `references:\n  - kind: symbol\n    path: gen/api.ts\n    symbol: login\n` +
        `    body_hash: "${hashes.body_hash}"\n    signature_hash: "${hashes.signature_hash}"\n---\n\nBody.\n`,
      "utf8",
    );

    const first = await checkAllPagesDetailedCached({ cwd: dir, wikiDir });
    expect(first[0].state).toBe("fresh");

    await writeFile(
      join(dir, "gen", "api.ts"),
      TS_FILE.replace("user.length > 0", "user.trim().length > 0"),
      "utf8",
    );
    const second = await checkAllPagesDetailedCached({ cwd: dir, wikiDir });
    expect(second[0].state).toBe("stale");
  });

  it("shares one in-flight sweep across concurrent callers", async () => {
    await writePage("page-a", "login.ts");
    const asked: string[] = [];
    const git = countingSystemGit(asked);

    const [first, second] = await Promise.all([
      checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git }),
      checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git }),
    ]);
    expect(second).toBe(first);
    expect(asked).toEqual([sha]);
  });

  // A git timeout (or a dangling baseline sha) nulls the pre-warmed diff and
  // degrades every hash-less reference on that baseline to "unknown". The old
  // per-request sweep self-healed next request; the cache must not pin it.
  it("serves but never caches a sweep whose baseline diff returned null", async () => {
    await writePage("page-a", "login.ts");
    const asked: string[] = [];
    const fake = createFakeGit({ headSha: "abc", dirtyFiles: [], files: [] });
    const git: GitPort = {
      ...fake,
      async changedFilesSince(_cwd, since) {
        asked.push(since);
        return null;
      },
    };

    const first = await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });
    expect(first[0].state).toBe("unknown");
    const second = await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });
    expect(second[0].state).toBe("unknown");
    expect(asked).toEqual([sha, sha]);
  });

  it("recomputes after a resolver infrastructure failure and heals on retry", async () => {
    const hashes = await capturedHashes(TS_FILE, "login");
    await writeFile(
      join(wikiDir, "page-a.mdx"),
      `---\ntitle: page-a\ntype: module\ngenerated_at_sha: ${sha}\n` +
        `references:\n  - kind: symbol\n    path: login.ts\n    symbol: login\n` +
        `    body_hash: "${hashes.body_hash}"\n    signature_hash: "${hashes.signature_hash}"\n---\n\nBody.\n`,
      "utf8",
    );
    const resolved = (await resolveSymbol(TS_FILE, "typescript", "login"))!;
    let calls = 0;
    const resolver = async () => {
      calls += 1;
      if (calls === 1) throw new Error("tree-sitter runtime unavailable");
      return resolved;
    };

    const first = await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { resolver });
    expect(first[0].state).toBe("unknown");
    expect(first[0].refs[0].status).toBe("unknown");

    const second = await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { resolver });
    expect(second[0].state).toBe("fresh");
    expect(second[0].refs[0].status).toBe("fresh");
    expect(calls).toBe(2);
    expect(second).not.toBe(first);
  });

  it("caches deterministic missing and ambiguous resolver outcomes", async () => {
    await writeFile(
      join(wikiDir, "page-a.mdx"),
      `---\ntitle: page-a\ntype: module\ngenerated_at_sha: ${sha}\n` +
        `references:\n  - kind: symbol\n    path: login.ts\n    symbol: missing\n    body_hash: "captured"\n` +
        `  - kind: symbol\n    path: login.ts\n    symbol: ambiguous\n    body_hash: "captured"\n---\n\nBody.\n`,
      "utf8",
    );
    let calls = 0;
    const resolver = async (_source: string, _lang: string, symbol: string) => {
      calls += 1;
      if (symbol === "missing") return null;
      return {
        startLine: 1,
        endLine: 1,
        text: "ambiguous",
        signature: "ambiguous",
        ambiguous: true,
      };
    };

    const first = await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { resolver });
    expect(first[0].refs.map((ref) => ref.status)).toEqual(["broken", "unknown"]);
    const second = await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { resolver });
    expect(second).toBe(first);
    expect(calls).toBe(2);
  });

  // A thrown per-page check (here: the cited path is a directory, EISDIR) is
  // transient-class trouble, not a property of the content — its unknownRow
  // must be served, never stored.
  it("serves but never caches a sweep in which a page check threw", async () => {
    await mkdir(join(dir, "somedir"), { recursive: true });
    await writePage("page-a", "somedir");
    const asked: string[] = [];
    const git = countingSystemGit(asked);

    const first = await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });
    expect(first[0].state).toBe("unknown");
    expect(first[0].refs).toEqual([]);
    // Empty for want of evidence, not because the Page cites nothing.
    expect(first[0].unreadable).toBe(true);

    asked.length = 0;
    await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });
    expect(asked).not.toHaveLength(0);
  });

  // The content key is blind to ignored files, so sharing a running sweep on
  // the key alone would hand a joiner verdicts read before its own request —
  // exactly the gap the stat stamps exist to close.
  it("refuses to share an in-flight sweep when a cited ignored file changed", async () => {
    await writeFile(join(dir, ".gitignore"), "gen/\n.codewiki/\n", "utf8");
    await mkdir(join(dir, "gen"), { recursive: true });
    await writeFile(join(dir, "gen", "api.ts"), TS_FILE, "utf8");
    await writePage("page-a", "gen/api.ts");

    let release!: () => void;
    const blocker = new Promise<void>((r) => {
      release = r;
    });
    let signalFirst!: () => void;
    const firstEntry = new Promise<void>((r) => {
      signalFirst = r;
    });
    let signalSecond!: () => void;
    const secondEntry = new Promise<void>((r) => {
      signalSecond = r;
    });
    let sweeps = 0;
    const fake = createFakeGit({ headSha: "abc", dirtyFiles: [], files: [] });
    const git: GitPort = {
      ...fake,
      async changedFilesSince() {
        sweeps++;
        if (sweeps === 1) signalFirst();
        else signalSecond();
        // The first sweep stays parked until the second caller has committed
        // to joining or not — otherwise it could finish and de-register first,
        // and the test would pass without ever exercising the join path.
        await blocker;
        return new Set<string>();
      },
    };

    const a = checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });
    await firstEntry; // A is inside its sweep; its stamps are already taken.
    await writeFile(
      join(dir, "gen", "api.ts"),
      `${TS_FILE}\nexport const extra = 1;\n`,
      "utf8",
    );
    const b = checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });
    // Resolves as soon as B starts its own sweep; the timer only bounds the
    // wait for the failure mode, where B silently attaches to A instead.
    await Promise.race([
      secondEntry,
      new Promise((r) => setTimeout(r, 750)),
    ]);
    release();
    await Promise.all([a, b]);

    expect(sweeps).toBe(2);
  });

  // `git diff` can't see untracked files, so the untracked listing is what
  // keeps a hash-less reference into an uncommitted file from reading "fresh"
  // (the ADR-0028 window). When that listing fails the sweep answers with a
  // blind spot rather than an error, so it must not be stored.
  it("serves but never caches a sweep whose untracked listing failed", async () => {
    await writePage("page-a", "login.ts"); // hash-less ref ⇒ needs the listing
    const fake = createFakeGit({ headSha: "abc", dirtyFiles: [], files: [] });
    let listCalls = 0;
    const asked: string[] = [];
    const git: GitPort = {
      ...fake,
      async listFiles(c, opts) {
        // The first two calls are repositoryContentKey's, so the content key
        // still resolves; the sweep's own untracked listing is what fails.
        listCalls += 1;
        return listCalls <= 2 ? fake.listFiles(c, opts) : null;
      },
      async changedFilesSince(_c, since) {
        asked.push(since);
        return new Set<string>();
      },
    };

    await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });
    listCalls = 0;
    asked.length = 0;
    await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });

    expect(asked).not.toHaveLength(0);
  });

  it("never caches when git cannot provide an identity", async () => {
    await writePage("page-a", "login.ts");
    const asked: string[] = [];
    const fake = createFakeGit({ changedFiles: [], files: [] });
    const git: GitPort = {
      ...fake,
      async headSha() {
        return null;
      },
      async changedFilesSince(cwd, since) {
        asked.push(since);
        return fake.changedFilesSince(cwd, since);
      },
    };

    await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });
    await checkAllPagesDetailedCached({ cwd: dir, wikiDir }, { git });
    expect(asked).toEqual([sha, sha]);
  });
});

// rollUpState + the per-status classification rules moved to classify.test.ts
// (COD-45) — they're pure now and need no git fixtures. The cases above keep
// the real-git wiring smokes (the changedCache reuse, the fileChanged
// optimization, uncommitted-edit detection) end-to-end through tree-sitter.
