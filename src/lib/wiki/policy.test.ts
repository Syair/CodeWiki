import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeGit } from "@/lib/git";
import { readWikiPolicy, resolveTrunk, WIKI_POLICY_FILE } from "./policy";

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

  describe("readWikiPolicy", () => {
    it("reports a missing file as no policy, and a corrupt one as an error", async () => {
      expect(await readWikiPolicy(wikiDir)).toBeNull();
      await writeFile(policyFile(), "[]");
      await expect(readWikiPolicy(wikiDir)).rejects.toThrow(/JSON object/);
    });
  });
});
