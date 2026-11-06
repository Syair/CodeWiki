/**
 * The drift-repair sweep, end-to-end over the MCP transport (ADR-0028,
 * COD-67): the exact loop the codewiki-drift-repair skill instructs —
 * check_drift → get_page → rewrite → save_page(id) → check_drift again —
 * against a real git fixture repo. Everything but the LLM.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execSync, spawnSync } from "node:child_process";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { createCodewikiMcpServer } from "./server";
import { scratchDir } from "@/test/scratch-dir";

const TS_FILE = `export function login(user: string): boolean {
  return user.length > 0;
}

export function logout(): void {}
`;

async function connect() {
  // The sweep's save_page(id) is an update, which only direct authority may
  // make; left to its env default the server runs Unattended under CI=true
  // (ADR-0059), so the authority is named here.
  const server = createCodewikiMcpServer({ authority: "direct" });
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return client;
}

/**
 * Each check_drift opens an Evidence placement (ADR-0059), about a dozen git
 * spawns; with two sweeps and two saves per loop, a loaded full suite on
 * Windows can pass vitest's default 5s on spawn latency alone.
 */
const LOOP_TIMEOUT_MS = 20_000;

type DriftOut = {
  pages: { id: string; slug: string; state: string }[];
};

describe("drift repair sweep over MCP (ADR-0028)", () => {
  let cwd: string;
  const prevTarget = process.env.CODEWIKI_TARGET;

  beforeEach(async () => {
    cwd = await scratchDir("drift-repair-");
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "auth.ts"), TS_FILE, "utf8");
    execSync("git init -q", { cwd });
    execSync("git add -A", { cwd });
    execSync('git -c user.email=t@t -c user.name=t commit -q -m init', { cwd });
    process.env.CODEWIKI_TARGET = cwd;
  });
  afterEach(async () => {
    process.env.CODEWIKI_TARGET = prevTarget;
    await rm(cwd, { recursive: true, force: true });
  });

  it("takes a Stale page back to Fresh via save_page", async () => {
    const client = await connect();

    const created = await client.callTool({
      name: "save_page",
      arguments: {
        title: "Login handling",
        type: "flow",
        body:
          "# Login handling\n\nAuth starts at " +
          '<Citation path="src/auth.ts" symbol="login" />.\n',
      },
    });
    const page = (created.structuredContent as { page: { id: string } }).page;

    // The agent's code change: the cited symbol's content changes (dirty
    // against HEAD, uncommitted — exactly the pre-commit seam).
    await writeFile(
      join(cwd, "src", "auth.ts"),
      TS_FILE.replace("user.length > 0", "user.length > 1"),
      "utf8",
    );

    // 1. check_drift (no paths — defaults to the dirty files).
    const drift = await client.callTool({ name: "check_drift", arguments: {} });
    const out = drift.structuredContent as DriftOut;
    expect(out.pages).toHaveLength(1);
    expect(out.pages[0].id).toBe(page.id);
    expect(out.pages[0].state).toBe("stale");

    // 2–4. Rewrite what the change invalidated and save with the page's id.
    const repaired = await client.callTool({
      name: "save_page",
      arguments: {
        id: page.id,
        title: "Login handling",
        type: "flow",
        body:
          "# Login handling\n\nAuth starts at " +
          '<Citation path="src/auth.ts" symbol="login" /> — names must be ' +
          "at least two characters now.\n",
      },
    });
    expect(
      (repaired.structuredContent as { status: string }).status,
    ).toBe("updated");

    // 5. Confirm the sweep converged: the page reports fresh.
    const after = await client.callTool({ name: "check_drift", arguments: {} });
    expect((after.structuredContent as DriftOut).pages[0].state).toBe("fresh");
  }, LOOP_TIMEOUT_MS);

  it("repairs a Broken page — the author knows where the symbol went", async () => {
    const client = await connect();

    const created = await client.callTool({
      name: "save_page",
      arguments: {
        title: "Session teardown",
        type: "flow",
        body: 'Ends at <Citation path="src/auth.ts" symbol="logout" />.\n',
      },
    });
    const page = (created.structuredContent as { page: { id: string } }).page;

    // The agent's change: the cited symbol is renamed.
    await writeFile(
      join(cwd, "src", "auth.ts"),
      TS_FILE.replace(
        "export function logout(): void {}",
        "export function signOut(): void {}",
      ),
      "utf8",
    );

    const drift = await client.callTool({ name: "check_drift", arguments: {} });
    expect((drift.structuredContent as DriftOut).pages[0].state).toBe("broken");

    // The repair cites the new name — strict validation guarantees it resolves.
    const repaired = await client.callTool({
      name: "save_page",
      arguments: {
        id: page.id,
        title: "Session teardown",
        type: "flow",
        body: 'Ends at <Citation path="src/auth.ts" symbol="signOut" />.\n',
      },
    });
    expect(
      (repaired.structuredContent as { status: string }).status,
    ).toBe("updated");

    const after = await client.callTool({ name: "check_drift", arguments: {} });
    expect((after.structuredContent as DriftOut).pages[0].state).toBe("fresh");
  }, LOOP_TIMEOUT_MS);
});

describe("codewiki-drift-nudge (nudge-only hook)", () => {
  const NUDGE = resolve(__dirname, "../../../bin/codewiki-drift-nudge.mjs");
  let cwd: string;

  beforeEach(async () => {
    cwd = await scratchDir("drift-nudge-");
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  function runNudge(env: NodeJS.ProcessEnv = process.env): {
    status: number | null;
    stdout: string;
    stderr: string;
  } {
    const result = spawnSync(process.execPath, [NUDGE, cwd], {
      encoding: "utf8",
      timeout: 30_000,
      env,
    });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  it("nudges (and exits 0) when dirty files are cited by wiki pages", async () => {
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(join(cwd, ".codewiki"), { recursive: true });
    await writeFile(join(cwd, "src", "auth.ts"), "export const a = 1;\n", "utf8");
    await writeFile(
      join(cwd, ".codewiki", "index.json"),
      JSON.stringify({
        version: 3,
        pages: [
          {
            id: "X",
            slug: "login-handling",
            path: "login-handling.mdx",
            title: "Login handling",
            references: ["src/auth.ts"],
          },
        ],
      }),
      "utf8",
    );
    execSync("git init -q", { cwd });
    execSync("git add -A", { cwd });
    execSync('git -c user.email=t@t -c user.name=t commit -q -m init', { cwd });
    await writeFile(join(cwd, "src", "auth.ts"), "export const a = 2;\n", "utf8");

    const { status, stdout } = runNudge();
    expect(status).toBe(0);
    expect(stdout).toContain("Login handling");
    expect(stdout).toContain("codewiki-drift-repair");
  });

  it("stays silent (and exits 0) on a clean tree and outside a git repo", async () => {
    // Not a git repo, no wiki: nothing to say, never an error.
    expect(runNudge().stdout).toBe("");

    // A repo with a clean tree: silent too.
    execSync("git init -q", { cwd });
    execSync('git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init', { cwd });
    expect(runNudge().stdout).toBe("");
  });

  it("reads an out-of-repo wiki from the paired env configuration", async () => {
    const wikiDir = await scratchDir("drift-nudge-wiki-");
    try {
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src", "auth.ts"), "export const a = 1;\n", "utf8");
      await writeFile(
        join(wikiDir, "index.json"),
        JSON.stringify({
          version: 3,
          pages: [
            {
              id: "X",
              slug: "login-handling",
              path: "login-handling.mdx",
              title: "External login handling",
              references: ["src/auth.ts"],
            },
          ],
        }),
        "utf8",
      );
      execSync("git init -q", { cwd });
      execSync("git add -A", { cwd });
      execSync('git -c user.email=t@t -c user.name=t commit -q -m init', { cwd });
      await writeFile(join(cwd, "src", "auth.ts"), "export const a = 2;\n", "utf8");

      const result = runNudge({
        ...process.env,
        CODEWIKI_TARGET: cwd,
        CODEWIKI_WIKI_DIR: wikiDir,
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("External login handling");
      expect(result.stdout).toContain(join(wikiDir, "login-handling.mdx"));
      expect(result.stderr).not.toContain("codewiki: invalid target configuration");
      expect(result.stderr).not.toContain("cannot read the configured wiki");
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("refuses a configured wiki dir that holds the source root, as the agent adapter does", async () => {
    // The pairing rule the nudge's own copy had lost: a wiki dir that is the
    // source root (or contains it) is no wiki CodeWiki can own.
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "auth.ts"), "export const a = 1;\n", "utf8");
    await writeFile(
      join(cwd, "index.json"),
      JSON.stringify({
        version: 3,
        pages: [{ id: "X", slug: "a", path: "a.mdx", title: "Inside the source", references: ["src/auth.ts"] }],
      }),
      "utf8",
    );
    execSync("git init -q", { cwd });
    execSync("git add -A", { cwd });
    execSync('git -c user.email=t@t -c user.name=t commit -q -m init', { cwd });
    await writeFile(join(cwd, "src", "auth.ts"), "export const a = 2;\n", "utf8");

    const result = runNudge({ ...process.env, CODEWIKI_TARGET: cwd, CODEWIKI_WIKI_DIR: cwd });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("codewiki: invalid target configuration");
    expect(result.stderr).toContain(`is CODEWIKI_TARGET ${cwd} or contains it`);
  });

  it("diagnoses a missing configured wiki without blocking the hook", () => {
    const missing = join(cwd, "missing-wiki");
    const result = runNudge({
      ...process.env,
      CODEWIKI_TARGET: cwd,
      CODEWIKI_WIKI_DIR: missing,
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(
      `cannot read the configured wiki routing map at ${join(missing, "index.json")}`,
    );
  });
});
