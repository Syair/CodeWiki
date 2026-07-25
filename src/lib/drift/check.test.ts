import { exec as execCb } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkAllPagesDetailed,
  checkPageDrift,
  driftBaselineSha,
  type FileCache,
} from "./check";
import { contentHash } from "./hash";
import { resolveSymbol } from "./treesitter";
import { createFakeGit, type GitPort } from "@/lib/git";
import type { Reference } from "@/lib/wiki/schema";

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

/** What `git diff --name-only <sha>` actually reports — the blind spot itself. */
async function gitDiffNames(cwd: string, sha: string): Promise<string[]> {
  return (await git(cwd, `diff --name-only ${sha}`)).split("\n").filter(Boolean);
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

  function frontmatter(references: Reference[]) {
    return { generated_at_sha: sha, references };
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
        references: [
          { kind: "symbol", path: "login.ts", symbol: "login", ...hashes },
        ],
      },
      dir,
    );
    expect(report.state).toBe("fresh");
    expect(report.refs[0].reason).toContain("matches the captured hash");
  });

  it("reports unknown for hashless refs with no git baseline", async () => {
    const report = await checkPageDrift(
      {
        generated_at_sha: "deadbeefdeadbeef",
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
});

/**
 * `git diff --name-only <sha>` never lists a path git doesn't track, so the
 * git shortcut called every untracked and every ignored file "unchanged since
 * generation" forever — the ADR-0028 window, where an agent documents code it
 * has written but not committed. These pin both halves of the fix: the hash
 * outranks git, and the changed set knows about untracked files.
 */
describe("checkPageDrift — files git cannot see", () => {
  let dir: string;
  let sha: string;

  beforeEach(async () => {
    ({ dir, sha } = await makeRepo());
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reports stale for a rewritten untracked file, not fresh", async () => {
    await writeFile(join(dir, "new.ts"), TS_FILE, "utf8");
    const hashes = await capturedHashes(TS_FILE, "login");
    // Never `git add`ed — `git diff --name-only <sha>` prints nothing for it.
    expect(await gitDiffNames(dir, sha)).not.toContain("new.ts");

    await writeFile(
      join(dir, "new.ts"),
      TS_FILE.replace("return user.length > 0;", "return TOTALLY_DIFFERENT;"),
      "utf8",
    );
    const report = await checkPageDrift(
      {
        generated_at_sha: sha,
        references: [{ kind: "symbol", path: "new.ts", symbol: "login", ...hashes }],
      },
      dir,
    );
    expect(report.state).toBe("stale");
  });

  it("reports stale for a rewritten gitignored file, not fresh", async () => {
    await mkdir(join(dir, "gen"), { recursive: true });
    await writeFile(join(dir, ".gitignore"), "gen/\n", "utf8");
    await writeFile(join(dir, "gen", "api.ts"), TS_FILE, "utf8");
    const hashes = await capturedHashes(TS_FILE, "login");

    await writeFile(
      join(dir, "gen", "api.ts"),
      TS_FILE.replace("user.length > 0", "false"),
      "utf8",
    );
    const report = await checkPageDrift(
      {
        generated_at_sha: sha,
        references: [
          { kind: "symbol", path: "gen/api.ts", symbol: "login", ...hashes },
        ],
      },
      dir,
    );
    expect(report.state).toBe("stale");
  });

  it("counts an untracked file as changed for a reference with no hash", async () => {
    await writeFile(join(dir, "new.ts"), TS_FILE, "utf8");
    const report = await checkPageDrift(
      {
        generated_at_sha: sha,
        references: [{ kind: "file", path: "new.ts" }],
      },
      dir,
    );
    expect(report.state).toBe("stale");
  });

  it("leaves a tracked, unchanged, hash-less reference fresh", async () => {
    const report = await checkPageDrift(
      { generated_at_sha: sha, references: [{ kind: "file", path: "login.ts" }] },
      dir,
    );
    expect(report.state).toBe("fresh");
  });
});

describe("driftBaselineSha (ADR-0039)", () => {
  it("prefers a committed-clean verified sha", () => {
    expect(
      driftBaselineSha({
        generated_at_sha: "gen",
        verified_at_sha: "ver",
        verified_source_clean: true,
      }),
    ).toBe("ver");
  });

  it("falls back to generation when the verified snapshot was dirty", () => {
    expect(
      driftBaselineSha({
        generated_at_sha: "gen",
        verified_at_sha: "ver",
        verified_source_clean: false,
      }),
    ).toBe("gen");
    expect(
      driftBaselineSha({ generated_at_sha: "gen", verified_at_sha: "ver" }),
    ).toBe("gen");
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
    await checkAllPagesDetailed(dir, wikiDir, { git: countingGit(asked) });

    expect(asked).toEqual(["newsha"]);
  });

  it("still pre-warms the generation sha when the page was never revalidated", async () => {
    await writePage(
      "page-a",
      `title: page-a\ntype: module\ngenerated_at_sha: oldsha\n` +
        `references:\n  - kind: file\n    path: login.ts\n`,
    );

    const asked: string[] = [];
    await checkAllPagesDetailed(dir, wikiDir, { git: countingGit(asked) });

    expect(asked).toEqual(["oldsha"]);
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
});

// rollUpState + the per-status classification rules moved to classify.test.ts
// (COD-45) — they're pure now and need no git fixtures. The cases above keep
// the real-git wiring smokes (the changedCache reuse, the fileChanged
// optimization, uncommitted-edit detection) end-to-end through tree-sitter.
