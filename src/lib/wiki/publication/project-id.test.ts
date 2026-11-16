import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasMintedIdFormat } from "@/lib/wiki/page/id-format";
import { parseProjectId, readWikiProjectId, type ProjectId } from "@/lib/wiki/placement/policy";
import { WIKI_POLICY_FILE } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";
import type { CallerAuthority } from "./caller-authority";
import { establishProjectId } from "./project-id";

/**
 * A wiki dir with nothing in it: no Pages, no Routing map, no Feature map.
 * The home is a scratch one because the wiki lock lives under `~/.codewiki`.
 */
describe("establishProjectId", () => {
  let scratch: string;
  let wikiDir: string;

  beforeEach(async () => {
    scratch = await scratchDir("codewiki-project-id-");
    const home = join(scratch, "home");
    wikiDir = join(scratch, "repo", ".codewiki");
    await mkdir(home);
    await mkdir(wikiDir, { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  });

  const policyFile = () => join(wikiDir, WIKI_POLICY_FILE);
  const init = (authority: CallerAuthority = "human") =>
    establishProjectId(wikiDir, { authority, request: { kind: "init" } });
  const fork = (from: ProjectId, authority: CallerAuthority = "human") =>
    establishProjectId(wikiDir, { authority, request: { kind: "fork", from } });
  const heldId = async (): Promise<ProjectId> => {
    const reading = await readWikiProjectId(wikiDir);
    if (reading.kind !== "valid") throw new Error(`expected a Project id, read ${reading.kind}`);
    return reading.id;
  };

  it("mints an id into a wiki with no Pages, and keeps it on every later run", async () => {
    const first = await init();

    expect(first.status).toBe("minted");
    const id = await heldId();
    expect(first).toEqual({ status: "minted", id });
    expect(hasMintedIdFormat(id)).toBe(true);
    expect(await readdir(wikiDir)).toEqual([WIKI_POLICY_FILE]);

    const bytes = await readFile(policyFile(), "utf8");
    expect(await init()).toEqual({ status: "kept", id });
    expect(await init("direct")).toEqual({ status: "kept", id });
    expect(await readFile(policyFile(), "utf8")).toBe(bytes);
  });

  it("converges on one id when several callers initialise at once", async () => {
    const results = await Promise.all([init(), init(), init(), init()]);

    const id = await heldId();
    expect(results.map((result) => result.status).sort()).toEqual([
      "kept",
      "kept",
      "kept",
      "minted",
    ]);
    expect(results.every((result) => "id" in result && result.id === id)).toBe(true);
  });

  it("adds the id beside every key it does not own", async () => {
    await writeFile(
      policyFile(),
      JSON.stringify({ trunk: "develop", team: "docs", project: { owner: "platform" } }),
    );

    await init();

    expect(JSON.parse(await readFile(policyFile(), "utf8"))).toEqual({
      trunk: "develop",
      team: "docs",
      project: { owner: "platform", id: await heldId() },
    });
  });

  // "spawned" is a value no typed caller can pass: authority fails closed.
  it.each<CallerAuthority>(["unattended", "spawned" as CallerAuthority])(
    "refuses a caller with %s authority, whatever the wiki holds",
    async (authority) => {
      expect(await init(authority)).toEqual({ status: "forbidden" });
      expect(await readdir(wikiDir)).toEqual([]);

      await init();
      const id = await heldId();
      const bytes = await readFile(policyFile(), "utf8");

      expect(await init(authority)).toEqual({ status: "forbidden" });
      expect(await fork(id, authority)).toEqual({ status: "forbidden" });
      expect(await readFile(policyFile(), "utf8")).toBe(bytes);
    },
  );

  it.each([
    ["a lowercase id", { project: { id: "01j0000000000000000000abcd" } }],
    ["a truncated id", { project: { id: "01J000000000" } }],
    ["an id that is not a string", { project: { id: 42 } }],
    ["a project that is not an object", { project: "01J0000000000000000000ABCD" }],
  ])("reports %s as invalid and never replaces it", async (_name, policy) => {
    const bytes = JSON.stringify(policy);
    await writeFile(policyFile(), bytes);
    const raw = typeof policy.project === "string" ? policy.project : policy.project.id;

    expect(await readWikiProjectId(wikiDir)).toEqual({ kind: "invalid", raw });
    expect(await init()).toEqual({ status: "invalid", raw });
    expect(await fork(parseProjectId("01J0000000000000000000ABCD")!)).toEqual({
      status: "invalid",
      raw,
    });
    expect(await readFile(policyFile(), "utf8")).toBe(bytes);
  });

  it("reports a policy file nobody can parse, and leaves it as it is", async () => {
    await writeFile(policyFile(), '{ "trunk": "main", ');

    expect((await init()).status).toBe("corrupt");
    expect(await readFile(policyFile(), "utf8")).toBe('{ "trunk": "main", ');
  });

  it("never creates the wiki dir it was asked to initialise", async () => {
    await rm(wikiDir, { recursive: true });

    expect(await init()).toEqual({ status: "no-wiki" });
    expect(await readdir(join(scratch, "repo"))).toEqual([]);
  });

  // chmod cannot make a directory read-only on Windows, and root ignores it.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a read-only wiki dir as unwritable",
    async () => {
      await chmod(wikiDir, 0o555);
      try {
        expect((await init()).status).toBe("unwritable");
        expect(await readWikiProjectId(wikiDir)).toEqual({ kind: "absent" });
      } finally {
        await chmod(wikiDir, 0o755);
      }
    },
  );

  describe("fork", () => {
    it("replaces the id it names, once", async () => {
      await init();
      const original = await heldId();

      const forked = await fork(original);

      const replacement = await heldId();
      expect(forked).toEqual({ status: "forked", id: replacement, from: original });
      expect(replacement).not.toBe(original);

      expect(await fork(original)).toEqual({ status: "fork-mismatch", found: replacement });
      expect(await heldId()).toBe(replacement);
    });

    it("has nothing to replace in a wiki with no id", async () => {
      const from = parseProjectId("01J0000000000000000000ABCD")!;

      expect(await fork(from)).toEqual({ status: "fork-mismatch", found: null });
      expect(await readdir(wikiDir)).toEqual([]);
    });
  });
});
