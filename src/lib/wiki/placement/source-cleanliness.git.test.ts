/**
 * Clean cited paths against real clones whose source root is a package below
 * the repository's top level (a monorepo's `pkg/`), the one layout where the
 * two listings git prints disagree about what a path is relative to.
 *
 * `git diff --name-only HEAD` prints paths against the top level from
 * anywhere in the work tree; `git ls-files` prints them against the directory
 * it runs in, as every cited path is. Read in the wrong vocabulary, an edited
 * cited file matches no dirty path and reads as clean, so an Unattended
 * create (ADR-0059) or a refresh (ADR-0039) would stamp HEAD over code that
 * commit does not hold.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { captureReferenceHashes } from "@/lib/drift/capture";
import { systemGit, TRUNK_REMOTE_ENV } from "@/lib/git";
import {
  bareServer,
  cloneVia,
  commit,
  hermeticScratch,
  scratchGit,
  type HermeticScratch,
} from "@/test/scratch-clones";
import { _resetPlacementMemoForTests } from "./evidence-placement";
import { refreshPage } from "@/lib/wiki/refresh/page-refresh";
import { savePage } from "@/lib/wiki/generation/save-page";
import { readSourceCleanliness, uncleanSource } from "./source-cleanliness";
import { createFakeAgent } from "@/test/agents";

const T = 1_700_000_000;

const LOGIN = `export function login(user: string): boolean {
  return user.trim().length > 0;
}
`;

const EDITED = `export function login(user: string): boolean {
  return user.trim().length >= 3;
}
`;

let scratch: HermeticScratch;
let seed: string;
let clones = 0;

beforeAll(async () => {
  scratch = await hermeticScratch();
  seed = join(scratch.dir, "seed");
  await scratchGit(scratch.dir, "init", "--quiet", seed);
  await commit(
    seed,
    { "README.md": "# monorepo\n", "pkg/src/auth.ts": LOGIN, "pkg/package.json": "{}\n" },
    "c1",
    T + 1,
  );
}, 120_000);

afterAll(async () => {
  await scratch?.cleanup();
});

beforeEach(() => {
  scratch.stubForCodeUnderTest();
  vi.stubEnv(TRUNK_REMOTE_ENV, undefined);
  _resetPlacementMemoForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/**
 * A fresh clone of a server of its own (a case may push to it), whose source
 * root is `pkg/`, with a wiki dir there declaring trunk main.
 */
async function packageClone(): Promise<{ top: string; cwd: string; wikiDir: string }> {
  clones += 1;
  const server = await bareServer(join(scratch.dir, `server${clones}.git`));
  await scratchGit(seed, "push", "--quiet", server.url, "main");
  const top = join(scratch.dir, `clone${clones}`);
  await cloneVia(server.url, top);
  const cwd = join(top, "pkg");
  const wikiDir = join(cwd, ".codewiki");
  await mkdir(wikiDir, { recursive: true });
  await writeFile(join(wikiDir, "policy.json"), JSON.stringify({ trunk: "main" }), "utf8");
  return { top, cwd, wikiDir };
}

describe("clean cited paths from a source root below the top level", { timeout: 60_000 }, () => {
  it("reads an edited file as dirty in the cited paths' own vocabulary", async () => {
    const { top, cwd } = await packageClone();
    await writeFile(join(cwd, "src", "auth.ts"), EDITED, "utf8");
    // The premise: git's own diff names it against the top level.
    expect((await scratchGit(cwd, "diff", "--name-only", "HEAD")).trim()).toBe("pkg/src/auth.ts");
    expect(await systemGit.dirtyFiles(cwd)).toEqual({ ok: true, value: ["src/auth.ts"] });

    const reading = await readSourceCleanliness(systemGit, cwd);
    expect(reading && [...reading.dirty]).toEqual(["src/auth.ts"]);
    expect(uncleanSource(["src/auth.ts"], reading)).toMatchObject({
      kind: "unclean",
      paths: ["src/auth.ts"],
      why: "src/auth.ts has uncommitted changes",
    });
    // A file outside the source root is no cited path's concern.
    await writeFile(join(top, "README.md"), "# edited\n", "utf8");
    const again = await readSourceCleanliness(systemGit, cwd);
    expect(again && [...again.dirty]).toEqual(["src/auth.ts"]);
  });

  it("refuses an Unattended save_page create over an edited cited file, and creates once it is committed", async () => {
    const { top, cwd, wikiDir } = await packageClone();
    await writeFile(join(cwd, "src", "auth.ts"), EDITED, "utf8");
    const input = {
      title: "Login check",
      type: "module" as const,
      body:
        'The login check lives in <Citation path="src/auth.ts" symbol="login" />, ' +
        "and it decides whether a user name may sign in at all.\n",
    };

    const refused = await savePage(input, { cwd, wikiDir, authority: "unattended" });
    expect(refused).toMatchObject({ status: "invalid" });
    expect(refused.status === "invalid" && refused.errors.join(" ")).toContain(
      "src/auth.ts has uncommitted changes",
    );

    await commit(top, { "pkg/src/auth.ts": EDITED }, "c2", T + 2);
    await scratchGit(top, "push", "--quiet", "origin", "main");
    await scratchGit(top, "fetch", "--quiet", "origin");
    _resetPlacementMemoForTests();
    const created = await savePage(input, { cwd, wikiDir, authority: "unattended" });
    expect(created).toMatchObject({ status: "created" });
  });

  it("refuses a refresh whose stale citation's file is edited, before paying its Agent", async () => {
    const { top, cwd, wikiDir } = await packageClone();
    const head = (await scratchGit(top, "rev-parse", "HEAD")).trim();
    const page = await captureReferenceHashes(
      [
        "---",
        "id: 01TESTTESTTESTTESTTESTTEST",
        "title: Login check",
        "type: module",
        "provenance: outline",
        `generated_at_sha: ${head.slice(0, 12)}`,
        "references:",
        "  - kind: symbol",
        "    path: src/auth.ts",
        "    symbol: login",
        "---",
        "",
        "# Login check",
        "",
        'The login check accepts every non-empty user name. <Citation path="src/auth.ts" symbol="login" />',
        "",
      ].join("\n"),
      cwd,
    );
    expect(page).toContain("body_hash:");
    await writeFile(join(wikiDir, "login-check.mdx"), page, "utf8");
    // The edit makes the citation stale and its file dirty.
    await writeFile(join(cwd, "src", "auth.ts"), EDITED, "utf8");

    const agent = createFakeAgent({ respond: [] });
    const result = await refreshPage({
      authority: "human",
      slug: "login-check",
      agent,
      cwd,
      wikiDir,
    });
    expect(result).toMatchObject({ status: "needs-clean-source", paths: ["src/auth.ts"] });
    expect(result.status === "needs-clean-source" && result.message).toContain(
      "src/auth.ts has uncommitted changes",
    );
    expect(agent.calls).toHaveLength(0);
    expect(await readFile(join(wikiDir, "login-check.mdx"), "utf8")).toBe(page);
  });
});
