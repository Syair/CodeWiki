import { exec as execCb } from "node:child_process";
import { mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkAllPagesDetailed,
  checkPageDrift,
  type FileCache,
} from "./check";
import { BASELINE_TIMED_OUT_REASON } from "./classify";
import { contentHash } from "@/lib/code/hash";
import { createFileCache, MAX_CITED_FILE_BYTES } from "@/lib/code/read-source";
import { resolveSymbol } from "@/lib/code/symbol-index";
import { GIT_HISTORY_TIMEOUT_ENV, systemGit, TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import { createFakeGit } from "@/test/fake-git";
import { openEvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { fixedPlacement } from "@/test/fixed-placement";
import type { Placement } from "@/lib/wiki/placement/placement-summary";
import type { Reference } from "@/lib/wiki/page/schema";
import { scratchDir } from "@/test/scratch-dir";

const exec = promisify(execCb);

/**
 * The scope most cases check in: every stored value placed on the trunk line
 * and contained in HEAD, with the full sha equal to the value, which is how a
 * full clone on its trunk reads. Placement itself is pinned in the
 * "Evidence placement" cases below.
 */
const scope = (cwd: string) => ({ cwd, placement: fixedPlacement() });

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

/**
 * For a case on a real fixture repository: a drift check opens an Evidence
 * placement (ADR-0059), about a dozen git spawns, and diffs against its
 * baseline, which a loaded Windows runner can stretch past vitest's default
 * 5s; the fixture's init and commit, past the default 10s hook timeout.
 */
const GIT_REPO = { timeout: 20_000 };
const GIT_REPO_HOOK_MS = 20_000;

/** A fixture repo with login.ts committed, returning the commit sha. */
async function makeRepo(): Promise<{ dir: string; sha: string }> {
  const dir = await scratchDir("codewiki-git-");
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

describe("checkPageDrift", GIT_REPO, () => {
  let dir: string;
  let sha: string;

  beforeEach(async () => {
    ({ dir, sha } = await makeRepo());
  }, GIT_REPO_HOOK_MS);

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
      scope(dir),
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
      scope(dir),
    );
    expect(exactReport.refs[0].status).toBe("fresh");

    const oversized = Buffer.alloc(MAX_CITED_FILE_BYTES + 1, 0x61).toString("utf8");
    await writeFile(join(dir, "login.ts"), oversized, "utf8");
    const oversizedReport = await checkPageDrift(
      frontmatter([
        { kind: "file", path: "login.ts", body_hash: contentHash(oversized) },
      ]),
      scope(dir),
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
      scope(dir),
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
      scope(dir),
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
      scope(dir),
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
    const sibling = await checkPageDrift(frontmatter([reference]), scope(dir));
    expect(sibling.state).toBe("fresh");
    expect(sibling.refs[0].status).toBe("fresh");

    await writeFile(join(dir, "grouped.ts"), TS_GROUPED.replace("first = 1", "first = 100"), "utf8");
    const cited = await checkPageDrift(frontmatter([reference]), scope(dir));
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
    const sibling = await checkPageDrift(frontmatter([reference]), scope(dir));
    expect(sibling.state).toBe("fresh");
    expect(sibling.refs[0].status).toBe("fresh");

    await writeFile(join(dir, "grouped.go"), GO_GROUPED.replace("First = 1", "First = 100"), "utf8");
    const cited = await checkPageDrift(frontmatter([reference]), scope(dir));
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
      scope(dir),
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
      scope(dir),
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
      scope(dir),
    );
    expect(control.state).toBe("fresh");
    expect(control.refs[0].status).toBe("fresh");
  });

  it("reports broken when the file is gone", async () => {
    await unlink(join(dir, "login.ts"));
    const report = await checkPageDrift(
      frontmatter([{ kind: "file", path: "login.ts" }]),
      scope(dir),
    );
    expect(report.state).toBe("broken");
    expect(report.refs[0].reason).toBe("File no longer exists.");
  });

  it("reports broken for paths escaping the project root", async () => {
    const report = await checkPageDrift(
      frontmatter([{ kind: "file", path: "../outside.ts" }]),
      scope(dir),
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
      scope(dir),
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
      scope(dir),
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
      scope(dir),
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
      scope(dir),
    );
    expect(report.state).toBe("unknown");
    expect(report.refs.every((r) => r.status === "unknown")).toBe(true);
  });

  it("words a baseline diff that timed out as a timeout, not as a missing baseline", async () => {
    const git: GitPort = {
      ...systemGit,
      async changedFilesSince() {
        return { ok: false, cause: "git-timed-out" };
      },
    };
    const report = await checkPageDrift(
      frontmatter([
        { kind: "symbol", path: "login.ts", symbol: "login" },
        { kind: "file", path: "login.ts" },
        { kind: "lines", path: "login.ts", lines: [1, 3] },
      ]),
      scope(dir),
      { git },
    );
    expect(report.state).toBe("unknown");
    expect(report.refs.map((r) => [r.status, r.reason])).toEqual([
      ["unknown", BASELINE_TIMED_OUT_REASON],
      ["unknown", BASELINE_TIMED_OUT_REASON],
      ["unknown", BASELINE_TIMED_OUT_REASON],
    ]);
    expect(BASELINE_TIMED_OUT_REASON).toContain(GIT_HISTORY_TIMEOUT_ENV);
  });

  it("degrades hashless refs to the git answer when the file changed", async () => {
    await writeFile(join(dir, "login.ts"), TS_FILE + "// touched\n", "utf8");
    const report = await checkPageDrift(
      frontmatter([
        { kind: "symbol", path: "login.ts", symbol: "login" },
        { kind: "file", path: "login.ts" },
      ]),
      scope(dir),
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
      scope(dir),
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
      scope(dir),
    );
    expect(report.refs[0].status).toBe("fresh");
    expect(report.refs[1].status).toBe("broken");
    expect(report.state).toBe("broken");
  });

  it("reports fresh for a page with no references", async () => {
    const report = await checkPageDrift(frontmatter([]), scope(dir));
    expect(report.state).toBe("fresh");
    expect(report.refs).toHaveLength(0);
  });

  it("reuses the changed-file cache across pages with the same sha", async () => {
    const cache = new Map<string, Set<string> | null>();
    await checkPageDrift(
      frontmatter([{ kind: "file", path: "login.ts" }]),
      scope(dir),
      { changedCache: cache },
    );
    expect(cache.has(sha)).toBe(true);
    // Poison the cache to prove the second check reads it instead of git.
    cache.set(sha, new Set(["login.ts"]));
    const report = await checkPageDrift(
      frontmatter([{ kind: "file", path: "login.ts" }]),
      scope(dir),
      { changedCache: cache },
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

    const fresh = await checkPageDrift(fm, scope(dir), { changedCache: cache, git });
    expect(fresh.state).toBe("fresh");
    const afterFirst = { ...calls };
    expect(afterFirst.changed).toBeGreaterThan(0);

    // Same raw set: the per-sha union is reused without another worktree walk.
    const freshAgain = await checkPageDrift(fm, scope(dir), { changedCache: cache, git });
    expect(freshAgain.state).toBe("fresh");
    expect(calls).toEqual(afterFirst);

    // Replacing the raw changed set invalidates the union provenance. A stale
    // union from the previous raw set would incorrectly report this as fresh.
    cache.set(sha, new Set(["login.ts"]));
    const stale = await checkPageDrift(fm, scope(dir), { changedCache: cache, git });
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
    const unchanged = await checkPageDrift(frontmatter(ref), scope(dir), {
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
    const changed = await checkPageDrift(frontmatter(ref), scope(dir), {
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
      scope(dir),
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
    dir = await scratchDir("codewiki-sweep-");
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
      `title: ${slug}\ntype: module\ngenerated_at_sha: aaaa111\n` +
      `verified_at_sha: bbbb222\nverified_source_clean: true\n` +
      `references:\n  - kind: file\n    path: login.ts\n`;
    await writePage("page-a", fm("page-a"));
    await writePage("page-b", fm("page-b"));

    const asked: string[] = [];
    await checkAllPagesDetailed({ cwd: dir, wikiDir }, fixedPlacement(), { git: countingGit(asked) });

    expect(asked).toEqual(["bbbb222"]);
  });

  it("still pre-warms the generation sha when the page was never revalidated", async () => {
    await writePage(
      "page-a",
      `title: page-a\ntype: module\ngenerated_at_sha: aaaa111\n` +
        `references:\n  - kind: file\n    path: login.ts\n`,
    );

    const asked: string[] = [];
    await checkAllPagesDetailed({ cwd: dir, wikiDir }, fixedPlacement(), { git: countingGit(asked) });

    expect(asked).toEqual(["aaaa111"]);
  });

  it("does not pre-warm git diffs for fully hashed pages", async () => {
    await writePage(
      "page-a",
      `title: page-a\ntype: module\ngenerated_at_sha: aaaa111\n` +
        `references:\n  - kind: file\n    path: login.ts\n` +
        `    body_hash: "${contentHash(TS_FILE)}"\n`,
    );

    const asked: string[] = [];
    const rows = await checkAllPagesDetailed({ cwd: dir, wikiDir }, fixedPlacement(), { git: countingGit(asked) });

    expect(rows[0].state).toBe("fresh");
    expect(asked).toEqual([]);
  });

  // ADR-0059: the pre-warm and the check share one key, the full sha
  // placement found, so the pre-warm must skip exactly what the check skips.
  it("pre-warms only the baselines placement lets reach git, by their full sha", async () => {
    const hashless = `references:\n  - kind: file\n    path: login.ts\n`;
    await writePage("on-line", `title: on-line\ntype: module\ngenerated_at_sha: aaaa111\n${hashless}`);
    await writePage("absent", `title: absent\ntype: module\ngenerated_at_sha: dddd444\n${hashless}`);
    await writePage("behind", `title: behind\ntype: module\ngenerated_at_sha: eeee555\n${hashless}`);
    const placement = fixedPlacement((value): Placement => {
      if (value === "aaaa111") return { class: "line", full: `aaaa111${"0".repeat(33)}`, line: "local" };
      if (value === "dddd444") return { class: "absent", proof: "wiki-repository" };
      return { class: "newer", full: `eeee555${"0".repeat(33)}`, line: "tracking" };
    });

    const asked: string[] = [];
    const rows = await checkAllPagesDetailed({ cwd: dir, wikiDir }, placement, {
      git: countingGit(asked),
    });

    expect(asked).toEqual([`aaaa111${"0".repeat(33)}`]);
    const bySlug = new Map(rows.map((row) => [row.slug, row]));
    expect(bySlug.get("behind")?.refs[0].notCompared?.cause).toBe("checkout-behind");
    expect(bySlug.get("behind")?.placement.newer).toEqual(["eeee555"]);
    // An absent baseline is compared, with no git answer to compare by.
    expect(bySlug.get("absent")?.refs[0]).toMatchObject({ status: "unknown" });
    expect(bySlug.get("absent")?.refs[0].notCompared).toBeUndefined();
  });

  it("asks git for no baseline where the clone cannot read historical trees", async () => {
    await writePage(
      "page-a",
      `title: page-a\ntype: module\ngenerated_at_sha: aaaa111\n` +
        `references:\n  - kind: file\n    path: login.ts\n`,
    );
    const treeless = fixedPlacement(undefined, { history: { trees: false, blobs: false } });

    const asked: string[] = [];
    const rows = await checkAllPagesDetailed({ cwd: dir, wikiDir }, treeless, {
      git: countingGit(asked),
    });

    expect(asked).toEqual([]);
    expect(rows[0].refs[0].status).toBe("unknown");
  });
});

describe("checkPageDrift — Evidence placement (ADR-0059)", GIT_REPO, () => {
  let dir: string;
  let sha: string;

  beforeEach(async () => {
    ({ dir, sha } = await makeRepo());
  }, GIT_REPO_HOOK_MS);

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  const NEWER = "c0ffee1";
  const NEWER_FULL = `${NEWER}${"f".repeat(33)}`;

  /** Every value on the local line unless named; `NEWER` newer than HEAD. */
  function placing(classes: Record<string, Placement> = {}) {
    return fixedPlacement(
      (value): Placement =>
        value === NEWER
          ? { class: "newer", full: NEWER_FULL, line: "tracking" }
          : (classes[value] ?? { class: "line", full: value, line: "local" }),
    );
  }

  /** Spies on every read a comparison would make. */
  function instrumented() {
    const calls = { diff: 0, list: 0, resolve: 0 };
    const asked: string[] = [];
    const fake = createFakeGit({ changedFiles: ["login.ts"], files: ["login.ts"] });
    const git: GitPort = {
      ...fake,
      async changedFilesSince(cwd, since) {
        calls.diff += 1;
        asked.push(since);
        return fake.changedFilesSince(cwd, since);
      },
      async listFiles(cwd, opts) {
        calls.list += 1;
        return fake.listFiles(cwd, opts);
      },
    };
    const resolver = async () => {
      calls.resolve += 1;
      return { startLine: 1, endLine: 3, text: "x", signature: "x" };
    };
    const files: FileCache = createFileCache();
    return { calls, asked, git, resolver, files };
  }

  it("compares nothing when the Page anchor is newer than HEAD: no read, no parse, no git", async () => {
    const spy = instrumented();
    const report = await checkPageDrift(
      {
        generated_at_sha: NEWER,
        type: "module" as const,
        references: [
          { kind: "symbol", path: "login.ts", symbol: "login" },
          { kind: "file", path: "login.ts", body_hash: "captured" },
          // Would read Broken if compared: the file does not exist here.
          { kind: "lines", path: "added-later.ts", lines: [1, 2] },
        ],
      },
      { cwd: dir, placement: placing() },
      { git: spy.git, resolver: spy.resolver, files: spy.files },
    );

    expect(report.state).toBe("unknown");
    for (const ref of report.refs) {
      expect(ref.status).toBe("unknown");
      expect(ref.notCompared).toEqual({ cause: "checkout-behind", value: "evidence", commit: NEWER });
      expect(ref.reason).toBe(
        `Not compared: this Reference's Evidence commit ${NEWER} is newer than this checkout.`,
      );
    }
    expect(spy.files.size).toBe(0);
    expect(spy.calls).toEqual({ diff: 0, list: 0, resolve: 0 });
    expect(report.placement).toEqual({ trunk: null, newer: [NEWER], shallow: [], missing: [], incomplete: false, codeRootUnverifiable: false, wrongRepository: false });
  });

  it("leaves only the Reference whose Location commit is newer uncompared", async () => {
    const login = await capturedHashes(TS_FILE, "login");
    const logout = await capturedHashes(TS_FILE, "logout");
    await writeFile(join(dir, "login.ts"), TS_FILE.replace("export function logout(): void {}\n", ""), "utf8");

    const report = await checkPageDrift(
      {
        generated_at_sha: sha,
        type: "module" as const,
        references: [
          { kind: "symbol", path: "login.ts", symbol: "login", ...login, located_at: NEWER },
          { kind: "symbol", path: "login.ts", symbol: "login", ...login },
          { kind: "symbol", path: "login.ts", symbol: "logout", ...logout },
        ],
      },
      { cwd: dir, placement: placing() },
    );

    expect(report.refs.map((ref) => ref.status)).toEqual(["unknown", "fresh", "broken"]);
    expect(report.refs[0].notCompared).toEqual({
      cause: "checkout-behind",
      value: "location",
      commit: NEWER,
    });
    expect(report.refs[0].reason).toContain("Location commit");
    expect(report.refs[1].notCompared).toBeUndefined();
    // Broken is computed over every Reference the checkout can compare.
    expect(report.state).toBe("broken");
  });

  it("never hands git a baseline placement did not find in the clone", async () => {
    const spy = instrumented();
    const absent = "abcdef1";
    const report = await checkPageDrift(
      {
        generated_at_sha: absent,
        type: "module" as const,
        references: [{ kind: "file", path: "login.ts" }],
      },
      { cwd: dir, placement: placing({ [absent]: { class: "absent", proof: "wiki-repository" } }) },
      { git: spy.git },
    );

    expect(spy.calls.diff).toBe(0);
    expect(spy.asked).toEqual([]);
    // Absent is not newer: the Reference is compared, and git had no answer.
    expect(report.refs[0].status).toBe("unknown");
    expect(report.refs[0].notCompared).toBeUndefined();
    // Summarised as missing all the same: the fetch-then-confirm remedy's input.
    expect(report.placement).toEqual({ trunk: null, newer: [], shallow: [], missing: [absent], incomplete: false, codeRootUnverifiable: false, wrongRepository: false });
  });

  it("diffs against the full sha placement found, never the stored abbreviation", async () => {
    const spy = instrumented();
    const short = sha.slice(0, 7);
    const report = await checkPageDrift(
      { generated_at_sha: short, type: "module" as const, references: [{ kind: "file", path: "login.ts" }] },
      { cwd: dir, placement: placing({ [short]: { class: "off-line", full: sha } }) },
      { git: spy.git },
    );

    expect(spy.asked).toEqual([sha]);
    expect(report.refs[0].status).toBe("stale");
  });

  // A real placement: a dozen git spawns and a reachability walk, which a
  // loaded Windows runner can stretch past vitest's default 5s.
  it("still diffs a hashless Reference in a clone with no resolvable trunk", { timeout: 20_000 }, async () => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
    // Neither main nor master, and no origin/HEAD: no Trunk basis at all.
    await git(dir, "branch -m trunk-x");
    const asked: string[] = [];
    const counting: GitPort = {
      ...systemGit,
      async changedFilesSince(cwd, since) {
        asked.push(since);
        return systemGit.changedFilesSince(cwd, since);
      },
    };
    const placement = await openEvidencePlacement(
      { cwd: dir, wikiDir: join(dir, ".codewiki") },
      { git: counting },
    );
    expect(placement.facts.basis).toBeNull();
    expect(placement.facts.configError).not.toBeNull();

    await writeFile(join(dir, "login.ts"), `${TS_FILE}// touched\n`, "utf8");
    const report = await checkPageDrift(
      frontmatter([{ kind: "file", path: "login.ts" }]),
      { cwd: dir, placement },
      { git: counting },
    );

    expect(asked).toEqual([sha]);
    expect(report.refs[0].status).toBe("stale");
    expect(report.placement.incomplete).toBe(false);
  });

  it("compares every Reference when git cannot place a value, and marks the Page unplaced", async () => {
    const spy = instrumented();
    const hashes = await capturedHashes(TS_FILE, "login");
    const failed = fixedPlacement(() => ({ class: "unknown", cause: "git-failed" }));
    const report = await checkPageDrift(
      frontmatter([
        { kind: "symbol", path: "login.ts", symbol: "login", ...hashes },
        { kind: "file", path: "login.ts" },
      ]),
      { cwd: dir, placement: failed },
      { git: spy.git },
    );

    // Compared: the hash decides. Only a hashless Reference loses git, which
    // must not be handed a sha nobody placed.
    expect(report.refs.map((ref) => ref.status)).toEqual(["fresh", "unknown"]);
    expect(report.refs.every((ref) => ref.notCompared === undefined)).toBe(true);
    expect(spy.calls.diff).toBe(0);
    expect(report.placement.incomplete).toBe(true);
    expect(report.placement.newer).toEqual([]);
  });

  function frontmatter(references: Reference[]) {
    return { generated_at_sha: sha, references, type: "module" as const };
  }
});

describe("checkPageDrift — the sweep's per-file caches", GIT_REPO, () => {
  let dir: string;
  let sha: string;

  beforeEach(async () => {
    ({ dir, sha } = await makeRepo());
  }, GIT_REPO_HOOK_MS);

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads each cited file once per sweep, not once per citation", async () => {
    const files: FileCache = createFileCache();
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
      scope(dir),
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
      scope(dir),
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
      scope(dir),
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
