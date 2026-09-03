import { exec as execCb } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkPageDrift } from "./check";
import { driftBaselineSha } from "./baseline";
import { contentHash } from "./hash";
import { resolveSymbol } from "./symbol-index";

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
        type: "module" as const,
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
        type: "module" as const,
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
        type: "module" as const,
        references: [{ kind: "file", path: "new.ts" }],
      },
      dir,
    );
    expect(report.state).toBe("stale");
  });

  it("keeps hashless tracked file, lines, and symbol references fresh", async () => {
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
    );
    expect(report.state).toBe("fresh");
    expect(report.refs.map((ref) => ref.status)).toEqual([
      "fresh",
      "fresh",
      "fresh",
    ]);
  });

  it("marks hashless visible-untracked file, lines, and symbol references stale", async () => {
    await writeFile(join(dir, "new.ts"), TS_FILE, "utf8");
    const report = await checkPageDrift(
      {
        generated_at_sha: sha,
        type: "module" as const,
        references: [
          { kind: "file", path: "new.ts" },
          { kind: "lines", path: "new.ts", lines: [1, 3] },
          { kind: "symbol", path: "new.ts", symbol: "login" },
        ],
      },
      dir,
    );
    expect(report.state).toBe("stale");
    expect(report.refs.map((ref) => ref.status)).toEqual([
      "stale",
      "stale",
      "stale",
    ]);
  });

  it("marks hashless ignored file, lines, and symbol references unknown", async () => {
    await mkdir(join(dir, "gen"), { recursive: true });
    await writeFile(join(dir, ".gitignore"), "gen/\n", "utf8");
    await writeFile(join(dir, "gen", "api.ts"), TS_FILE, "utf8");
    const report = await checkPageDrift(
      {
        generated_at_sha: sha,
        type: "module" as const,
        references: [
          { kind: "file", path: "gen/api.ts" },
          { kind: "lines", path: "gen/api.ts", lines: [1, 3] },
          { kind: "symbol", path: "gen/api.ts", symbol: "login" },
        ],
      },
      dir,
    );
    expect(report.state).toBe("unknown");
    expect(report.refs.map((ref) => ref.status)).toEqual([
      "unknown",
      "unknown",
      "unknown",
    ]);
  });

  it("leaves a tracked, unchanged, hash-less reference fresh", async () => {
    const report = await checkPageDrift(
      {
        generated_at_sha: sha,
        type: "module" as const,
        references: [{ kind: "file", path: "login.ts" }],
      },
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
