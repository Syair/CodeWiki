import { exec as execCb } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeGit, type GitPort } from "@/lib/git";
import { openEvidencePlacement } from "@/lib/wiki/evidence-placement";
import type { Placement } from "@/lib/wiki/placement-summary";
import { checkPageDrift } from "./check";
import {
  baselineChangedSet,
  driftBaselineSha,
  gitBaselineFor,
  pageEvidenceValues,
  referenceEvidenceValues,
} from "./baseline";
import { contentHash } from "./hash";
import { resolveSymbol } from "./symbol-index";

const exec = promisify(execCb);

/** The fixture repo checked as a reader checks it: through a real placement. */
async function scope(cwd: string) {
  return { cwd, placement: await openEvidencePlacement({ cwd, wikiDir: join(cwd, ".codewiki") }) };
}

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

/**
 * For a case on a real fixture repository: each check opens a real Evidence
 * placement (ADR-0059), about a dozen git spawns, and asks git for its changed
 * and untracked files, which a loaded Windows runner can stretch past vitest's
 * default 5s; the fixture's init and commit, past the default 10s hook timeout.
 */
const GIT_REPO = { timeout: 20_000 };
const GIT_REPO_HOOK_MS = 20_000;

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
describe("checkPageDrift — files git cannot see", GIT_REPO, () => {
  let dir: string;
  let sha: string;

  beforeEach(async () => {
    ({ dir, sha } = await makeRepo());
  }, GIT_REPO_HOOK_MS);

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
      await scope(dir),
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
      await scope(dir),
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
      await scope(dir),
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
      await scope(dir),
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
      await scope(dir),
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
      await scope(dir),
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
      await scope(dir),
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

describe("evidence values and the placed git baseline (ADR-0059)", () => {
  const full = (seed: string) => seed.padEnd(40, "0");
  const onLine = (value: string): Placement => ({ class: "line", full: full(value), line: "local" });
  const ALL_READS = { trees: true, blobs: true };

  it("names a Reference's Evidence commit, then its Location commit", () => {
    const fm = { generated_at_sha: "aaaa111", verified_at_sha: "bbbb222" };
    expect(referenceEvidenceValues(fm, {})).toEqual([{ kind: "evidence", value: "bbbb222" }]);
    expect(referenceEvidenceValues(fm, { located_at: "cccc333" })).toEqual([
      { kind: "evidence", value: "bbbb222" },
      { kind: "location", value: "cccc333" },
    ]);
    expect(referenceEvidenceValues({ generated_at_sha: "aaaa111" }, {})).toEqual([
      { kind: "evidence", value: "aaaa111" },
    ]);
  });

  it("lists a Page's distinct evidence values, anchor first", () => {
    expect(
      pageEvidenceValues({
        generated_at_sha: "aaaa111",
        references: [{ located_at: "cccc333" }, {}, { located_at: "cccc333" }, { located_at: "dddd444" }],
      }),
    ).toEqual(["aaaa111", "cccc333", "dddd444"]);
  });

  it("gates the baseline, which may be generated_at_sha while the anchor is verified_at_sha", () => {
    // A dirty Revalidation: the anchor (and Lag) move to the stamp, while git
    // keeps diffing from generation so dirty evidence is not skipped.
    const fm = { generated_at_sha: "aaaa111", verified_at_sha: "bbbb222", verified_source_clean: false };
    expect(pageEvidenceValues({ ...fm, references: [] })).toEqual(["bbbb222"]);
    expect(driftBaselineSha(fm)).toBe("aaaa111");

    const placed = new Map<string, Placement>([
      ["aaaa111", onLine("aaaa111")],
      ["bbbb222", onLine("bbbb222")],
    ]);
    expect(gitBaselineFor(fm, placed, ALL_READS)).toBe(full("aaaa111"));
    expect(gitBaselineFor({ ...fm, verified_source_clean: true }, placed, ALL_READS)).toBe(full("bbbb222"));
  });

  it("hands git only a sha placed in the clone, and only where trees can be read", () => {
    const fm = { generated_at_sha: "aaaa111" };
    const at = (placement: Placement) => gitBaselineFor(fm, new Map([["aaaa111", placement]]), ALL_READS);

    expect(at({ class: "newer", full: full("aaaa111"), line: "tracking" })).toBe(full("aaaa111"));
    expect(at({ class: "off-line", full: full("aaaa111") })).toBe(full("aaaa111"));
    expect(at({ class: "absent", proof: "in-repo" })).toBeNull();
    expect(at({ class: "absent", proof: "wiki-repository" })).toBeNull();
    expect(at({ class: "shallow" })).toBeNull();
    expect(at({ class: "unknown", cause: "git-failed" })).toBeNull();
    expect(gitBaselineFor(fm, new Map(), ALL_READS)).toBeNull();
    expect(
      gitBaselineFor(fm, new Map([["aaaa111", onLine("aaaa111")]]), { trees: false, blobs: false }),
    ).toBeNull();
  });

  it("answers no evidence for a null baseline without asking git", async () => {
    let asked = 0;
    const fake = createFakeGit({ changedFiles: ["login.ts"], files: ["login.ts"] });
    const git: GitPort = {
      ...fake,
      async changedFilesSince(cwd, since) {
        asked += 1;
        return fake.changedFilesSince(cwd, since);
      },
      async listFiles(cwd, opts) {
        asked += 1;
        return fake.listFiles(cwd, opts);
      },
    };
    expect(await baselineChangedSet(git, "/repo", null, true, new Map())).toEqual({
      changed: null,
      known: null,
    });
    expect(asked).toBe(0);
  });
});
