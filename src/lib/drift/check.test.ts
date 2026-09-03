import { exec as execCb } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkAllPagesDetailed,
  checkPageDrift,
  type FileCache,
} from "./check";
import { contentHash } from "./hash";
import { MAX_CITED_FILE_BYTES } from "./read-source";
import { resolveSymbol } from "./symbol-index";
import { createFakeGit, type GitPort } from "@/lib/git";
import type { Reference } from "@/lib/wiki/schema";

const exec = promisify(execCb);

const TS_FILE = `export function login(user: string): boolean {
  return user.length > 0;
}

export function logout(): void {}
`;

const AMBIGUOUS_HANDLE = `export const api = {
  handle(req: string) { return req; },
};

export const legacy = {
  handle(req: string) { return req.trim(); },
};
`;

const TS_GROUPED = `export const first = 1, second = 2;
`;

const GO_GROUPED = `package grouped

const (
\tFirst = 1
\tSecond = 2
)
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

describe("checkPageDrift", () => {
  let dir: string;
  let sha: string;

  beforeEach(async () => {
    ({ dir, sha } = await makeRepo());
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A `content` Page: the fine-grained roll-up, so these cases read the raw
   *  per-reference verdicts. The Role-derived coarse policy is COD-167's own
   *  truth table in classify.test.ts. */
  function frontmatter(references: Reference[]) {
    return { generated_at_sha: sha, references, type: "module" as const };
  }

  it("reports fresh via the git optimization when nothing changed", async () => {
    const report = await checkPageDrift(
      frontmatter([
        { kind: "symbol", path: "login.ts", symbol: "login" },
        { kind: "file", path: "login.ts" },
        { kind: "lines", path: "login.ts", lines: [1, 3] },
      ]),
      dir,
    );
    expect(report.state).toBe("fresh");
    expect(report.refs.every((r) => r.status === "fresh")).toBe(true);
  });

  it("keeps exact-budget file checks hashable but degrades oversized files to Unknown", async () => {
    const exact = Buffer.alloc(MAX_CITED_FILE_BYTES, 0x61).toString("utf8");
    await writeFile(join(dir, "login.ts"), exact, "utf8");
    const exactReport = await checkPageDrift(
      frontmatter([
        { kind: "file", path: "login.ts", body_hash: contentHash(exact) },
      ]),
      dir,
    );
    expect(exactReport.refs[0].status).toBe("fresh");

    const oversized = Buffer.alloc(MAX_CITED_FILE_BYTES + 1, 0x61).toString("utf8");
    await writeFile(join(dir, "login.ts"), oversized, "utf8");
    const oversizedReport = await checkPageDrift(
      frontmatter([
        { kind: "file", path: "login.ts", body_hash: contentHash(oversized) },
      ]),
      dir,
    );
    expect(oversizedReport.refs[0].status).toBe("unknown");
    expect(oversizedReport.refs[0].reason).toContain(
      `${MAX_CITED_FILE_BYTES}-byte budget`,
    );
  });

  it("reports stale with signature intact when only a symbol body changes", async () => {
    const hashes = await capturedHashes(TS_FILE, "login");
    await writeFile(
      join(dir, "login.ts"),
      TS_FILE.replace("user.length > 0", "user.trim().length > 0"),
      "utf8",
    );
    const report = await checkPageDrift(
      frontmatter([
        { kind: "symbol", path: "login.ts", symbol: "login", ...hashes },
      ]),
      dir,
    );
    expect(report.state).toBe("stale");
    expect(report.refs[0].reason).toContain("signature intact");
  });

  it("reports stale with signature change called out", async () => {
    const hashes = await capturedHashes(TS_FILE, "login");
    await writeFile(
      join(dir, "login.ts"),
      TS_FILE.replace("user: string", "user: string, force: boolean"),
      "utf8",
    );
    const report = await checkPageDrift(
      frontmatter([
        { kind: "symbol", path: "login.ts", symbol: "login", ...hashes },
      ]),
      dir,
    );
    expect(report.state).toBe("stale");
    expect(report.refs[0].reason).toContain("signature and body changed");
  });

  it("stays fresh when the file changed but the cited symbol did not", async () => {
    const hashes = await capturedHashes(TS_FILE, "login");
    await writeFile(
      join(dir, "login.ts"),
      TS_FILE + "\nexport function extra(): void {}\n",
      "utf8",
    );
    const report = await checkPageDrift(
      frontmatter([
        { kind: "symbol", path: "login.ts", symbol: "login", ...hashes },
      ]),
      dir,
    );
    expect(report.state).toBe("fresh");
  });

  it("keeps a TS sibling edit fresh but catches an edit to the cited declarator", async () => {
    await writeFile(join(dir, "grouped.ts"), TS_GROUPED, "utf8");
    const resolved = (await resolveSymbol(TS_GROUPED, "typescript", "first"))!;
    const reference: Reference = {
      kind: "symbol",
      path: "grouped.ts",
      symbol: "first",
      body_hash: contentHash(resolved.text),
      signature_hash: contentHash(resolved.signature),
    };

    await writeFile(join(dir, "grouped.ts"), TS_GROUPED.replace("second = 2", "second = 200"), "utf8");
    const sibling = await checkPageDrift(frontmatter([reference]), dir);
    expect(sibling.state).toBe("fresh");
    expect(sibling.refs[0].status).toBe("fresh");

    await writeFile(join(dir, "grouped.ts"), TS_GROUPED.replace("first = 1", "first = 100"), "utf8");
    const cited = await checkPageDrift(frontmatter([reference]), dir);
    expect(cited.state).toBe("stale");
    expect(cited.refs[0].status).toBe("stale");
  });

  it("keeps a Go grouped-spec sibling edit fresh but catches the cited spec", async () => {
    await writeFile(join(dir, "grouped.go"), GO_GROUPED, "utf8");
    const resolved = (await resolveSymbol(GO_GROUPED, "go", "First"))!;
    const reference: Reference = {
      kind: "symbol",
      path: "grouped.go",
      symbol: "First",
      body_hash: contentHash(resolved.text),
      signature_hash: contentHash(resolved.signature),
    };

    await writeFile(join(dir, "grouped.go"), GO_GROUPED.replace("Second = 2", "Second = 200"), "utf8");
    const sibling = await checkPageDrift(frontmatter([reference]), dir);
    expect(sibling.state).toBe("fresh");
    expect(sibling.refs[0].status).toBe("fresh");

    await writeFile(join(dir, "grouped.go"), GO_GROUPED.replace("First = 1", "First = 100"), "utf8");
    const cited = await checkPageDrift(frontmatter([reference]), dir);
    expect(cited.state).toBe("stale");
    expect(cited.refs[0].status).toBe("stale");
  });

  it("reports broken when the symbol no longer resolves", async () => {
    const hashes = await capturedHashes(TS_FILE, "logout");
    await writeFile(
      join(dir, "login.ts"),
      TS_FILE.replace("export function logout(): void {}\n", ""),
      "utf8",
    );
    const report = await checkPageDrift(
      frontmatter([
        { kind: "symbol", path: "login.ts", symbol: "logout", ...hashes },
      ]),
      dir,
    );
    expect(report.state).toBe("broken");
    expect(report.refs[0].reason).toContain('"logout" no longer resolves');
  });

  it("reports ambiguity as unknown and resolves a qualified container", async () => {
    await writeFile(join(dir, "ambiguous.ts"), AMBIGUOUS_HANDLE, "utf8");
    const ambiguous = await checkPageDrift(
      frontmatter([
        { kind: "symbol", path: "ambiguous.ts", symbol: "handle" },
      ]),
      dir,
    );
    expect(ambiguous.state).toBe("unknown");
    expect(ambiguous.refs[0].reason).toContain("api.handle");

    const qualified = await resolveSymbol(
      AMBIGUOUS_HANDLE,
      "typescript",
      "api.handle",
    );
    expect(qualified).not.toBeNull();
    const resolved = qualified!;
    const control = await checkPageDrift(
      frontmatter([
        {
          kind: "symbol",
          path: "ambiguous.ts",
          symbol: "api.handle",
          body_hash: contentHash(resolved.text),
          signature_hash: contentHash(resolved.signature),
        },
      ]),
      dir,
    );
    expect(control.state).toBe("fresh");
    expect(control.refs[0].status).toBe("fresh");
  });

  it("reports broken when the file is gone", async () => {
    await unlink(join(dir, "login.ts"));
    const report = await checkPageDrift(
      frontmatter([{ kind: "file", path: "login.ts" }]),
      dir,
    );
    expect(report.state).toBe("broken");
    expect(report.refs[0].reason).toBe("File no longer exists.");
  });

  it("reports broken for paths escaping the project root", async () => {
    const report = await checkPageDrift(
      frontmatter([{ kind: "file", path: "../outside.ts" }]),
      dir,
    );
    expect(report.state).toBe("broken");
    expect(report.refs[0].reason).toBe("Path escapes the project root.");
  });

  it("reports broken when a cited line range runs past the end of the file", async () => {
    await writeFile(join(dir, "login.ts"), "short\n", "utf8");
    const report = await checkPageDrift(
      frontmatter([
        {
          kind: "lines",
          path: "login.ts",
          lines: [10, 20],
          body_hash: "0000000000000000",
        },
      ]),
      dir,
    );
    expect(report.state).toBe("broken");
    expect(report.refs[0].reason).toContain("beyond the end of the file");
  });

  it("checks hashes when there is no usable git baseline", async () => {
    const hashes = await capturedHashes(TS_FILE, "login");
    const report = await checkPageDrift(
      {
        generated_at_sha: "deadbeefdeadbeef",
        type: "module" as const,
        references: [
          { kind: "symbol", path: "login.ts", symbol: "login", ...hashes },
        ],
      },
      dir,
    );
    expect(report.state).toBe("fresh");
    expect(report.refs[0].reason).toContain("matches the captured hash");
  });

  it("does not ask git for a fully hashed page", async () => {
    const hashes = await capturedHashes(TS_FILE, "login");
    let diffCalls = 0;
    let listCalls = 0;
    const fake = createFakeGit({ changedFiles: [], files: ["login.ts"] });
    const git: GitPort = {
      ...fake,
      async changedFilesSince(cwd, since) {
        diffCalls += 1;
        return fake.changedFilesSince(cwd, since);
      },
      async listFiles(cwd, opts) {
        listCalls += 1;
        return fake.listFiles(cwd, opts);
      },
    };

    const report = await checkPageDrift(
      frontmatter([
        { kind: "symbol", path: "login.ts", symbol: "login", ...hashes },
      ]),
      dir,
      undefined,
      { git },
    );

    expect(report.state).toBe("fresh");
    expect(diffCalls).toBe(0);
    expect(listCalls).toBe(0);
  });

  it("reports unknown for hashless refs with no git baseline", async () => {
    const report = await checkPageDrift(
      {
        generated_at_sha: "deadbeefdeadbeef",
        type: "module" as const,
        references: [
          { kind: "symbol", path: "login.ts", symbol: "login" },
          { kind: "file", path: "login.ts" },
        ],
      },
      dir,
    );
    expect(report.state).toBe("unknown");
    expect(report.refs.every((r) => r.status === "unknown")).toBe(true);
  });

  it("degrades hashless refs to the git answer when the file changed", async () => {
    await writeFile(join(dir, "login.ts"), TS_FILE + "// touched\n", "utf8");
    const report = await checkPageDrift(
      frontmatter([
        { kind: "symbol", path: "login.ts", symbol: "login" },
        { kind: "file", path: "login.ts" },
      ]),
      dir,
    );
    expect(report.state).toBe("stale");
    expect(report.refs.every((r) => r.status === "stale")).toBe(true);
  });

  it("treats uncommitted working-tree edits as changes", async () => {
    // No second commit — the edit is unstaged, and must still count.
    const hashes = await capturedHashes(TS_FILE, "login");
    await writeFile(
      join(dir, "login.ts"),
      TS_FILE.replace("> 0", "> 1"),
      "utf8",
    );
    const report = await checkPageDrift(
      frontmatter([
        { kind: "symbol", path: "login.ts", symbol: "login", ...hashes },
      ]),
      dir,
    );
    expect(report.state).toBe("stale");
  });

  it("rolls the page up to the worst reference state", async () => {
    await writeFile(
      join(dir, "login.ts"),
      TS_FILE.replace("export function logout(): void {}\n", "// gone\n"),
      "utf8",
    );
    const hashes = await capturedHashes(TS_FILE, "login");
    const report = await checkPageDrift(
      frontmatter([
        { kind: "symbol", path: "login.ts", symbol: "login", ...hashes }, // fresh
        { kind: "symbol", path: "login.ts", symbol: "logout" }, // broken
      ]),
      dir,
    );
    expect(report.refs[0].status).toBe("fresh");
    expect(report.refs[1].status).toBe("broken");
    expect(report.state).toBe("broken");
  });

  it("reports fresh for a page with no references", async () => {
    const report = await checkPageDrift(frontmatter([]), dir);
    expect(report.state).toBe("fresh");
    expect(report.refs).toHaveLength(0);
  });

  it("reuses the changed-file cache across pages with the same sha", async () => {
    const cache = new Map<string, Set<string> | null>();
    await checkPageDrift(
      frontmatter([{ kind: "file", path: "login.ts" }]),
      dir,
      cache,
    );
    expect(cache.has(sha)).toBe(true);
    // Poison the cache to prove the second check reads it instead of git.
    cache.set(sha, new Set(["login.ts"]));
    const report = await checkPageDrift(
      frontmatter([{ kind: "file", path: "login.ts" }]),
      dir,
      cache,
    );
    expect(report.state).toBe("stale");
  });

  it("memoizes the changed∪untracked union per sha and rebuilds it after replacement", async () => {
    await writeFile(join(dir, "new.ts"), "export const newFile = 1;\n", "utf8");
    const baseGit = createFakeGit({
      changedFiles: [],
      files: ["login.ts"],
      untrackedFiles: ["new.ts"],
    });
    const calls = { changed: 0, listed: 0 };
    const git: GitPort = {
      ...baseGit,
      async changedFilesSince(cwd, baseline) {
        calls.changed++;
        return baseGit.changedFilesSince(cwd, baseline);
      },
      async listFiles(cwd, opts) {
        calls.listed++;
        return baseGit.listFiles(cwd, opts);
      },
    };
    const cache = new Map<string, Set<string> | null>();
    const fm = frontmatter([{ kind: "file", path: "login.ts" }]);

    const fresh = await checkPageDrift(fm, dir, cache, { git });
    expect(fresh.state).toBe("fresh");
    const afterFirst = { ...calls };
    expect(afterFirst).toEqual({ changed: 1, listed: 2 });

    // Same raw set: the per-sha union is reused without another worktree walk.
    const freshAgain = await checkPageDrift(fm, dir, cache, { git });
    expect(freshAgain.state).toBe("fresh");
    expect(calls).toEqual(afterFirst);

    // Replacing the raw changed set invalidates the union provenance. A stale
    // union from the previous raw set would incorrectly report this as fresh.
    cache.set(sha, new Set(["login.ts"]));
    const stale = await checkPageDrift(fm, dir, cache, { git });
    expect(stale.state).toBe("stale");
    expect(calls).toEqual(afterFirst);
  });

  it("injects the SymbolResolver seam — skips it for an unchanged file, runs it on change", async () => {
    let calls = 0;
    const fakeResolver = async () => {
      calls++;
      return { startLine: 1, endLine: 3, text: "x", signature: "x" };
    };
    const ref: Reference[] = [{ kind: "symbol", path: "login.ts", symbol: "login" }];

    // Unchanged file → git optimization skips the resolver entirely.
    const unchanged = await checkPageDrift(frontmatter(ref), dir, undefined, {
      resolver: fakeResolver,
    });
    expect(unchanged.state).toBe("fresh");
    expect(calls).toBe(0);

    // Change the file → the resolver runs; no captured hash ⇒ stale.
    await writeFile(
      join(dir, "login.ts"),
      TS_FILE + "\nexport const extra = 1;\n",
      "utf8",
    );
    const changed = await checkPageDrift(frontmatter(ref), dir, undefined, {
      resolver: fakeResolver,
    });
    expect(calls).toBe(1);
    expect(changed.refs[0].status).toBe("stale");
  });

  it("returns Unknown when the injected resolver fails instead of throwing", async () => {
    const report = await checkPageDrift(
      frontmatter([
        {
          kind: "symbol",
          path: "login.ts",
          symbol: "login",
          body_hash: "captured",
        },
      ]),
      dir,
      undefined,
      {
        resolver: async () => {
          throw new Error("resolver infrastructure unavailable");
        },
      },
    );

    expect(report.state).toBe("unknown");
    expect(report.refs[0].status).toBe("unknown");
  });
});

describe("checkAllPagesDetailed — sweep-wide caches", () => {
  let dir: string;
  let wikiDir: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-sweep-")));
    wikiDir = join(dir, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(dir, "login.ts"), TS_FILE, "utf8");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A GitPort that records which shas it was asked to diff. */
  function countingGit(asked: string[]): GitPort {
    const fake = createFakeGit({ changedFiles: [], files: [] });
    return {
      ...fake,
      async changedFilesSince(cwd, sha) {
        asked.push(sha);
        return fake.changedFilesSince(cwd, sha);
      },
    };
  }

  async function writePage(slug: string, frontmatter: string): Promise<void> {
    await writeFile(
      join(wikiDir, `${slug}.mdx`),
      `---\n${frontmatter}---\n\nBody.\n`,
      "utf8",
    );
  }

  // The pre-warm used to key on `generated_at_sha` while the check looked up
  // `verified_at_sha`, so every Revalidated page missed the cache and spawned
  // its own `git diff` from inside the bounded worker pool.
  it("pre-warms exactly the baseline shas the check looks up", async () => {
    const fm = (slug: string) =>
      `title: ${slug}\ntype: module\ngenerated_at_sha: oldsha\n` +
      `verified_at_sha: newsha\nverified_source_clean: true\n` +
      `references:\n  - kind: file\n    path: login.ts\n`;
    await writePage("page-a", fm("page-a"));
    await writePage("page-b", fm("page-b"));

    const asked: string[] = [];
    await checkAllPagesDetailed({ cwd: dir, wikiDir }, { git: countingGit(asked) });

    expect(asked).toEqual(["newsha"]);
  });

  it("still pre-warms the generation sha when the page was never revalidated", async () => {
    await writePage(
      "page-a",
      `title: page-a\ntype: module\ngenerated_at_sha: oldsha\n` +
        `references:\n  - kind: file\n    path: login.ts\n`,
    );

    const asked: string[] = [];
    await checkAllPagesDetailed({ cwd: dir, wikiDir }, { git: countingGit(asked) });

    expect(asked).toEqual(["oldsha"]);
  });

  it("does not pre-warm git diffs for fully hashed pages", async () => {
    await writePage(
      "page-a",
      `title: page-a\ntype: module\ngenerated_at_sha: oldsha\n` +
        `references:\n  - kind: file\n    path: login.ts\n` +
        `    body_hash: "${contentHash(TS_FILE)}"\n`,
    );

    const asked: string[] = [];
    const rows = await checkAllPagesDetailed({ cwd: dir, wikiDir }, { git: countingGit(asked) });

    expect(rows[0].state).toBe("fresh");
    expect(asked).toEqual([]);
  });
});

describe("checkPageDrift — the sweep's per-file caches", () => {
  let dir: string;
  let sha: string;

  beforeEach(async () => {
    ({ dir, sha } = await makeRepo());
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads each cited file once per sweep, not once per citation", async () => {
    const files: FileCache = new Map();
    const report = await checkPageDrift(
      {
        generated_at_sha: sha,
        type: "module" as const,
        references: [
          { kind: "file", path: "login.ts" },
          { kind: "lines", path: "login.ts", lines: [1, 3] },
          { kind: "symbol", path: "login.ts", symbol: "login" },
        ],
      },
      dir,
      undefined,
      { files },
    );
    expect(report.refs).toHaveLength(3);
    expect([...files.keys()]).toEqual(["login.ts"]);
  });

  // The sweep resolver used to key its parse cache on the whole file source.
  // The path is what makes an O(1) key possible.
  it("hands the resolver the cited path so it can key its parse cache on it", async () => {
    const seen: (string | undefined)[] = [];
    await checkPageDrift(
      {
        generated_at_sha: "deadbeefdeadbeef",
        type: "module" as const,
        references: [
          { kind: "symbol", path: "login.ts", symbol: "login", body_hash: "x" },
        ],
      },
      dir,
      undefined,
      {
        resolver: async (_source, _lang, _symbol, path) => {
          seen.push(path);
          return { startLine: 1, endLine: 3, text: "x", signature: "x" };
        },
      },
    );
    expect(seen).toEqual(["login.ts"]);
  });

  it("checks many independent references concurrently with a fixed ceiling", async () => {
    let active = 0;
    let maxActive = 0;
    const references: Reference[] = Array.from({ length: 40 }, (_, index) => ({
      kind: "symbol",
      path: "login.ts",
      symbol: `symbol-${index}`,
      body_hash: contentHash("x"),
    }));

    const report = await checkPageDrift(
      { generated_at_sha: sha, references, type: "module" as const },
      dir,
      undefined,
      {
        resolver: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 5));
          active -= 1;
          return { startLine: 1, endLine: 1, text: "x", signature: "x" };
        },
      },
    );

    expect(report.refs).toHaveLength(references.length);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(16);
  });
});
