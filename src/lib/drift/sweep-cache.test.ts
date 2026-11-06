import { exec as execCb } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkAllPagesDetailedCached, type SweepOptions } from "./check";
import { _clearSweepCache } from "./sweep-cache";
import { contentHash } from "@/lib/code/hash";
import { resolveSymbol } from "@/lib/code/symbol-index";
import { systemGit, TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import { GIT_FAILED } from "@/lib/git-internal";
import { createFakeGit } from "@/test/fake-git";
import {
  fixedPlacement,
  openEvidencePlacement,
  type CloneFacts,
  type EvidencePlacement,
} from "@/lib/wiki/placement/evidence-placement";
import type { Placement } from "@/lib/wiki/placement/placement-summary";
import { scratchDir } from "@/test/scratch-dir";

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

/** A fixture repo on `main` with login.ts committed, returning the commit sha. */
async function makeRepo(): Promise<{ dir: string; sha: string }> {
  const dir = await scratchDir("codewiki-git-");
  await git(dir, "init -q -b main");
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

/** A placement counting its `place` calls: one per sweep that actually ran. */
function countingPlacement(inner: EvidencePlacement): EvidencePlacement & { places: number } {
  const counted = {
    places: 0,
    get facts() {
      return inner.facts;
    },
    get cost() {
      return inner.cost;
    },
    place(values: readonly string[], opts?: { against?: string }) {
      counted.places += 1;
      return inner.place(values, opts);
    },
    membership: (full: string) => inner.membership(full),
    basisPositions: (fulls: readonly string[]) => inner.basisPositions(fulls),
  };
  return counted;
}

// Every sweep here opens an Evidence placement on a real repository (ADR-0059),
// about a dozen git spawns, and the placement cases sweep three or four times
// over: 1.5-3s alone, which a loaded Windows runner can stretch past vitest's
// default 5s on spawn latency alone.
describe("checkAllPagesDetailedCached", { timeout: 20_000 }, () => {
  let dir: string;
  let sha: string;
  let wikiDir: string;

  // The fixture's init and commit, which the same runner can stretch past
  // vitest's default 10s hook timeout.
  beforeEach(async () => {
    _clearSweepCache();
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
    ({ dir, sha } = await makeRepo());
    wikiDir = join(dir, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
  }, 20_000);

  afterEach(async () => {
    _clearSweepCache();
    vi.unstubAllEnvs();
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

  /**
   * One request's sweep, the way `sweepDrift` makes it: a placement opened on
   * the target for this call alone, unless the test fixes one.
   */
  async function sweep(opts: SweepOptions = {}, placement?: EvidencePlacement) {
    const target = { cwd: dir, wikiDir };
    return checkAllPagesDetailedCached(
      target,
      placement ?? (await openEvidencePlacement(target, opts.git ? { git: opts.git } : {})),
      opts,
    );
  }

  /**
   * A placement that asks git nothing and still yields a cache key: every
   * value on the line, HEAD at the fixture commit. For the fake-git cases, so
   * a refusal to cache is the one under test and not a missing key.
   */
  function cacheable(
    facts: Partial<CloneFacts> = {},
    classify?: (value: string) => Placement,
  ): EvidencePlacement {
    return fixedPlacement(classify, { cwd: dir, commonDir: join(dir, ".git"), head: sha, ...facts });
  }

  async function writePage(slug: string, refPath: string, anchor = sha): Promise<void> {
    await writeFile(
      join(wikiDir, `${slug}.mdx`),
      `---\ntitle: ${slug}\ntype: module\ngenerated_at_sha: ${anchor}\n` +
        `references:\n  - kind: file\n    path: ${refPath}\n---\n\nBody.\n`,
      "utf8",
    );
  }

  it("serves the cached sweep when neither repo nor wiki changed", async () => {
    await writePage("page-a", "login.ts");
    const asked: string[] = [];
    const git = countingSystemGit(asked);

    const first = await sweep({ git });
    expect(asked).not.toHaveLength(0);

    asked.length = 0;
    const second = await sweep({ git });
    expect(asked).toHaveLength(0);
    expect(second).toBe(first);
  });

  it("re-sweeps when a wiki page changes", async () => {
    await writePage("page-a", "login.ts");
    const asked: string[] = [];
    const git = countingSystemGit(asked);

    await sweep({ git });
    await writePage("page-b", "login.ts");

    asked.length = 0;
    const second = await sweep({ git });
    expect(asked).not.toHaveLength(0);
    expect(second.map((p) => p.slug)).toEqual(["page-a", "page-b"]);
  });

  it("re-sweeps when a source file changes", async () => {
    await writePage("page-a", "login.ts");
    const asked: string[] = [];
    const git = countingSystemGit(asked);

    const first = await sweep({ git });
    expect(first[0].state).toBe("fresh");

    // Dirty the cited file: the repository content key must move.
    await writeFile(join(dir, "login.ts"), TS_FILE + "\nexport const x = 1;\n", "utf8");
    asked.length = 0;
    const second = await sweep({ git });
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

    const first = await sweep();
    expect(first[0].state).toBe("fresh");

    await writeFile(
      join(dir, "gen", "api.ts"),
      TS_FILE.replace("user.length > 0", "user.trim().length > 0"),
      "utf8",
    );
    const second = await sweep();
    expect(second[0].state).toBe("stale");
  });

  it("shares one in-flight sweep across concurrent callers", async () => {
    await writePage("page-a", "login.ts");
    const asked: string[] = [];
    const git = countingSystemGit(asked);
    const placement = await openEvidencePlacement({ cwd: dir, wikiDir }, { git });

    const [first, second] = await Promise.all([sweep({ git }, placement), sweep({ git }, placement)]);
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
        return { ok: false as const, cause: "git-failed" as const };
      },
    };

    const first = await sweep({ git }, cacheable());
    expect(first[0].state).toBe("unknown");
    const second = await sweep({ git }, cacheable());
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

    const first = await sweep({ resolver });
    expect(first[0].state).toBe("unknown");
    expect(first[0].refs[0].status).toBe("unknown");

    const second = await sweep({ resolver });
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

    const first = await sweep({ resolver });
    expect(first[0].refs.map((ref) => ref.status)).toEqual(["broken", "unknown"]);
    const second = await sweep({ resolver });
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

    const first = await sweep({ git });
    expect(first[0].state).toBe("unknown");
    expect(first[0].refs).toEqual([]);
    // Empty for want of evidence, not because the Page cites nothing.
    expect(first[0].unreadable).toBe(true);

    asked.length = 0;
    await sweep({ git });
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
        return { ok: true as const, value: new Set<string>() };
      },
    };

    const a = sweep({ git }, cacheable());
    await firstEntry; // A is inside its sweep; its stamps are already taken.
    await writeFile(
      join(dir, "gen", "api.ts"),
      `${TS_FILE}\nexport const extra = 1;\n`,
      "utf8",
    );
    const b = sweep({ git }, cacheable());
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
        return listCalls <= 2 ? fake.listFiles(c, opts) : GIT_FAILED;
      },
      async changedFilesSince(_c, since) {
        asked.push(since);
        return { ok: true as const, value: new Set<string>() };
      },
    };

    await sweep({ git }, cacheable());
    listCalls = 0;
    asked.length = 0;
    await sweep({ git }, cacheable());

    expect(asked).not.toHaveLength(0);
  });

  it("never caches when git cannot provide an identity", async () => {
    await writePage("page-a", "login.ts");
    const asked: string[] = [];
    const fake = createFakeGit({ changedFiles: [], files: [] });
    const git: GitPort = {
      ...fake,
      async headSha() {
        return GIT_FAILED;
      },
      async changedFilesSince(cwd, since) {
        asked.push(since);
        return fake.changedFilesSince(cwd, since);
      },
    };

    await sweep({ git }, cacheable());
    await sweep({ git }, cacheable());
    expect(asked).toEqual([sha, sha]);
  });

  describe("keyed on the request's Evidence placement (ADR-0059)", () => {
    it("re-sweeps when a fetch moves the Tracking ref past HEAD, and reads Checkout behind", async () => {
      // c2 exists only on a branch, then arrives on origin/main by a fetch;
      // HEAD and every source byte stay where they were.
      await git(dir, "checkout -q -b feature");
      await writeFile(join(dir, "later.ts"), "export const later = 1;\n", "utf8");
      await git(dir, "add later.ts");
      await git(dir, 'commit -q -m "later"');
      const c2 = await git(dir, "rev-parse HEAD");
      await git(dir, "checkout -q main");
      await writeFile(
        join(wikiDir, "page-a.mdx"),
        `---\ntitle: page-a\ntype: module\ngenerated_at_sha: ${c2}\n` +
          `references:\n  - kind: file\n    path: login.ts\n    body_hash: "${contentHash(TS_FILE)}"\n---\n\nBody.\n`,
        "utf8",
      );

      const before = await sweep();
      expect(before[0].state).toBe("fresh");
      expect(await sweep()).toBe(before);

      await git(dir, `update-ref refs/remotes/origin/main ${c2}`);
      expect(await git(dir, "rev-parse HEAD")).toBe(sha);
      const after = await sweep();

      expect(after).not.toBe(before);
      expect(after[0].state).toBe("unknown");
      expect(after[0].refs[0].notCompared).toEqual({
        cause: "checkout-behind",
        value: "evidence",
        commit: c2,
      });
      expect(after[0].placement).toMatchObject({ trunk: "main", newer: [c2] });
    });

    it("re-sweeps when the local trunk moves under a detached HEAD", async () => {
      await writePage("page-a", "login.ts");
      await writeFile(join(dir, "other.ts"), "export const other = 1;\n", "utf8");
      await git(dir, "add other.ts");
      await git(dir, 'commit -q -m "other"');
      const c2 = await git(dir, "rev-parse HEAD");
      await git(dir, `checkout -q --detach ${sha}`);
      await git(dir, `update-ref refs/heads/main ${sha}`);
      const asked: string[] = [];
      const counting = countingSystemGit(asked);

      await sweep({ git: counting });
      expect(asked).toEqual([sha]);
      asked.length = 0;
      await sweep({ git: counting });
      expect(asked).toEqual([]);

      await git(dir, `update-ref refs/heads/main ${c2}`);
      await sweep({ git: counting });
      expect(asked).toEqual([sha]);
    });

    it("re-sweeps when the shallow digest changes with every tip unmoved", async () => {
      await writePage("page-a", "login.ts");
      const first = countingPlacement(cacheable({ shallowKey: "full" }));
      const same = countingPlacement(cacheable({ shallowKey: "full" }));
      const deepened = countingPlacement(cacheable({ shallow: true, shallowKey: "shallow:0123" }));

      const rows = await sweep({}, first);
      expect(await sweep({}, same)).toBe(rows);
      await sweep({}, deepened);

      expect([first.places, same.places, deepened.places]).toEqual([1, 0, 1]);
    });

    it("serves without caching when the placement facts give no key", async () => {
      await writePage("page-a", "login.ts");
      // No common dir and no HEAD: the facts cannot name what they describe.
      const first = countingPlacement(fixedPlacement());
      const second = countingPlacement(fixedPlacement());

      const rows = await sweep({}, first);
      expect(await sweep({}, second)).not.toBe(rows);
      expect([first.places, second.places]).toEqual([1, 1]);
    });

    it("never caches a sweep in which git could not place a value", async () => {
      await writePage("page-a", "login.ts");
      const failing = () =>
        countingPlacement(cacheable({}, () => ({ class: "unknown", cause: "git-timed-out" })));
      const first = failing();
      const second = failing();

      const rows = await sweep({}, first);
      // Compared all the same: the hashless Reference just has no baseline.
      expect(rows[0].refs[0].notCompared).toBeUndefined();
      expect(rows[0].placement.incomplete).toBe(true);
      await sweep({}, second);
      expect([first.places, second.places]).toEqual([1, 1]);
    });

    describe("a wiki repository's code.root (ADR-0059:27)", () => {
      const shape = { kind: "wiki-repository", why: "outside-work-tree" } as const;
      const root = "a".repeat(40);
      const codeRootOf = (codeRoot: CloneFacts["codeRoot"]) =>
        countingPlacement(cacheable({ shape, codeRoot }));

      it("re-sweeps once code.root is recorded, and again when it changes", async () => {
        await writePage("page-a", "login.ts");
        const unrecorded = codeRootOf({ state: "not-recorded", candidate: root });
        const again = codeRootOf({ state: "not-recorded", candidate: root });
        const recorded = codeRootOf({ state: "verified", value: root });
        const recordedAgain = codeRootOf({ state: "verified", value: root });
        const changed = codeRootOf({ state: "verified", value: "b".repeat(40) });

        const rows = await sweep({}, unrecorded);
        expect(await sweep({}, again)).toBe(rows);
        const verified = await sweep({}, recorded);
        expect(verified).not.toBe(rows);
        expect(await sweep({}, recordedAgain)).toBe(verified);
        await sweep({}, changed);

        expect(
          [unrecorded, again, recorded, recordedAgain, changed].map((placement) => placement.places),
        ).toEqual([1, 0, 1, 0, 1]);
      });

      it("re-sweeps into a clone-wide fetch-full-history when a shallow clone cannot verify it", async () => {
        await writePage("page-a", "login.ts");
        const full = codeRootOf({ state: "verified", value: root });
        const shallow = codeRootOf({ state: "unverifiable-shallow", value: root });

        const before = await sweep({}, full);
        expect(before[0].placement.codeRootUnverifiable).toBe(false);
        const after = await sweep({}, shallow);
        expect(after[0].placement.codeRootUnverifiable).toBe(true);
        expect([full.places, shallow.places]).toEqual([1, 1]);
      });

      it("serves an unchecked code.root without caching it", async () => {
        await writePage("page-a", "login.ts");
        const first = codeRootOf({ state: "unchecked", cause: "git-timed-out" });
        const second = codeRootOf({ state: "unchecked", cause: "git-timed-out" });

        const rows = await sweep({}, first);
        expect(await sweep({}, second)).not.toBe(rows);
        expect([first.places, second.places]).toEqual([1, 1]);
      });
    });

    it("re-reads every ref's tip on a hit that depended on the reachable set", async () => {
      // An anchor reachable only through a branch: off both lines, so
      // placement walks everything reachable to find it.
      await git(dir, "checkout -q -b feature");
      await writeFile(join(dir, "side.ts"), "export const side = 1;\n", "utf8");
      await git(dir, "add side.ts");
      await git(dir, 'commit -q -m "side"');
      const side = await git(dir, "rev-parse HEAD");
      await git(dir, "checkout -q main");
      await writePage("page-a", "login.ts", side);

      const digests: number[] = [];
      let reads = 0;
      const counting: GitPort = {
        ...systemGit,
        async refsDigest(cwd) {
          reads += 1;
          return systemGit.refsDigest(cwd);
        },
      };
      const open = () => openEvidencePlacement({ cwd: dir, wikiDir }, { git: counting });

      const firstPlacement = await open();
      const rows = await sweep({ git: counting }, firstPlacement);
      expect(firstPlacement.cost.reachabilityWalks).toBe(1);
      expect(rows[0].placement.newer).toEqual([]);
      digests.push(reads);

      // Nothing moved: served, after one re-read of the refs.
      expect(await sweep({ git: counting }, await open())).toBe(rows);
      digests.push(reads);

      // A new branch moves no key field, but it could make an absent value
      // reachable: the refs digest must catch it.
      await git(dir, "branch extra");
      const third = await sweep({ git: counting }, await open());
      expect(third).not.toBe(rows);
      expect(digests).toEqual([1, 2]);
    });

    it("keeps no refs digest when placement never walked the reachable set", async () => {
      await writePage("page-a", "login.ts");
      let reads = 0;
      const counting: GitPort = {
        ...systemGit,
        async refsDigest(cwd) {
          reads += 1;
          return systemGit.refsDigest(cwd);
        },
      };

      const rows = await sweep({ git: counting });
      expect(reads).toBe(1);
      await git(dir, "branch extra");
      // Every value was on a line: no ref outside the key can move the rows.
      expect(await sweep({ git: counting })).toBe(rows);
      expect(reads).toBe(1);
    });

    it("re-sweeps when a checkout leaves an absent anchor named in HEAD's reflog", async () => {
      // A commit no ref or reflog names: absent, so the hashless Reference
      // has no baseline and reads Unknown.
      const loose = await git(dir, `commit-tree "${sha}^{tree}" -p ${sha} -m loose`);
      await writePage("page-a", "login.ts", loose);
      const first = await sweep();
      expect(first[0].refs[0].status).toBe("unknown");
      expect(await sweep()).toBe(first);

      // HEAD goes there and back: no ref moves, HEAD and the tree are where
      // they were, and HEAD's reflog now makes the anchor reachable.
      await git(dir, `checkout -q --detach ${loose}`);
      await git(dir, "checkout -q main");
      const second = await sweep();

      expect(second).not.toBe(first);
      expect(second[0].refs[0].status).toBe("fresh");
    });

    describe("a caller joining a running sweep that walked the reachable set", () => {
      /** `cacheable`, reporting a reachability walk as a sweep's placement would. */
      function walked(): EvidencePlacement {
        const inner = cacheable();
        return {
          facts: inner.facts,
          get cost() {
            return { ...inner.cost, reachabilityWalks: 1 };
          },
          place: (values, opts) => inner.place(values, opts),
          membership: (full) => inner.membership(full),
          basisPositions: (fulls) => inner.basisPositions(fulls),
        };
      }

      /**
       * A fake whose first sweep parks until released, and whose refs digest
       * the test sets. `joining` resolves once a second request has started
       * reading the repository; the join itself follows a stat pass later.
       */
      function parkedGit() {
        const state = { refs: "r1", sweeps: 0, contentReads: 0 };
        let release!: () => void;
        const blocker = new Promise<void>((r) => {
          release = r;
        });
        let signalFirst!: () => void;
        const firstEntry = new Promise<void>((r) => {
          signalFirst = r;
        });
        let signalSecondRequest!: () => void;
        const joining = new Promise<void>((r) => {
          signalSecondRequest = r;
        });
        const fake = createFakeGit({ headSha: "abc", dirtyFiles: [], files: [] });
        const port: GitPort = {
          ...fake,
          async headSha(cwd) {
            state.contentReads += 1;
            if (state.contentReads === 2) signalSecondRequest();
            return fake.headSha(cwd);
          },
          async refsDigest() {
            return { ok: true, value: state.refs };
          },
          async changedFilesSince() {
            state.sweeps += 1;
            if (state.sweeps === 1) signalFirst();
            await blocker;
            return { ok: true as const, value: new Set<string>() };
          },
        };
        return { port, state, release, firstEntry, joining };
      }

      async function joinWhileParked(moveRefs: boolean) {
        await writePage("page-a", "login.ts");
        const parked = parkedGit();
        const a = sweep({ git: parked.port }, walked());
        await parked.firstEntry; // A is inside its sweep; its roots are read.
        if (moveRefs) parked.state.refs = "r2";
        const b = sweep({ git: parked.port }, walked());
        await parked.joining;
        // Past B's stat pass, so B is waiting on A rather than racing it.
        await new Promise((r) => setTimeout(r, 250));
        parked.release();
        const [rowsA, rowsB] = await Promise.all([a, b]);
        return { rowsA, rowsB, sweeps: parked.state.sweeps };
      }

      it("runs its own sweep when a ref moved after the running one read its roots", async () => {
        const { rowsA, rowsB, sweeps } = await joinWhileParked(true);
        expect(sweeps).toBe(2);
        expect(rowsB).not.toBe(rowsA);
      });

      it("shares the running sweep while no ref moves", async () => {
        const { rowsA, rowsB, sweeps } = await joinWhileParked(false);
        expect(sweeps).toBe(1);
        expect(rowsB).toBe(rowsA);
      });
    });

    it("never opens a placement of its own", async () => {
      await writePage("page-a", "login.ts");
      const opened: string[] = [];
      const watching: GitPort = {
        ...systemGit,
        async repoFacts(cwd) {
          opened.push("repoFacts");
          return systemGit.repoFacts(cwd);
        },
        async headFullSha(cwd) {
          opened.push("headFullSha");
          return systemGit.headFullSha(cwd);
        },
      };

      await sweep({ git: watching }, cacheable());
      await sweep({ git: watching }, cacheable());
      expect(opened).toEqual([]);
    });
  });
});

// rollUpState + the per-status classification rules moved to classify.test.ts
// (COD-45) — they're pure now and need no git fixtures. The cases above keep
// the real-git wiring smokes (the changedCache reuse, the fileChanged
// optimization, uncommitted-edit detection) end-to-end through tree-sitter.
