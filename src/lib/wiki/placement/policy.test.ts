import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TRUNK_REMOTE_ENV } from "@/lib/git";
import { createFakeGit } from "@/test/fake-git";
import { stampingGit } from "@/test/stamping-git";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import { _resetPlacementMemoForTests } from "./evidence-placement";
import {
  applyPolicyWrites,
  DEFAULT_FRESHNESS_THRESHOLDS,
  readCodeRoot,
  readProjectId,
  readWikiPolicy,
  readWikiProjectId,
  resolveFreshnessThresholds,
  resolveTrunk,
} from "./policy";
import { prepare, publish, type PageIdentity } from "@/lib/wiki/publication/publication";
import { PageRevisionConflict } from "@/lib/wiki/publication/publication-errors";
import { WIKI_POLICY_FILE } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";

describe("wiki policy", () => {
  let cwd: string;
  let wikiDir: string;

  beforeEach(async () => {
    cwd = await scratchDir("codewiki-policy-");
    wikiDir = join(cwd, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  const policyFile = () => join(wikiDir, WIKI_POLICY_FILE);

  /**
   * One rule for reads and stamping writes: a trunk may exist only
   * as its Tracking ref, the env override is first and never falls through,
   * and nothing persists.
   */
  describe("resolveTrunk", () => {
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

      expect(await resolveTrunk({ wikiDir, cwd, git })).toEqual({
        ok: true,
        trunk: "main",
        detected: false,
        localExists: false,
        trackingRef: "origin/main",
        trackingUnanswered: null,
      });
    });

    it("detects a trunk with no local branch through origin/HEAD", async () => {
      const git = createFakeGit({
        headSha: "abc1234",
        trunk: { branches: [], remoteRefs: ["origin/main"], originDefault: "main" },
      });

      expect(await resolveTrunk({ wikiDir, cwd, git })).toEqual({
        ok: true,
        trunk: "main",
        detected: true,
        localExists: false,
        trackingRef: "origin/main",
        trackingUnanswered: null,
      });
    });

    it("reports both sides of a trunk that has them", async () => {
      const git = createFakeGit({
        headSha: "abc1234",
        trunk: { remoteRefs: ["origin/main"] },
      });

      expect(await resolveTrunk({ wikiDir, cwd, git })).toEqual({
        ok: true,
        trunk: "main",
        detected: true,
        localExists: true,
        trackingRef: "origin/main",
        trackingUnanswered: null,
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

      expect(await resolveTrunk({ wikiDir, cwd, git })).toEqual({
        ok: true,
        trunk: "develop",
        detected: true,
        localExists: false,
        trackingRef: "upstream/develop",
        trackingUnanswered: null,
      });
    });

    it("makes a stale CODEWIKI_TRUNK_REMOTE an error rather than falling through", async () => {
      vi.stubEnv(TRUNK_REMOTE_ENV, "upstream");
      const git = createFakeGit({
        headSha: "abc1234",
        trunk: { remoteRefs: ["origin/main"] },
      });

      const detected = await resolveTrunk({ wikiDir, cwd, git });
      expect(detected.ok).toBe(false);
      if (detected.ok) return;
      expect(detected.error).toContain(TRUNK_REMOTE_ENV);
      expect(detected.error).toContain("refs/remotes/upstream/main");
      // A configuration error, which Lag quotes rather than calling it no trunk.
      expect(detected.notFound).toBe(false);

      await writeFile(policyFile(), JSON.stringify({ trunk: "main" }));
      const declared = await resolveTrunk({ wikiDir, cwd, git });
      expect(declared).toMatchObject({ ok: false, error: expect.stringContaining(TRUNK_REMOTE_ENV) });
    });

    it("reports a stale override only when no other candidate resolves", async () => {
      vi.stubEnv(TRUNK_REMOTE_ENV, "upstream");
      // master exists locally and on upstream; main exists on neither side.
      const found = createFakeGit({
        headSha: "abc1234",
        trunk: { name: "master", branches: ["master"], remoteRefs: ["upstream/master"], originDefault: null },
      });
      expect(await resolveTrunk({ wikiDir, cwd, git: found })).toMatchObject({
        ok: true,
        trunk: "master",
        trackingRef: "upstream/master",
      });

      const none = createFakeGit({
        headSha: "abc1234",
        trunk: { branches: [], remoteRefs: ["origin/main"], originDefault: null },
      });
      const failed = await resolveTrunk({ wikiDir, cwd, git: none });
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

      const resolved = await resolveTrunk({ wikiDir, cwd, git });
      expect(resolved.ok).toBe(false);
      if (resolved.ok) return;
      expect(resolved.error).toContain("no origin/HEAD");
      expect(resolved.error).toContain('"main" nor "master" has a local branch or Tracking ref');
      // Nothing is misconfigured: the clone simply has no trunk.
      expect(resolved.notFound).toBe(true);

      await writeFile(policyFile(), JSON.stringify({ trunk: "gone" }));
      const declared = await resolveTrunk({ wikiDir, cwd, git });
      expect(declared).toMatchObject({
        ok: false,
        error: expect.stringContaining('declares trunk "gone", which has no local branch or Tracking ref'),
        notFound: false,
      });
    });

    it("refuses an unusable declared value instead of passing it to git", async () => {
      await writeFile(policyFile(), JSON.stringify({ trunk: "--upload-pack=evil" }));
      const git = createFakeGit({ headSha: "abc1234" });

      const resolved = await resolveTrunk({ wikiDir, cwd, git });

      expect(resolved).toMatchObject({ ok: false, notFound: false });
      if (resolved.ok) return;
      expect(resolved.error).toContain("unusable trunk");
    });

    it("refuses rather than guessing when a policy file cannot be parsed", async () => {
      await writeFile(policyFile(), "{ not json");
      const git = createFakeGit({ headSha: "abc1234" });

      const resolved = await resolveTrunk({ wikiDir, cwd, git });

      expect(resolved).toMatchObject({ ok: false, notFound: false });
      if (resolved.ok) return;
      expect(resolved.error).toContain("not valid JSON");
    });

    /**
     * A probe git could not answer is never a negative answer: a stamp check
     * that read it as "no Tracking ref" would verify HEAD against the local
     * trunk, and detection that read it as "no such branch" would hand the
     * trunk to the next candidate and persist that (I2).
     */
    describe("keeps 'could not tell' apart from 'none'", () => {
      const tip = "a".repeat(40);
      const graphGit = (
        refs: Record<string, string>,
        timeouts: ("trackingRef" | "localBranchExists" | "remoteDefaultBranch")[],
      ) =>
        createFakeGit({
          graph: { commits: [{ sha: tip, parents: [] }], refs, head: tip, timeouts },
        });

      it("finds a trunk whose Tracking ref it could not check, and says so", async () => {
        await writeFile(policyFile(), JSON.stringify({ trunk: "main" }));
        const git = graphGit(
          { "refs/heads/main": tip, "refs/remotes/origin/main": tip },
          ["trackingRef"],
        );

        expect(await resolveTrunk({ wikiDir, cwd, git })).toEqual({
          ok: true,
          trunk: "main",
          detected: false,
          localExists: true,
          trackingRef: null,
          trackingUnanswered: "git-timed-out",
        });
      });

      it("fails a declared trunk it could not check as retryable, not as a policy error", async () => {
        await writeFile(policyFile(), JSON.stringify({ trunk: "main" }));
        const git = graphGit({ "refs/remotes/origin/main": tip }, ["trackingRef"]);

        const resolved = await resolveTrunk({ wikiDir, cwd, git });

        expect(resolved).toMatchObject({ ok: false, notFound: false, unanswered: "git-timed-out" });
        if (resolved.ok) return;
        expect(resolved.error).toContain("git timed out");
        expect(resolved.error).toContain("Retry.");
        expect(resolved.error).not.toContain("correct the policy");
      });

      it("stops detection at a candidate it could not check rather than taking the next", async () => {
        // origin/HEAD names main; main's local probe times out and it has no
        // Tracking ref, while master exists. master is not the answer.
        const git = graphGit({ "refs/heads/main": tip, "refs/heads/master": tip }, [
          "localBranchExists",
        ]);

        expect(await resolveTrunk({ wikiDir, cwd, git })).toMatchObject({
          ok: false,
          notFound: false,
          unanswered: "git-timed-out",
        });
      });

      it("does not detect past an unreadable origin/HEAD", async () => {
        const git = graphGit({ "refs/heads/main": tip }, ["remoteDefaultBranch"]);

        const resolved = await resolveTrunk({ wikiDir, cwd, git });

        expect(resolved).toMatchObject({ ok: false, unanswered: "git-timed-out" });
        if (resolved.ok) return;
        expect(resolved.error).toContain("origin/HEAD");
      });
    });

    it("never persists, even what it detects in an existing wiki dir", async () => {
      const git = createFakeGit({
        headSha: "abc1234",
        trunk: { name: "develop", originDefault: "develop" },
      });

      expect(await resolveTrunk({ wikiDir, cwd, git })).toMatchObject({
        ok: true,
        trunk: "develop",
        detected: true,
      });
      await expect(readFile(policyFile(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  /**
   * The only writer of a detected trunk: it runs after an
   * accepted Page write, and adds a key only while it is absent.
   */
  describe("applyPolicyWrites", () => {
    it("merges the detected trunk, preserving keys CodeWiki does not own", async () => {
      await writeFile(policyFile(), JSON.stringify({ somethingElse: 42, freshness: { lag: 5 } }));

      await applyPolicyWrites(wikiDir, { trunk: "develop" });

      expect(JSON.parse(await readFile(policyFile(), "utf8"))).toEqual({
        somethingElse: 42,
        freshness: { lag: 5 },
        trunk: "develop",
      });
    });

    it("creates the file when the wiki has no policy yet", async () => {
      await applyPolicyWrites(wikiDir, { trunk: "main" });

      expect(await readFile(policyFile(), "utf8")).toBe('{\n  "trunk": "main"\n}\n');
    });

    it("never overwrites a declared trunk, even an unusable one", async () => {
      for (const declared of ['{"trunk":"release"}', '{"trunk":42}']) {
        await writeFile(policyFile(), declared);

        await applyPolicyWrites(wikiDir, { trunk: "main" });

        expect(await readFile(policyFile(), "utf8")).toBe(declared);
      }
    });

    it("leaves a policy file nobody can parse exactly as it is", async () => {
      await writeFile(policyFile(), "{ not json");

      await applyPolicyWrites(wikiDir, { trunk: "main" });

      expect(await readFile(policyFile(), "utf8")).toBe("{ not json");
    });

    it("is idempotent, and writes nothing for empty writes", async () => {
      await applyPolicyWrites(wikiDir, {});
      await expect(readFile(policyFile(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

      await applyPolicyWrites(wikiDir, { trunk: "main" });
      const once = await readFile(policyFile(), "utf8");
      await applyPolicyWrites(wikiDir, { trunk: "main" });
      await applyPolicyWrites(wikiDir, { trunk: "develop" });

      expect(await readFile(policyFile(), "utf8")).toBe(once);
    });
  });

  /**
   * A Wiki repository's code identity: read and validated here,
   * merge-written only after an accepted interactive stamp lands, never by an
   * Unattended run or a refused write, and never in the in-repo shape.
   */
  describe("code.root", () => {
    const root = "0123456789abcdef0123456789abcdef01234567";

    it("reads a full lowercase sha as valid, and anything else as absent or invalid", () => {
      expect(readCodeRoot(null)).toEqual({ kind: "absent" });
      expect(readCodeRoot({ trunk: "main" })).toEqual({ kind: "absent" });
      expect(readCodeRoot({ code: {} as { root: string } })).toEqual({ kind: "absent" });
      expect(readCodeRoot({ code: { root } })).toEqual({ kind: "valid", value: root });
      const sha256 = "ab".repeat(32);
      expect(readCodeRoot({ code: { root: sha256 } })).toEqual({ kind: "valid", value: sha256 });
      for (const raw of [root.slice(0, 12), root.toUpperCase(), ` ${root}`, 42, null]) {
        expect(readCodeRoot({ code: { root: raw as string } }), String(raw)).toEqual({
          kind: "invalid",
          raw,
        });
      }
      for (const code of ["main", [], null]) {
        expect(readCodeRoot({ code: code as unknown as { root: string } })).toEqual({
          kind: "invalid",
          raw: code,
        });
      }
    });

    it("merge-writes code.root beside every key it does not own, the trunk with it", async () => {
      await writeFile(
        policyFile(),
        JSON.stringify({ somethingElse: 42, code: { note: "kept" }, freshness: { lag: 5 } }),
      );

      await applyPolicyWrites(wikiDir, { trunk: "develop", codeRoot: root });

      expect(JSON.parse(await readFile(policyFile(), "utf8"))).toEqual({
        somethingElse: 42,
        code: { note: "kept", root },
        freshness: { lag: 5 },
        trunk: "develop",
      });
    });

    it("never overwrites a recorded code.root, even an unusable one, nor an unusable code", async () => {
      for (const recorded of [
        `{"trunk":"main","code":{"root":"${"f".repeat(40)}"}}`,
        '{"trunk":"main","code":{"root":"abc1234"}}',
        '{"trunk":"main","code":"elsewhere"}',
      ]) {
        await writeFile(policyFile(), recorded);

        await applyPolicyWrites(wikiDir, { codeRoot: root });

        expect(await readFile(policyFile(), "utf8")).toBe(recorded);
      }
    });

    it("is absent from this repository's own in-repo policy.json", async () => {
      const dogfood = fileURLToPath(new URL("../../../../.codewiki/policy.json", import.meta.url));
      expect(JSON.parse(await readFile(dogfood, "utf8"))).not.toHaveProperty("code");
    });

    describe("recorded through Publication", () => {
      const IDENTITY: PageIdentity = {
        id: "01POLICYCODEROOTTESTPAGE00",
        provenance: "outline",
        parent: null,
        role: null,
        generatedBy: { agent_id: "fake", version: "1.0" },
      };
      const page = (body: string) =>
        ["---", "title: Login handling", "type: module", "references: []", "---", "", "# Login handling", "",
          body, ""].join("\n");
      const POLICY = JSON.stringify({ trunk: "main" });

      beforeEach(async () => {
        vi.stubEnv(TRUNK_REMOTE_ENV, "");
        _resetPlacementMemoForTests();
        await writeFile(policyFile(), POLICY);
      });

      afterEach(() => {
        vi.unstubAllEnvs();
      });

      /**
       * A create in the wiki dir. `ignored` makes it a Wiki repository beside
       * the code clone; without it the wiki dir is in-repo. The trunk's root
       * lies two first-parent commits under HEAD.
       */
      const create = async (authority: CallerAuthority, opts: { ignored?: boolean } = {}) => {
        const clone = stampingGit({
          cwd,
          extraCommits: 2,
          ...(opts.ignored ? { ignored: [".codewiki/"] } : {}),
        });
        const result = await prepare({
          intent: { kind: "generate", identity: IDENTITY },
          source: page("Prose that is long enough to read as a real page."),
          prior: null,
          cwd,
          wikiDir,
          authority,
          git: clone.git,
        });
        return { result, clone };
      };

      it("is recorded once a human's accepted stamp lands in a wiki repository, and not before", async () => {
        const { result, clone } = await create("human", { ignored: true });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.page.policyWrites).toEqual({ codeRoot: clone.line.at(-1) });
        expect(await readFile(policyFile(), "utf8")).toBe(POLICY);

        await publish(result.page, { wikiDir, context: "test" });

        expect(JSON.parse(await readFile(policyFile(), "utf8"))).toEqual({
          trunk: "main",
          code: { root: clone.line.at(-1) },
        });
      });

      it("is never recorded by an Unattended run, whose create is accepted", async () => {
        const { result } = await create("unattended", { ignored: true });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.page.policyWrites).toEqual({});

        await publish(result.page, { wikiDir, context: "test" });

        expect(await readFile(policyFile(), "utf8")).toBe(POLICY);
      });

      it("is never recorded by a write refused at publication", async () => {
        const first = await create("unattended", { ignored: true });
        if (!first.result.ok) throw new Error("fixture");
        const written = await publish(first.result.page, { wikiDir, context: "test" });
        const again = await prepare({
          intent: { kind: "regen-in-place", identity: IDENTITY },
          source: page("Replacement prose for the very same Page, long enough to read."),
          prior: await readFile(written.path, "utf8"),
          slug: written.slug,
          cwd,
          wikiDir,
          authority: "human",
          git: first.clone.git,
        });
        expect(again.ok && again.page.policyWrites.codeRoot).toBe(first.clone.line.at(-1));
        if (!again.ok) return;
        await writeFile(written.path, page("Someone else's newer prose, written meanwhile."), "utf8");

        await expect(publish(again.page, { wikiDir, context: "test" })).rejects.toBeInstanceOf(
          PageRevisionConflict,
        );
        expect(await readFile(policyFile(), "utf8")).toBe(POLICY);
      });

      it("is never written by a stamp into an in-repo wiki", async () => {
        const { result } = await create("human");
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.page.policyWrites).toEqual({});

        await publish(result.page, { wikiDir, context: "test" });

        expect(await readFile(policyFile(), "utf8")).toBe(POLICY);
      });
    });
  });

  describe("readWikiPolicy", () => {
    it("reports a missing file as no policy, and a corrupt one as an error", async () => {
      expect(await readWikiPolicy(wikiDir)).toBeNull();
      await writeFile(policyFile(), "[]");
      await expect(readWikiPolicy(wikiDir)).rejects.toThrow(/JSON object/);
    });
  });

  /**
   * The Project id's read half: three-way like `code.root`, with a policy
   * file that cannot be read kept apart from one that holds no id. Minting
   * is `establishProjectId`'s (wiki/publication/project-id.test.ts).
   */
  describe("project.id", () => {
    const id = "01J0000000000000000000ABCD";

    it("reads a ULID as valid, and anything else as absent or invalid", () => {
      expect(readProjectId(null)).toEqual({ kind: "absent" });
      expect(readProjectId({ trunk: "main" })).toEqual({ kind: "absent" });
      expect(readProjectId({ project: {} as { id: string } })).toEqual({ kind: "absent" });
      expect(readProjectId({ project: { id } })).toEqual({ kind: "valid", id });
      for (const raw of [id.toLowerCase(), id.slice(0, 12), ` ${id}`, `${id}0`, "I".repeat(26), 42, null]) {
        expect(readProjectId({ project: { id: raw as string } }), String(raw)).toEqual({
          kind: "invalid",
          raw,
        });
      }
      for (const project of [id, [], null]) {
        expect(readProjectId({ project: project as unknown as { id: string } })).toEqual({
          kind: "invalid",
          raw: project,
        });
      }
    });

    it("reads a wiki with no id as absent and leaves it exactly as it was", async () => {
      expect(await readWikiProjectId(join(cwd, "no-wiki-here"))).toEqual({ kind: "absent" });
      expect(await readdir(cwd)).toEqual([".codewiki"]);

      expect(await readWikiProjectId(wikiDir)).toEqual({ kind: "absent" });
      expect(await readdir(wikiDir)).toEqual([]);

      const recorded = '{"trunk":"main","project":{}}';
      await writeFile(policyFile(), recorded);
      expect(await readWikiProjectId(wikiDir)).toEqual({ kind: "absent" });
      expect(await readFile(policyFile(), "utf8")).toBe(recorded);
    });

    it("reads the id a wiki holds", async () => {
      await writeFile(policyFile(), JSON.stringify({ trunk: "main", project: { id } }));
      expect(await readWikiProjectId(wikiDir)).toEqual({ kind: "valid", id });
    });

    it("keeps a corrupt policy file apart from an unreadable one, and from no id", async () => {
      for (const corrupt of ['{ "project": ', "[]"]) {
        await writeFile(policyFile(), corrupt);
        expect((await readWikiProjectId(wikiDir)).kind, corrupt).toBe("corrupt");
        expect(await readFile(policyFile(), "utf8")).toBe(corrupt);
      }

      await rm(policyFile());
      await mkdir(policyFile());
      expect((await readWikiProjectId(wikiDir)).kind).toBe("unreadable");
    });

    it("is never minted by a stamping write's policy additions", async () => {
      await applyPolicyWrites(wikiDir, { trunk: "main", codeRoot: "ab".repeat(20) });

      expect(await readWikiProjectId(wikiDir)).toEqual({ kind: "absent" });
    });
  });

  describe("freshness thresholds", () => {
    it("supplies the defaults when the wiki declares none", async () => {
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
