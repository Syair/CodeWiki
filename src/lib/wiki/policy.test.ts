import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeGit, TRUNK_REMOTE_ENV } from "@/lib/git";
import {
  DEFAULT_FRESHNESS_THRESHOLDS,
  readWikiPolicy,
  resolveFreshnessThresholds,
  resolveTrunk,
  WIKI_POLICY_FILE,
} from "./policy";

describe("wiki policy", () => {
  let cwd: string;
  let wikiDir: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "codewiki-policy-"));
    wikiDir = join(cwd, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  const policyFile = () => join(wikiDir, WIKI_POLICY_FILE);

  describe("resolveTrunk", () => {
    it("detects origin/HEAD and writes it back so the value is reviewable", async () => {
      const git = createFakeGit({
        headSha: "abc1234",
        trunk: { name: "develop", originDefault: "develop" },
      });

      const resolved = await resolveTrunk({ wikiDir, cwd, git, persist: true });

      expect(resolved).toEqual({ ok: true, trunk: "develop", detected: true });
      expect(JSON.parse(await readFile(policyFile(), "utf8"))).toEqual({
        trunk: "develop",
      });
    });

    it("probes main then master when origin/HEAD is unset", async () => {
      const git = createFakeGit({
        headSha: "abc1234",
        trunk: { name: "master", originDefault: null, branches: ["master"] },
      });

      const resolved = await resolveTrunk({ wikiDir, cwd, git, persist: true });

      expect(resolved).toMatchObject({ ok: true, trunk: "master" });
    });

    it("prefers a declared trunk over detection, and does not rewrite it", async () => {
      await writeFile(policyFile(), JSON.stringify({ trunk: "release" }));
      const git = createFakeGit({
        headSha: "abc1234",
        trunk: { name: "release", branches: ["release", "main"], originDefault: "main" },
      });

      const resolved = await resolveTrunk({ wikiDir, cwd, git, persist: true });

      expect(resolved).toEqual({ ok: true, trunk: "release", detected: false });
    });

    it("preserves policy keys CodeWiki does not own", async () => {
      await writeFile(policyFile(), JSON.stringify({ somethingElse: 42 }));
      const git = createFakeGit({ headSha: "abc1234" });

      await resolveTrunk({ wikiDir, cwd, git, persist: true });

      expect(JSON.parse(await readFile(policyFile(), "utf8"))).toEqual({
        somethingElse: 42,
        trunk: "main",
      });
    });

    it("refuses a declared branch that does not exist locally", async () => {
      await writeFile(policyFile(), JSON.stringify({ trunk: "gone" }));
      const git = createFakeGit({ headSha: "abc1234", trunk: { name: "main" } });

      const resolved = await resolveTrunk({ wikiDir, cwd, git });

      expect(resolved.ok).toBe(false);
      if (resolved.ok) return;
      expect(resolved.error).toContain('declares trunk "gone"');
    });

    it("refuses an unusable declared value instead of passing it to git", async () => {
      await writeFile(policyFile(), JSON.stringify({ trunk: "--upload-pack=evil" }));
      const git = createFakeGit({ headSha: "abc1234" });

      const resolved = await resolveTrunk({ wikiDir, cwd, git });

      expect(resolved.ok).toBe(false);
      if (resolved.ok) return;
      expect(resolved.error).toContain("unusable trunk");
    });

    it("refuses rather than guessing when a policy file cannot be parsed", async () => {
      await writeFile(policyFile(), "{ not json");
      const git = createFakeGit({ headSha: "abc1234" });

      const resolved = await resolveTrunk({ wikiDir, cwd, git });

      expect(resolved.ok).toBe(false);
      if (resolved.ok) return;
      expect(resolved.error).toContain("not valid JSON");
    });

    it("names the probes it tried when no candidate branch exists", async () => {
      const git = createFakeGit({
        headSha: "abc1234",
        trunk: { branches: [], originDefault: null },
      });

      const resolved = await resolveTrunk({ wikiDir, cwd, git });

      expect(resolved.ok).toBe(false);
      if (resolved.ok) return;
      expect(resolved.error).toContain('"main"');
      expect(resolved.error).toContain('"master"');
    });

    it("does not conjure a wiki dir to hold a detected value", async () => {
      // A generation that later fails must not leave a lone policy file behind
      // in a repo that has no wiki; the next write persists it instead.
      const absent = join(cwd, "not-generated-yet");
      const git = createFakeGit({ headSha: "abc1234" });

      const resolved = await resolveTrunk({
        wikiDir: absent,
        cwd,
        git,
        persist: true,
      });

      expect(resolved).toMatchObject({ ok: true, trunk: "main" });
      await expect(readFile(join(absent, WIKI_POLICY_FILE), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("never writes policy when the caller did not claim an anchor-capturing write", async () => {
      const git = createFakeGit({ headSha: "abc1234" });

      await resolveTrunk({ wikiDir, cwd, git });

      await expect(readFile(policyFile(), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  });

  /**
   * The read-side rule (ADR-0059): a trunk may exist only as its Tracking ref,
   * the env override is first and never falls through, and nothing persists.
   * Every case above runs in the default `local` mode, unchanged.
   */
  describe("resolveTrunk in basis mode", () => {
    beforeEach(() => {
      vi.stubEnv(TRUNK_REMOTE_ENV, "");
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("accepts a declared trunk that exists only as its Tracking ref", async () => {
      await writeFile(policyFile(), JSON.stringify({ trunk: "main" }));
      const git = createFakeGit({
        headSha: "abc1234",
        trunk: { branches: [], remoteRefs: ["origin/main"] },
      });

      expect(await resolveTrunk({ wikiDir, cwd, git, mode: "basis" })).toEqual({
        ok: true,
        trunk: "main",
        detected: false,
        localExists: false,
        trackingRef: "origin/main",
      });
      // The write-side rule is today's, untouched until P5.2.
      const local = await resolveTrunk({ wikiDir, cwd, git });
      expect(local.ok).toBe(false);
      if (local.ok) return;
      expect(local.error).toContain('declares trunk "main", which does not exist');
    });

    it("detects a trunk with no local branch through origin/HEAD", async () => {
      const git = createFakeGit({
        headSha: "abc1234",
        trunk: { branches: [], remoteRefs: ["origin/main"], originDefault: "main" },
      });

      expect(await resolveTrunk({ wikiDir, cwd, git, mode: "basis" })).toEqual({
        ok: true,
        trunk: "main",
        detected: true,
        localExists: false,
        trackingRef: "origin/main",
      });
      expect((await resolveTrunk({ wikiDir, cwd, git })).ok).toBe(false);
    });

    it("reports both sides of a trunk that has them", async () => {
      const git = createFakeGit({
        headSha: "abc1234",
        trunk: { remoteRefs: ["origin/main"] },
      });

      expect(await resolveTrunk({ wikiDir, cwd, git, mode: "basis" })).toEqual({
        ok: true,
        trunk: "main",
        detected: true,
        localExists: true,
        trackingRef: "origin/main",
      });
    });

    it("detects through the HEAD of the remote CODEWIKI_TRUNK_REMOTE names", async () => {
      vi.stubEnv(TRUNK_REMOTE_ENV, "upstream");
      const git = createFakeGit({
        headSha: "abc1234",
        trunk: {
          name: "develop",
          branches: [],
          remoteRefs: ["upstream/develop", "origin/main"],
          originDefault: "main",
          remoteDefaults: { upstream: "develop" },
        },
      });

      expect(await resolveTrunk({ wikiDir, cwd, git, mode: "basis" })).toEqual({
        ok: true,
        trunk: "develop",
        detected: true,
        localExists: false,
        trackingRef: "upstream/develop",
      });
    });

    it("makes a stale CODEWIKI_TRUNK_REMOTE an error, where local mode ignores it", async () => {
      vi.stubEnv(TRUNK_REMOTE_ENV, "upstream");
      const git = createFakeGit({
        headSha: "abc1234",
        trunk: { remoteRefs: ["origin/main"] },
      });

      const basis = await resolveTrunk({ wikiDir, cwd, git, mode: "basis" });
      expect(basis.ok).toBe(false);
      if (basis.ok) return;
      expect(basis.error).toContain(TRUNK_REMOTE_ENV);
      expect(basis.error).toContain("refs/remotes/upstream/main");
      // A configuration error, which Lag quotes rather than calling it no trunk.
      expect(basis.notFound).toBe(false);
      expect(await resolveTrunk({ wikiDir, cwd, git })).toEqual({
        ok: true,
        trunk: "main",
        detected: true,
      });

      await writeFile(policyFile(), JSON.stringify({ trunk: "main" }));
      const declared = await resolveTrunk({ wikiDir, cwd, git, mode: "basis" });
      expect(declared).toMatchObject({ ok: false, error: expect.stringContaining(TRUNK_REMOTE_ENV) });
    });

    it("reports a stale override only when no other candidate resolves", async () => {
      vi.stubEnv(TRUNK_REMOTE_ENV, "upstream");
      // master exists locally and on upstream; main exists on neither side.
      const found = createFakeGit({
        headSha: "abc1234",
        trunk: { name: "master", branches: ["master"], remoteRefs: ["upstream/master"], originDefault: null },
      });
      expect(await resolveTrunk({ wikiDir, cwd, git: found, mode: "basis" })).toMatchObject({
        ok: true,
        trunk: "master",
        trackingRef: "upstream/master",
      });

      const none = createFakeGit({
        headSha: "abc1234",
        trunk: { branches: [], remoteRefs: ["origin/main"], originDefault: null },
      });
      const failed = await resolveTrunk({ wikiDir, cwd, git: none, mode: "basis" });
      expect(failed).toMatchObject({
        ok: false,
        error: expect.stringContaining(TRUNK_REMOTE_ENV),
        notFound: false,
      });
    });

    it("names what it looked for when no candidate has either side", async () => {
      const git = createFakeGit({
        headSha: "abc1234",
        trunk: { branches: [], originDefault: null },
      });

      const resolved = await resolveTrunk({ wikiDir, cwd, git, mode: "basis" });
      expect(resolved.ok).toBe(false);
      if (resolved.ok) return;
      expect(resolved.error).toContain("no origin/HEAD");
      expect(resolved.error).toContain('"main" nor "master" has a local branch or Tracking ref');
      // Nothing is misconfigured: the clone simply has no trunk.
      expect(resolved.notFound).toBe(true);

      await writeFile(policyFile(), JSON.stringify({ trunk: "gone" }));
      const declared = await resolveTrunk({ wikiDir, cwd, git, mode: "basis" });
      expect(declared).toMatchObject({
        ok: false,
        error: expect.stringContaining('declares trunk "gone", which has no local branch or Tracking ref'),
        notFound: false,
      });
    });

    it("never persists, even what it detects in an existing wiki dir", async () => {
      const git = createFakeGit({
        headSha: "abc1234",
        trunk: { name: "develop", originDefault: "develop" },
      });

      expect(await resolveTrunk({ wikiDir, cwd, git, mode: "basis" })).toMatchObject({
        ok: true,
        trunk: "develop",
        detected: true,
      });
      await expect(readFile(policyFile(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  describe("readWikiPolicy", () => {
    it("reports a missing file as no policy, and a corrupt one as an error", async () => {
      expect(await readWikiPolicy(wikiDir)).toBeNull();
      await writeFile(policyFile(), "[]");
      await expect(readWikiPolicy(wikiDir)).rejects.toThrow(/JSON object/);
    });
  });

  describe("freshness thresholds (ADR-0041)", () => {
    it("supplies the ADR defaults when the wiki declares none", async () => {
      expect(await resolveFreshnessThresholds(wikiDir)).toEqual(
        DEFAULT_FRESHNESS_THRESHOLDS,
      );
    });

    it("reads declared values from the wiki dir, not the personal registry", async () => {
      await writeFile(
        policyFile(),
        JSON.stringify({ trunk: "main", freshness: { staleRatio: 0.25, lag: 12 } }),
      );

      expect(await resolveFreshnessThresholds(wikiDir)).toEqual({
        staleRatio: 0.25,
        lag: 12,
      });
    });

    it("falls back per key, so half a policy is not half a wiki", async () => {
      await writeFile(policyFile(), JSON.stringify({ freshness: { lag: 5 } }));

      expect(await resolveFreshnessThresholds(wikiDir)).toEqual({
        staleRatio: DEFAULT_FRESHNESS_THRESHOLDS.staleRatio,
        lag: 5,
      });
    });

    it("ignores values that would make the rule nonsense", async () => {
      await writeFile(
        policyFile(),
        JSON.stringify({ freshness: { staleRatio: 4, lag: -3 } }),
      );

      expect(await resolveFreshnessThresholds(wikiDir)).toEqual(
        DEFAULT_FRESHNESS_THRESHOLDS,
      );
    });

    it("degrades to the defaults on a corrupt policy instead of breaking a read", async () => {
      // Unlike `resolveTrunk`, which must refuse rather than guess: an anchor
      // captured against the wrong branch is wrong forever, while a threshold
      // only ever changes a suggestion.
      await writeFile(policyFile(), "{ not json");

      expect(await resolveFreshnessThresholds(wikiDir)).toEqual(
        DEFAULT_FRESHNESS_THRESHOLDS,
      );
    });
  });
});
