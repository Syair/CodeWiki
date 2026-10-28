/**
 * Small git repositories for Review tests: each builds commits in a scratch
 * directory, and {@link sessionRepo} is the shape where only a Page connects
 * two files. Not collected as a test (no `.test.ts` suffix).
 */

import { execFile as execFileCb } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { scratchDir } from "@/test/scratch-dir";
import type { ReviewRequest } from "./types";

const execFile = promisify(execFileCb);

/**
 * Each case builds a small repository and checks out two or three detached
 * worktrees, a few seconds under a loaded Windows runner.
 */
export const SLOW = 60_000;

const roots: string[] = [];
/** Remove every repository {@link repo} made; call from `afterEach`. */
export async function removeRepos(): Promise<void> {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
}

export type Repo = { root: string; git(...args: string[]): Promise<string>; write(files: Record<string, string>): Promise<void>; commit(message: string): Promise<string> };

export async function repo(): Promise<Repo> {
  const root = await scratchDir("codewiki-review-");
  roots.push(root);
  const git = async (...args: string[]) =>
    (await execFile("git", ["-c", "user.email=t@codewiki", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: root, windowsHide: true })).stdout.trim();
  await git("init", "--quiet", "--initial-branch=main");
  return {
    root,
    git,
    async write(files) {
      for (const [path, text] of Object.entries(files)) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), text, "utf8");
      }
    },
    async commit(message) {
      await git("add", "-A");
      await git("commit", "--quiet", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    },
  };
}

/** A Page citing `cites` (path#symbol or path) in its body. */
export function page(title: string, cites: string[], role?: "area" | "category"): string {
  const citations = cites
    .map((c) => {
      const [path, symbol] = c.split("#");
      return symbol ? `<Citation path="${path}" symbol="${symbol}" />` : `<Citation path="${path}" />`;
    })
    .join("\n\n");
  return `---\ntitle: ${title}\ntype: flow\n${role ? `role: ${role}\n` : ""}generated_at_sha: abc1234\n---\n\n${title}.\n\n${citations}\n`;
}

export const target = (root: string) => ({ cwd: root, wikiDir: join(root, ".codewiki") });
export const commits = (before: string, head: string): ReviewRequest => ({ comparison: "commits", before, head });

/**
 * The session-lifecycle shape: the server's TTL and the client's renewal
 * interval share no import and no name. Only a Page that describes both
 * connects them.
 */
export async function sessionRepo(opts: { wiki?: boolean } = {}) {
  const r = await repo();
  await r.write({
    "src/session.ts": "export function createSession(user: string) {\n  return { user, expiresAt: 30 };\n}\n",
    "src/renewal.ts": "export const INTERVAL = 25;\nexport function renew() {\n  return INTERVAL;\n}\n",
    "src/login.ts": 'import { createSession } from "./session";\nexport function login(user: string) {\n  return createSession(user);\n}\n',
    ...(opts.wiki === false
      ? {}
      : {
          ".codewiki/session-lifecycle.mdx": page("Session lifecycle", ["src/session.ts#createSession", "src/renewal.ts#INTERVAL"]),
          ".codewiki/everything.mdx": page("Everything", ["src/session.ts", "src/renewal.ts", "src/login.ts"], "area"),
        }),
  });
  const before = await r.commit("first");
  await r.write({ "src/session.ts": "export function createSession(user: string) {\n  return { user, expiresAt: 15 };\n}\n" });
  const head = await r.commit("shorten");
  return { ...r, before, head };
}
