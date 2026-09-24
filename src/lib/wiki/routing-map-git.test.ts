/**
 * The committed Routing map under real git (ADR-0013 amendment, 2026-09-23).
 *
 * Teams keep the wiki in a repository and every wiki update arrives by PR, so
 * what matters is how `index.json` behaves across branches, merges and fresh
 * clones — not just what one process writes. Each test drives a scratch
 * repository with the git binary itself; git runs without a shell and with
 * `core.autocrlf` pinned per repository, so the same assertions hold on
 * Windows and Linux.
 */

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { contentHash } from "@/lib/drift/hash";
import { resolveSymbol } from "@/lib/drift/symbol-index";
import { capabilitySearchHits } from "./capability-search";
import { routingMapPath } from "./layout";
import {
  buildRoutingMap,
  citingPagesFor,
  loadOrBuildRoutingMap,
  loadOrBuildRoutingMapReadOnly,
  loadRoutingMap,
  pageInputsFromDisk,
  serializeRoutingMap,
  writeRoutingMap,
} from "./routing-map";
import { pageCorpusFingerprint } from "./search-index";
import { ensureWikiDirHygiene } from "./wiki-dir-hygiene";
import { writePage } from "./write";

const run = promisify(execFile);
const GIT_TIMEOUT = 120_000;

type GitResult = { code: number; stdout: string; stderr: string };

/**
 * Git with a fixed identity, no signing, and the repository's own exclude file
 * standing in for the machine's global one. Resolves on every exit code: a
 * merge conflict is an expected outcome here, not an error.
 */
async function git(cwd: string, ...args: string[]): Promise<GitResult> {
  const config = [
    "-c", "user.email=test@codewiki",
    "-c", "user.name=codewiki-test",
    "-c", "commit.gpgsign=false",
    "-c", `core.excludesFile=${join(cwd, ".git", "info", "exclude")}`,
  ];
  try {
    const { stdout, stderr } = await run("git", [...config, ...args], { cwd });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const failed = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failed.code === "number" ? failed.code : 1,
      stdout: failed.stdout ?? "",
      stderr: failed.stderr ?? "",
    };
  }
}

async function gitOk(cwd: string, ...args: string[]): Promise<string> {
  const result = await git(cwd, ...args);
  if (result.code !== 0) {
    throw new Error(`git ${args.join(" ")} exited ${result.code}: ${result.stderr}${result.stdout}`);
  }
  return result.stdout;
}

const lines = (text: string) => text.split(/\r?\n/).filter(Boolean);

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    await rm(roots.pop()!, { recursive: true, force: true });
  }
});

async function scratchDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

/** A repository whose own line-ending policy cannot be the machine's. */
async function initRepo(dir: string): Promise<void> {
  await gitOk(dir, "init", "-q", "-b", "main");
  await gitOk(dir, "config", "core.autocrlf", "false");
}

async function commitAll(dir: string, message: string): Promise<void> {
  await gitOk(dir, "add", "-A");
  await gitOk(dir, "commit", "-q", "-m", message);
}

/** A Page with an explicit purpose, so a prose edit changes nothing in the map. */
function page(id: string, title: string, prose: string, refs: readonly string[] = []): string {
  return [
    "---",
    `id: ${id}`,
    `title: ${title}`,
    "type: module",
    `purpose: What ${title} does.`,
    "generated_at_sha: abc1234",
    ...(refs.length === 0
      ? ["references: []"]
      : ["references:", ...refs.flatMap((path) => ["  - kind: file", `    path: ${path}`])]),
    "---",
    "",
    `# ${title}`,
    "",
    prose,
    "",
  ].join("\n");
}

type Tail = (wikiDir: string) => Promise<void>;

/**
 * The wiki-dir side of a Publication write (ADR-0047) as it is now: keep the
 * git hygiene, rebuild the map. Publication itself also anchors and gates the
 * Page, which these tests do not need; `publication.test.ts` pins that the
 * integrator runs exactly this tail.
 */
const currentTail: Tail = async (wikiDir) => {
  await ensureWikiDirHygiene(wikiDir);
  await writeRoutingMap(wikiDir);
};

/**
 * The pre-amendment tail, reproduced byte for byte: the same map with the
 * stat-time corpus fingerprint spread onto its end, rewritten on every write.
 */
const legacyTail: Tail = async (wikiDir) => {
  const map = buildRoutingMap(await pageInputsFromDisk(wikiDir));
  const legacy = { ...map, corpusFingerprint: await pageCorpusFingerprint(wikiDir) };
  await writeFile(routingMapPath(wikiDir), JSON.stringify(legacy, null, 2) + "\n", "utf8");
};

async function publishPage(
  wikiDir: string,
  slug: string,
  source: string,
  tail: Tail,
): Promise<void> {
  await writePage(slug, source, { wikiDir, overwrite: true });
  await tail(wikiDir);
}

/**
 * Two wiki PRs from one base: `left` and `right` each publish one edit, then
 * `right` merges `left`. The wiki dir is the repository root — the Wiki
 * repository shape a team uses.
 */
async function twoBranches(
  tail: Tail,
  base: Record<string, string>,
  left: [slug: string, source: string],
  right: [slug: string, source: string],
): Promise<{ repo: string; merge: GitResult; conflicted: string[] }> {
  const repo = await scratchDir("wiki-merge-");
  await initRepo(repo);
  for (const [slug, source] of Object.entries(base)) {
    await writePage(slug, source, { wikiDir: repo, overwrite: true });
  }
  await tail(repo);
  await commitAll(repo, "base");

  await gitOk(repo, "switch", "-q", "-c", "left");
  await publishPage(repo, ...left, tail);
  await commitAll(repo, "left");

  await gitOk(repo, "switch", "-q", "-c", "right", "main");
  await publishPage(repo, ...right, tail);
  await commitAll(repo, "right");

  const merge = await git(repo, "merge", "--no-edit", "left");
  const conflicted = lines(await gitOk(repo, "diff", "--name-only", "--diff-filter=U"));
  return { repo, merge, conflicted };
}

const BASE = {
  alpha: page("ALPHA", "Alpha", "Alpha prose.", ["src/a.ts"]),
  beta: page("BETA", "Beta", "Beta prose.", ["src/b.ts"]),
};

describe("two wiki PRs that edit the prose of different Pages", () => {
  it("conflicted in index.json under the old stat-time fingerprint", async () => {
    const { repo, merge, conflicted } = await twoBranches(
      legacyTail,
      BASE,
      ["alpha", page("ALPHA", "Alpha", "Alpha prose, revised on the left.", ["src/a.ts"])],
      ["beta", page("BETA", "Beta", "Beta prose, revised on the right.", ["src/b.ts"])],
    );
    // The reproduction: nothing either PR said about the wiki collided, yet
    // the merge stops on one hunk, the fingerprint line both of them rewrote.
    expect(merge.code).not.toBe(0);
    expect(conflicted).toEqual(["index.json"]);
    const markers = (await readFile(join(repo, "index.json"), "utf8")).match(/^<<<<<<< /gm);
    expect(markers).toHaveLength(1);
  }, GIT_TIMEOUT);

  it("merges cleanly now, and the merged map is still the map of the merged Pages", async () => {
    const { repo, merge, conflicted } = await twoBranches(
      currentTail,
      BASE,
      ["alpha", page("ALPHA", "Alpha", "Alpha prose, revised on the left.", ["src/a.ts"])],
      ["beta", page("BETA", "Beta", "Beta prose, revised on the right.", ["src/b.ts"])],
    );
    expect(merge.code).toBe(0);
    expect(conflicted).toEqual([]);
    // Neither PR touched index.json at all: a prose edit leaves its bytes as they were.
    expect(lines(await gitOk(repo, "log", "--format=%s", "--", "index.json"))).toEqual(["base"]);
    const committed = await readFile(join(repo, "index.json"), "utf8");
    expect(serializeRoutingMap(buildRoutingMap(await pageInputsFromDisk(repo)))).toBe(committed);
  }, GIT_TIMEOUT);
});

describe("two wiki PRs that cite the same file", () => {
  it("conflict only in index.json, and a rebuild resolves it", async () => {
    const { repo, merge, conflicted } = await twoBranches(
      currentTail,
      BASE,
      ["alpha", page("ALPHA", "Alpha", "Alpha prose.", ["src/a.ts", "src/schema.ts"])],
      ["beta", page("BETA", "Beta", "Beta prose.", ["src/b.ts", "src/schema.ts"])],
    );
    // The honest scope: both PRs changed the reverse-index entry for one file.
    expect(merge.code).not.toBe(0);
    expect(conflicted).toEqual(["index.json"]);

    // The conflict rule: never hand-merge index.json. The Pages merged, so
    // rebuild from them — what the next write does until a CLI exists.
    expect(await loadRoutingMap(repo)).toBeNull();
    const rebuilt = await writeRoutingMap(repo);
    expect(rebuilt.byFile["src/schema.ts"]).toEqual(["ALPHA", "BETA"]);
    await gitOk(repo, "add", "index.json");
    await gitOk(repo, "commit", "-q", "--no-edit");

    expect(await gitOk(repo, "status", "--porcelain")).toBe("");
    const committed = await readFile(join(repo, "index.json"), "utf8");
    expect(committed).toBe(serializeRoutingMap(rebuilt));
    // Deterministic: rebuilding again, anywhere, yields the same bytes.
    expect(serializeRoutingMap(await writeRoutingMap(repo))).toBe(committed);
    expect(await readFile(join(repo, "index.json"), "utf8")).toBe(committed);
  }, GIT_TIMEOUT);
});

describe.each([
  { autocrlf: "false", attributes: true },
  { autocrlf: "true", attributes: true },
  // A wiki whose .gitattributes block was removed: a CRLF checkout of every
  // text file, which the map comparison must see through.
  { autocrlf: "true", attributes: false },
])("a fresh clone (core.autocrlf=$autocrlf, wiki .gitattributes: $attributes)", ({ autocrlf, attributes }) => {
  it("reads the wiki and leaves git status clean", async () => {
    const origin = await scratchDir("wiki-origin-");
    await initRepo(origin);
    for (const [slug, source] of Object.entries(BASE)) {
      await writePage(slug, source, { wikiDir: origin, overwrite: true });
    }
    await currentTail(origin);
    if (!attributes) await rm(join(origin, ".gitattributes"));
    await commitAll(origin, "wiki");

    const parent = await scratchDir("wiki-clone-");
    const clone = join(parent, "wiki");
    await gitOk(parent, "clone", "-q", "-c", `core.autocrlf=${autocrlf}`, origin, clone);
    const checkedOut = await readFile(join(clone, "index.json"), "utf8");
    expect(checkedOut.includes("\r\n")).toBe(autocrlf === "true" && !attributes);

    // Every kind of reader: the persisted load-or-build (records its key),
    // the read-only one, and a reverse-index lookup.
    const persisted = await loadOrBuildRoutingMap(clone);
    expect(persisted.pages.map((entry) => entry.slug)).toEqual(["alpha", "beta"]);
    expect(await loadOrBuildRoutingMapReadOnly(clone)).toEqual(persisted);
    expect(await citingPagesFor(clone, "src/a.ts")).toMatchObject([{ id: "ALPHA" }]);

    expect(await readFile(join(clone, "index.json"), "utf8")).toBe(checkedOut);
    expect(await gitOk(clone, "status", "--porcelain")).toBe("");
    // The trust key exists, and git ignores it.
    expect(lines(await gitOk(clone, "status", "--porcelain", "--ignored"))).toEqual(["!! .cache/"]);
  }, GIT_TIMEOUT);
});

describe("capability search on a fresh clone", () => {
  const CART_V1 = [
    "export function cartTotal(items: number[]): number {",
    "  return items.reduce((sum, price) => sum + price, 0);",
    "}",
    "",
    "export function cartLabel(count: number): string {",
    "  return `${count} items`;",
    "}",
    "",
  ].join("\n");
  const CART_V2 = CART_V1.replace(
    "return items.reduce((sum, price) => sum + price, 0);",
    "return Math.round(items.reduce((sum, price) => sum + price, 0));",
  );

  async function capability(symbol: string, purpose: string): Promise<string[]> {
    const resolved = (await resolveSymbol(CART_V1, "typescript", symbol))!;
    return [
      "  - path: src/cart.ts",
      `    symbol: ${symbol}`,
      `    purpose: ${purpose}`,
      "    status: exported",
      `    body_hash: "${contentHash(resolved.text)}"`,
      `    signature_hash: "${contentHash(resolved.signature)}"`,
    ];
  }

  it.each(["false", "true"])(
    "flags a Stale Capability from the committed hashes (core.autocrlf=%s)",
    async (autocrlf) => {
      // The in-repo shape: code and `.codewiki/` in one repository.
      const origin = await scratchDir("cap-origin-");
      await initRepo(origin);
      await mkdir(join(origin, "src"), { recursive: true });
      await writeFile(join(origin, "src", "cart.ts"), CART_V1, "utf8");
      const wikiDir = join(origin, ".codewiki");
      const source = [
        "---",
        "id: CART",
        "title: Cart module",
        "type: module",
        "purpose: Cart arithmetic and labels.",
        "generated_at_sha: abc1234",
        "references:",
        "  - kind: file",
        "    path: src/cart.ts",
        "capabilities:",
        ...(await capability("cartTotal", "sum the cart price total")),
        ...(await capability("cartLabel", "format the cart item count label")),
        "---",
        "",
        "# Cart module",
        "",
        "Cart prose.",
        "",
      ].join("\n");
      await publishPage(wikiDir, "cart-module", source, currentTail);
      await commitAll(origin, "code and wiki");

      // The code moves on after the Page was written; the wiki does not.
      await writeFile(join(origin, "src", "cart.ts"), CART_V2, "utf8");
      await commitAll(origin, "round the total");

      const committed = await readFile(join(wikiDir, "index.json"), "utf8");
      expect(committed).toContain('"body_hash"');
      expect(committed).toContain('"signature_hash"');

      const parent = await scratchDir("cap-clone-");
      const clone = join(parent, "code");
      await gitOk(parent, "clone", "-q", "-c", `core.autocrlf=${autocrlf}`, origin, clone);
      const cloneWiki = join(clone, ".codewiki");

      // A persisted read first: it verifies the committed map against the
      // clone's Pages without rewriting it, so the search below answers from
      // the committed file and its hashes.
      await loadOrBuildRoutingMap(cloneWiki);
      const hits = await capabilitySearchHits(clone, cloneWiki, "cart");
      const bySymbol = Object.fromEntries(hits.map((hit) => [hit.symbol, hit]));
      expect(bySymbol.cartTotal).toMatchObject({ driftState: "stale", stale: true });
      expect(bySymbol.cartLabel).toMatchObject({ driftState: "fresh", stale: false });

      expect(await gitOk(clone, "status", "--porcelain")).toBe("");
    },
    GIT_TIMEOUT,
  );
});
