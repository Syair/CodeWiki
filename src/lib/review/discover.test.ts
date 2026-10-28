import { execFile as execFileCb } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";
import { scratchDir } from "@/test/scratch-dir";

import { discoverCandidates } from "./discover";
import { openReviewSnapshot, ReviewSnapshotError, withReviewSnapshot } from "./snapshot";
import type { ReviewDiscovery, ReviewRequest } from "./types";

const execFile = promisify(execFileCb);

/**
 * Each case builds a small repository and checks out two or three detached
 * worktrees, a few seconds under a loaded Windows runner.
 */
const SLOW = 60_000;

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type Repo = { root: string; git(...args: string[]): Promise<string>; write(files: Record<string, string>): Promise<void>; commit(message: string): Promise<string> };

async function repo(): Promise<Repo> {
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
function page(title: string, cites: string[], role?: "area" | "category"): string {
  const citations = cites
    .map((c) => {
      const [path, symbol] = c.split("#");
      return symbol ? `<Citation path="${path}" symbol="${symbol}" />` : `<Citation path="${path}" />`;
    })
    .join("\n\n");
  return `---\ntitle: ${title}\ntype: flow\n${role ? `role: ${role}\n` : ""}generated_at_sha: abc1234\n---\n\n${title}.\n\n${citations}\n`;
}

const target = (root: string) => ({ cwd: root, wikiDir: join(root, ".codewiki") });
const commits = (before: string, head: string): ReviewRequest => ({ comparison: "commits", before, head });
const keys = (d: ReviewDiscovery) => d.candidates.map((c) => c.unit.key);
const find = (d: ReviewDiscovery, key: string) => d.candidates.find((c) => c.unit.key === key);

/**
 * The session-lifecycle shape: the server's TTL and the client's renewal
 * interval share no import and no name. Only a Page that describes both
 * connects them.
 */
async function sessionRepo(opts: { wiki?: boolean } = {}) {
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

describe("discoverCandidates", () => {
  it(
    "finds the unchanged side of a Shared Page, and loses it when the source is off",
    async () => {
      const r = await sessionRepo();
      const on = await withReviewSnapshot(target(r.root), commits(r.before, r.head), (open) => discoverCandidates(open));
      const interval = find(on, "src/renewal.ts#INTERVAL");
      expect(interval?.sources).toEqual(["shared-page"]);
      expect(interval?.triggers).toEqual(["src/session.ts#createSession"]);
      const evidence = interval?.evidence[0];
      expect(evidence?.source === "shared-page" && evidence.page.slug).toBe("session-lifecycle");

      const off = await withReviewSnapshot(target(r.root), commits(r.before, r.head), (open) =>
        discoverCandidates(open, { sources: { "shared-page": false } }),
      );
      expect(find(off, "src/renewal.ts#INTERVAL")).toBeUndefined();
      expect(off.sources.find((s) => s.source === "shared-page")?.status).toBe("disabled");
    },
    SLOW,
  );

  it(
    "never lists an Area's References as a Shared Page",
    async () => {
      const r = await sessionRepo();
      const d = await withReviewSnapshot(target(r.root), commits(r.before, r.head), (open) => discoverCandidates(open));
      // The Area cites both files whole; only the content Page's symbol shows up.
      expect(keys(d)).not.toContain("src/renewal.ts");
      expect(d.candidates.flatMap((c) => c.evidence).every((e) => e.source !== "shared-page" || e.page.slug !== "everything")).toBe(true);
    },
    SLOW,
  );

  it(
    "keeps the import and name sources and the whole change list without a wiki",
    async () => {
      const r = await sessionRepo({ wiki: false });
      const d = await withReviewSnapshot(target(r.root), commits(r.before, r.head), (open) => discoverCandidates(open));
      const login = find(d, "src/login.ts#login");
      expect(login?.sources).toEqual(["import", "occurrence"]);
      expect(d.sources.find((s) => s.source === "shared-page")?.status).toBe("unavailable");
      expect(d.changes.map((c) => c.path)).toEqual(["src/session.ts"]);
    },
    SLOW,
  );

  it(
    "lists a same-named local as a name hit and merges repeated sources without losing them",
    async () => {
      const r = await repo();
      await r.write({
        "src/config.ts": "export function limit() {\n  return 1;\n}\n",
        "src/other.ts": "export function other() {\n  const limit = 3;\n  return limit;\n}\n",
        "src/use.ts": 'import { limit } from "./config";\nexport function use() {\n  return limit();\n}\n',
        ".codewiki/a.mdx": page("A", ["src/config.ts#limit", "src/use.ts#use"]),
        ".codewiki/b.mdx": page("B", ["src/config.ts#limit", "src/use.ts#use"]),
      });
      const before = await r.commit("first");
      await r.write({ "src/config.ts": "export function limit() {\n  return 2;\n}\n" });
      const head = await r.commit("raise");
      const d = await withReviewSnapshot(target(r.root), commits(before, head), (open) => discoverCandidates(open));

      const local = find(d, "src/other.ts#other");
      expect(local?.sources).toEqual(["occurrence"]);
      expect(local?.evidence.every((e) => e.source === "occurrence" && e.name === "limit")).toBe(true);

      const use = find(d, "src/use.ts#use");
      expect(use?.sources).toEqual(["import", "occurrence", "shared-page"]);
      const pages = use?.evidence.flatMap((e) => (e.source === "shared-page" ? [e.page.slug] : []));
      expect(pages?.sort()).toEqual(["a", "b"]);
      // Three sources outrank one.
      expect(d.candidates[0].unit.key).toBe("src/use.ts#use");
    },
    SLOW,
  );

  it(
    "lists an unchanged symbol inside a changed file, and a line-range Reference outside the hunks",
    async () => {
      const r = await repo();
      await r.write({
        "src/store.ts": "export function get() {\n  return 1;\n}\n\nexport function set() {\n  return 2;\n}\n",
        "src/table.yaml": "a: 1\nb: 2\nc: 3\nd: 4\ne: 5\n",
        ".codewiki/store.mdx": page("Store", ["src/store.ts#get", "src/store.ts#set"]),
        ".codewiki/table.mdx": `---\ntitle: Table\ntype: flow\ngenerated_at_sha: abc1234\n---\n\nT.\n\n<Citation path="src/table.yaml" lines={[1, 1]} />\n\n<Citation path="src/table.yaml" lines={[5, 5]} />\n`,
      });
      const before = await r.commit("first");
      await r.write({
        "src/store.ts": "export function get() {\n  return 1;\n}\n\nexport function set() {\n  return 20;\n}\n",
        "src/table.yaml": "a: 10\nb: 2\nc: 3\nd: 4\ne: 5\n",
      });
      const head = await r.commit("change");
      const d = await withReviewSnapshot(target(r.root), commits(before, head), (open) => discoverCandidates(open));
      expect(find(d, "src/store.ts#get")?.sources).toContain("shared-page");
      expect(find(d, "src/store.ts#set")).toBeUndefined();
      expect(find(d, "src/table.yaml#L5-5")?.sources).toEqual(["shared-page"]);
      expect(find(d, "src/table.yaml#L1-1")).toBeUndefined();
      expect(d.changes.find((c) => c.path === "src/table.yaml")?.unanalyzed.length).toBeGreaterThan(0);
    },
    SLOW,
  );

  it(
    "reaches through a renamed file's old path and a deleted file, and lists a removed name's remaining uses",
    async () => {
      const r = await repo();
      await r.write({
        "src/old.ts": "export function moved() {\n  return 1;\n}\n",
        "src/gone.ts": "export function vanish() {\n  return 1;\n}\n",
        "src/keep.ts": "export function keep() {\n  return 1;\n}\n",
        "src/caller.ts": "export function caller() {\n  return vanish();\n}\n",
        ".codewiki/moved.mdx": page("Moved", ["src/old.ts#moved", "src/keep.ts#keep"]),
        ".codewiki/gone.mdx": page("Gone", ["src/gone.ts#vanish", "src/caller.ts#caller"]),
      });
      const before = await r.commit("first");
      await r.git("mv", "src/old.ts", "src/new.ts");
      await r.write({ "src/new.ts": "export function moved() {\n  return 2;\n}\n" });
      await r.git("rm", "--quiet", "src/gone.ts");
      const head = await r.commit("move and delete");
      const d = await withReviewSnapshot(target(r.root), commits(before, head), (open) => discoverCandidates(open));
      expect(d.changes.find((c) => c.path === "src/new.ts")).toMatchObject({ status: "renamed", oldPath: "src/old.ts" });
      expect(find(d, "src/keep.ts#keep")?.triggers).toEqual(["src/old.ts#moved"]);
      const caller = find(d, "src/caller.ts#caller");
      expect(caller?.sources).toEqual(["occurrence", "shared-page"]);
      expect(caller?.triggers).toContain("src/gone.ts#vanish");
    },
    SLOW,
  );

  it(
    "reads the pinned commits, not the checkout, and leaves the person's files and branch alone",
    async () => {
      const r = await sessionRepo();
      const first = await withReviewSnapshot(target(r.root), commits(r.before, r.head), (open) => discoverCandidates(open));
      // A dirty edit and a moved branch must not reach a snapshot of the same commits.
      await r.write({ "src/renewal.ts": "export const INTERVAL = 99;\n" });
      await r.git("branch", "-f", "elsewhere", r.before);
      const second = await withReviewSnapshot(target(r.root), commits(r.before, r.head), (open) => discoverCandidates(open));
      expect(second.snapshot.id).toBe(first.snapshot.id);
      expect(keys(second)).toEqual(keys(first));
      expect(second.candidates.map((c) => c.id)).toEqual(first.candidates.map((c) => c.id));
      expect(await readFile(join(r.root, "src/renewal.ts"), "utf8")).toBe("export const INTERVAL = 99;\n");
      expect(await r.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
      expect(await r.git("worktree", "list", "--porcelain")).not.toContain("detached");
    },
    SLOW,
  );
});

describe("openReviewSnapshot", () => {
  it(
    "compares a branch from its merge-base and says so",
    async () => {
      const r = await repo();
      await r.write({ "a.ts": "export const a = 1;\n" });
      const base = await r.commit("base");
      await r.git("checkout", "--quiet", "-b", "topic");
      await r.write({ "a.ts": "export const a = 2;\n" });
      const topic = await r.commit("topic");
      await r.git("checkout", "--quiet", "main");
      await r.write({ "b.ts": "export const b = 1;\n" });
      await r.commit("main moves on");
      const open = await openReviewSnapshot(target(r.root), { comparison: "branch", base: "main", head: "topic" });
      try {
        expect(open.snapshot.comparison).toBe("branch");
        expect(open.snapshot.before).toBe(base);
        expect(open.snapshot.head).toBe(topic);
        expect(open.snapshot.requested).toEqual({ base: "main", head: "topic" });
      } finally {
        await open.release();
        await open.release();
      }
      expect(await r.git("worktree", "list", "--porcelain")).not.toContain("detached");
    },
    SLOW,
  );

  it(
    "refuses an unknown revision and unrelated histories with their reasons",
    async () => {
      const r = await repo();
      await r.write({ "a.ts": "1\n" });
      await r.commit("one");
      await r.git("checkout", "--quiet", "--orphan", "lonely");
      await r.write({ "a.ts": "2\n" });
      await r.commit("two");
      await expect(openReviewSnapshot(target(r.root), { comparison: "branch", base: "main", head: "nope" })).rejects.toMatchObject({ code: "not-a-revision" });
      const unrelated = openReviewSnapshot(target(r.root), { comparison: "branch", base: "main", head: "lonely" });
      await expect(unrelated).rejects.toBeInstanceOf(ReviewSnapshotError);
      await expect(unrelated).rejects.toMatchObject({ code: "no-merge-base" });
    },
    SLOW,
  );

  it(
    "releases what it checked out when cancelled",
    async () => {
      const r = await sessionRepo();
      const controller = new AbortController();
      controller.abort();
      await expect(openReviewSnapshot(target(r.root), commits(r.before, r.head), { signal: controller.signal })).rejects.toMatchObject({ code: "cancelled" });
      expect(await r.git("worktree", "list", "--porcelain")).not.toContain("detached");
    },
    SLOW,
  );
});
