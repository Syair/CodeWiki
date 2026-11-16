import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasMintedIdFormat } from "@/lib/wiki/page/id-format";
import { WIKI_POLICY_FILE } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";
import { EXIT, type CliIo } from "./io";
import { run } from "./main";

/**
 * The command as the bundle runs it, against a wiki dir that holds nothing:
 * no Pages, no Routing map, no Feature map. The home is a scratch one because
 * the wiki lock lives under `~/.codewiki`.
 */
describe("codewiki project-id", () => {
  let scratch: string;
  let repo: string;
  let wikiDir: string;

  beforeEach(async () => {
    scratch = await scratchDir("codewiki-cli-project-id-");
    const home = join(scratch, "home");
    repo = join(scratch, "repo");
    wikiDir = join(repo, ".codewiki");
    await mkdir(home);
    await mkdir(wikiDir, { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  });

  const policyFile = (dir = wikiDir) => join(dir, WIKI_POLICY_FILE);

  /** One command line, typed by a person at a terminal unless `interactive` says otherwise. */
  async function projectId(
    argv: string[],
    opts: { interactive?: boolean; env?: CliIo["env"] } = {},
  ) {
    let stdout = "";
    let stderr = "";
    const code = await run(["project-id", ...argv], {
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
      cwd: repo,
      env: opts.env ?? {},
      interactive: opts.interactive ?? true,
    });
    return { code, stdout, stderr };
  }

  it("mints with --init, and prints that one id on every run after", async () => {
    const minted = await projectId(["--init"]);

    expect(minted.code).toBe(EXIT.ok);
    const id = minted.stdout.trimEnd();
    expect(minted.stdout).toBe(`${id}\n`);
    expect(hasMintedIdFormat(id)).toBe(true);
    expect(JSON.parse(await readFile(policyFile(), "utf8"))).toEqual({ project: { id } });
    expect(await readdir(wikiDir)).toEqual([WIKI_POLICY_FILE]);

    expect(await projectId(["--init"])).toEqual({ code: EXIT.ok, stdout: `${id}\n`, stderr: "" });
    expect(await projectId([])).toEqual({ code: EXIT.ok, stdout: `${id}\n`, stderr: "" });
    expect(await projectId([], { interactive: false })).toMatchObject({
      code: EXIT.ok,
      stdout: `${id}\n`,
    });
  });

  it("reports a wiki with no id without minting one", async () => {
    const read = await projectId([]);

    expect(read).toMatchObject({ code: EXIT.failure, stdout: "" });
    expect(read.stderr).toContain("--init");
    expect(await readdir(wikiDir)).toEqual([]);
  });

  it.each([
    ["in a pipe", [], { interactive: false }],
    ["with --unattended", ["--unattended"], {}],
    ["under CODEWIKI_AUTHORITY=unattended", [], { env: { CODEWIKI_AUTHORITY: "unattended" } }],
  ] as const)("refuses to mint %s", async (_name, flags, opts) => {
    const refused = await projectId(["--init", ...flags], opts);

    expect(refused).toMatchObject({ code: EXIT.refused, stdout: "" });
    expect(refused.stderr).toContain("Unattended");
    expect(await readdir(wikiDir)).toEqual([]);
  });

  it("reports an invalid stored id and never replaces it", async () => {
    const recorded = '{"trunk":"main","project":{"id":"not-a-project-id"}}';
    await writeFile(policyFile(), recorded);

    for (const argv of [[], ["--init"], ["--fork", "01J0000000000000000000ABCD"]]) {
      const result = await projectId(argv);

      expect(result, argv.join(" ")).toMatchObject({ code: EXIT.config, stdout: "" });
      expect(result.stderr).toContain("not-a-project-id");
      expect(await readFile(policyFile(), "utf8")).toBe(recorded);
    }
  });

  it("reports a policy file it cannot parse and leaves it alone", async () => {
    await writeFile(policyFile(), "{ nope");

    for (const argv of [[], ["--init"]]) {
      expect(await projectId(argv), argv.join(" ")).toMatchObject({
        code: EXIT.config,
        stdout: "",
      });
      expect(await readFile(policyFile(), "utf8")).toBe("{ nope");
    }
  });

  it("gives an independent fork a new id with --fork, once", async () => {
    const original = (await projectId(["--init"])).stdout.trimEnd();

    const forked = await projectId(["--fork", original]);

    expect(forked.code).toBe(EXIT.ok);
    const replacement = forked.stdout.trimEnd();
    expect(hasMintedIdFormat(replacement)).toBe(true);
    expect(replacement).not.toBe(original);
    expect(forked.stderr).toContain(original);

    expect(await projectId(["--fork", original])).toMatchObject({
      code: EXIT.refused,
      stdout: "",
    });
    expect(await projectId([])).toMatchObject({ code: EXIT.ok, stdout: `${replacement}\n` });
    expect(await projectId(["--fork", replacement], { interactive: false })).toMatchObject({
      code: EXIT.refused,
      stdout: "",
    });
  });

  it("reads and mints in an external wiki dir named by --wiki or the environment", async () => {
    const external = join(scratch, "team-wiki");
    await mkdir(external);

    const minted = await projectId(["--init", "--source", repo, "--wiki", external]);

    expect(minted.code).toBe(EXIT.ok);
    const id = minted.stdout.trimEnd();
    expect(JSON.parse(await readFile(policyFile(external), "utf8"))).toEqual({ project: { id } });
    expect(await readdir(wikiDir)).toEqual([]);
    expect(
      await projectId([], { env: { CODEWIKI_TARGET: repo, CODEWIKI_WIKI_DIR: external } }),
    ).toMatchObject({ code: EXIT.ok, stdout: `${id}\n` });
  });

  it("is a configuration error where there is no wiki dir, and creates none", async () => {
    await rm(wikiDir, { recursive: true });

    expect(await projectId(["--init"])).toMatchObject({ code: EXIT.config, stdout: "" });
    expect(await readdir(repo)).toEqual([]);
  });

  it.each([
    [["--init", "--fork", "01J0000000000000000000ABCD"]],
    [["--fork", "nonsense"]],
    [["init"]],
    [["--mint"]],
  ])("rejects %j as a usage error", async (argv) => {
    expect(await projectId(argv)).toMatchObject({ code: EXIT.usage, stdout: "" });
    expect(await readdir(wikiDir)).toEqual([]);
  });
});
