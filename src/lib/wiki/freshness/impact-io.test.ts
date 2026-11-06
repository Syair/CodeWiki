import { exec as execCb } from "node:child_process";
import { mkdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { systemGit, TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import { GIT_FAILED } from "@/lib/git-internal";
import { loadImportGraph } from "@/lib/wiki/code-graph/graph-source";
import { loadOrBuildRoutingMap } from "@/lib/wiki/store/routing-map";
import { checkDriftForPaths } from "./affected";
import { captureReferenceHashes } from "@/lib/drift/capture";
import { planImpact } from "./impact";
import {
  changedFiles,
  declarationReach,
  gatherImpactInput,
  mostSpecific,
  planBetween,
  resolveRevision,
  withoutComments,
} from "./impact-io";
import { createFakeGit } from "@/test/fake-git";
import { scratchDir } from "@/test/scratch-dir";

// Spies over the real drift sweep and graph build, so the ceiling test can see
// that a bounded plan never ran them; a plan id alone cannot, since the
// bounded and full readings plan the same fallback by design.
vi.mock("./affected", async (orig) => {
  const m = await orig<typeof import("./affected")>();
  return { ...m, checkDriftForPaths: vi.fn(m.checkDriftForPaths) };
});
vi.mock("@/lib/wiki/code-graph/graph-source", async (orig) => {
  const m = await orig<typeof import("@/lib/wiki/code-graph/graph-source")>();
  return { ...m, loadImportGraph: vi.fn(m.loadImportGraph) };
});

const exec = promisify(execCb);

async function git(cwd: string, args: string): Promise<string> {
  const { stdout } = await exec(
    `git -c user.email=test@codewiki -c user.name=codewiki-test -c commit.gpgsign=false ${args}`,
    { cwd },
  );
  return stdout.trim();
}

describe("withoutComments", () => {
  it("drops line and block comments but keeps a URL in a string", () => {
    const text = 'const a = 1; // one\n/* block\n */ const url = "https://example.test"; // two';
    expect(withoutComments(text, "typescript")).toBe('const a = 1; \n const url = "https://example.test"; ');
  });

  it("drops Python comments", () => {
    expect(withoutComments("x = 1  # one\n# two\ny = 2", "python")).toBe("x = 1  \n\ny = 2");
  });

  // Each pair differs only in code after a comment marker inside a literal:
  // a cut there would make the two compare equal and hide the change.
  it.each([
    ["a block opener in a string", 'function f() { const g = "src/*"; return g + x; /* note */ }', "x", "y"],
    ["a block opener and closer in two strings", 'const g = ["src/*", x, "*/y"];', "x", "z"],
    ["a line marker in a string", 'function sep() { return "a // b" + x; }', "x", "y"],
    ["a line marker straight after a word", 'return "a//b" + x;', "x", "y"],
    ["a URL with three slashes in a template", "const u = `file:///fake/${remote}.git`;", "remote", "origin"],
    ["an escaped quote before the marker", 'const e = "say \\"//\\" now" + x;', "x", "y"],
  ])("keeps code after %s", (_label, text, from, to) => {
    const edited = text.replace(from, to);
    expect(withoutComments(text, "typescript")).not.toBe(withoutComments(edited, "typescript"));
    expect(withoutComments(text, "typescript")).toBe(text.replace(" /* note */", " "));
  });

  it("keeps a '#' inside a Python string, and code after it", () => {
    expect(withoutComments('s = "Issue #1" + a  # why', "python")).toBe('s = "Issue #1" + a  ');
    expect(withoutComments("x = 'a # b'; y = 1", "python")).toBe("x = 'a # b'; y = 1");
    expect(withoutComments('"""Docs # not a comment"""\nx = 1 # one', "python")).toBe('"""Docs # not a comment"""\nx = 1 ');
  });

  it("still drops a comment after a literal, and the tail of a regex literal is kept", () => {
    expect(withoutComments('const g = "src/*"; // glob', "typescript")).toBe('const g = "src/*"; ');
    expect(withoutComments("const r = /https?:\\/\\//.test(s); return y;", "typescript")).toBe(
      "const r = /https?:\\/\\//.test(s); return y;",
    );
    // A lone quote inside a regex literal opens no string: a string ends with its line.
    expect(withoutComments("const q = /'/.test(s); // c\nreturn z;", "typescript")).toBe("const q = /'/.test(s); \nreturn z;");
  });
});

describe("mostSpecific", () => {
  const containers: Record<string, string[]> = { acquire: ["Pool"], release: ["Pool"] };
  const containerOf = (name: string) => new Set(containers[name] ?? []);

  it("attributes a container's change to the member that explains it", () => {
    expect(mostSpecific({ changed: ["Pool", "acquire"], added: [], removed: [] }, containerOf)).toEqual({
      changed: ["acquire"],
      added: [],
      removed: [],
    });
  });

  it("keeps a container that changed with no member to explain it", () => {
    expect(mostSpecific({ changed: ["Pool"], added: [], removed: [] }, containerOf).changed).toEqual(["Pool"]);
  });

  it("lets an added or removed member explain its container", () => {
    expect(mostSpecific({ changed: ["Pool"], added: ["drain"], removed: [] }, () => new Set(["Pool"]))).toEqual({
      changed: [],
      added: ["drain"],
      removed: [],
    });
  });
});

const POOL = `export class Pool {
  acquire(): number {
    return 1;
  }

  release(): void {}
}

export function pick(): Pool {
  // A fresh pool.
  return new Pool();
}
`;

const USER = `import { Pool } from "./pool";

export function borrow(pool: Pool): number {
  return pool.acquire();
}

export function idle(): number {
  return 0;
}

export function lend(pool: Pool): number {
  return borrow(pool) + 1;
}
`;

const APP = `import { Pool } from "./pool";
import { lend } from "./user";

export function run(pool: Pool): number {
  return lend(pool);
}
`;

describe("declarationReach", () => {
  it("carries a changed name through the declarations that call each other", () => {
    const reach = declarationReach(
      new Map([
        ["borrow", "function borrow(p) { return p.acquire(); }"],
        ["lend", "function lend(p) { return borrow(p) + 1; }"],
        ["audit", "function audit(p) { return lend(p) && log(p); }"],
        ["idle", "function idle() { return 0; }"],
      ]),
      ["acquire"],
    );
    expect([...reach.get("borrow")!]).toEqual(["acquire"]);
    expect([...reach.get("lend")!]).toEqual(["acquire"]);
    expect([...reach.get("audit")!]).toEqual(["acquire"]);
    expect([...reach.get("idle")!]).toEqual([]);
  });

  it("terminates on mutual recursion and ignores a declaration naming itself", () => {
    const reach = declarationReach(
      new Map([
        ["even", "function even(n) { return n === 0 || odd(n - 1); }"],
        ["odd", "function odd(n) { return n !== 0 && even(n - 1) && acquire(); }"],
        ["self", "function self(n) { return self(n - 1); }"],
      ]),
      ["acquire"],
    );
    expect([...reach.get("even")!]).toEqual(["acquire"]);
    expect([...reach.get("self")!]).toEqual([]);
  });
});

// The Routing map indexes Pages by id, so a fixture Page needs one.
function pageSource(n: number, slug: string, sha: string, refs: string, body: string): string {
  return `---\nid: 01JZ${"0".repeat(20)}A${n}\ntitle: ${slug}\ntype: module\ngenerated_at_sha: ${sha}\nreferences:\n${refs}\n---\n\n${body}\n`;
}

const symbolRef = (path: string, symbol: string) => `  - kind: symbol\n    path: ${path}\n    symbol: ${symbol}`;

const NAMED = "export function oldName(): number {\n  return 1;\n}\n";

/**
 * Commit one documents the code; commit two edits a method, rewords a comment,
 * renames a file and a function, deletes, touches a config file and adds a
 * test. The wiki stays as commit one wrote it, the way the benchmark's diff
 * anchor sees it.
 */
describe("gatherImpactInput over a real revision pair", { timeout: 30_000 }, () => {
  let dir: string;
  let before: string;
  let after: string;

  beforeAll(async () => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
    dir = await scratchDir("codewiki-impact-");
    await git(dir, "init -q -b main");
    await writeFile(join(dir, "pool.ts"), POOL, "utf8");
    await writeFile(join(dir, "user.ts"), USER, "utf8");
    await writeFile(join(dir, "app.ts"), APP, "utf8");
    await writeFile(join(dir, "old.ts"), "export const legacy = 1;\n", "utf8");
    await writeFile(join(dir, "gone.ts"), "export function gone(): void {}\n", "utf8");
    await writeFile(join(dir, "named.ts"), NAMED, "utf8");
    await writeFile(join(dir, "settings.json"), '{ "size": 1 }\n', "utf8");
    await git(dir, "add -A");
    await git(dir, 'commit -q -m "code"');
    before = await git(dir, "rev-parse HEAD");

    const wiki = join(dir, ".codewiki");
    await mkdir(wiki, { recursive: true });
    const pages: [string, string, string][] = [
      ["pool-class", symbolRef("pool.ts", "Pool"), "Hands out connections."],
      ["picking", symbolRef("pool.ts", "pick"), "Builds a pool."],
      ["borrowing", symbolRef("user.ts", "borrow"), "Borrows from a pool."],
      ["idling", symbolRef("user.ts", "idle"), "Does nothing."],
      ["lending", symbolRef("user.ts", "lend"), "Lends through a borrow."],
      ["running", symbolRef("app.ts", "run"), "Runs a loan."],
      ["legacy", "  - kind: file\n    path: old.ts", "The old constant."],
      ["naming", symbolRef("named.ts", "oldName"), "Returns one."],
      ["settings", "  - kind: file\n    path: settings.json", "Pool sizing."],
    ];
    for (const [n, [slug, refs, body]] of pages.entries()) {
      // A Routing map persisted before the last Page existed: a stale index
      // that must not hide that Page from the plan.
      if (n === pages.length - 1) await loadOrBuildRoutingMap(wiki);
      const source = await captureReferenceHashes(pageSource(n, slug, before, refs, body), dir);
      await writeFile(join(wiki, `${slug}.mdx`), source, "utf8");
    }
    await git(dir, "add -A");
    await git(dir, 'commit -q -m "wiki"');
    const written = await git(dir, "rev-parse HEAD");

    await writeFile(join(dir, "pool.ts"), POOL.replace("return 1;", "return 2;").replace("// A fresh pool.", "// A brand-new pool."), "utf8");
    await rename(join(dir, "old.ts"), join(dir, "moved.ts"));
    await unlink(join(dir, "gone.ts"));
    await writeFile(join(dir, "named.ts"), NAMED.replace("oldName", "newName"), "utf8");
    await writeFile(join(dir, "settings.json"), '{ "size": 2 }\n', "utf8");
    await writeFile(join(dir, "pool.test.ts"), 'import { pick } from "./pool";\npick();\n', "utf8");
    await writeFile(join(wiki, "picking.mdx"), "edited wiki text is not a code change\n", { flag: "a" });
    await git(dir, "add -A");
    await git(dir, 'commit -q -m "change"');
    after = await git(dir, "rev-parse HEAD");
    // The wiki as commit one wrote it, on commit two's code.
    await git(dir, `checkout -q ${written} -- .codewiki`);
  }, 30_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  it("lists each change by status, symbol by symbol, outside the wiki", async () => {
    const changes = await changedFiles(dir, before, after);
    const byPath = new Map(changes.map((c) => [c.path, c]));
    expect([...byPath.keys()].sort()).toEqual(["gone.ts", "moved.ts", "named.ts", "pool.test.ts", "pool.ts", "settings.json"]);
    // The method changed; its class is not named for it, and a reworded comment changes nothing.
    expect(byPath.get("pool.ts")).toMatchObject({ status: "modified", symbols: { changed: ["acquire"], added: [], removed: [] } });
    expect(byPath.get("moved.ts")).toMatchObject({ status: "renamed", oldPath: "old.ts", symbols: { changed: [], added: [], removed: [] } });
    // A renamed function: the old name is gone and the new one appeared.
    expect(byPath.get("named.ts")).toEqual({ path: "named.ts", status: "modified", symbols: { changed: [], added: ["newName"], removed: ["oldName"] } });
    expect(byPath.get("gone.ts")).toMatchObject({ status: "deleted", symbols: { removed: ["gone"] } });
    expect(byPath.get("pool.test.ts")).toMatchObject({ status: "added" });
    // No grammar: the plan must treat it as unknown.
    expect(byPath.get("settings.json")).toMatchObject({ status: "modified", symbols: null });
  });

  it("refuses a revision that is not a hex sha", async () => {
    await expect(changedFiles(dir, "HEAD~1", after)).rejects.toThrow("two hex revisions");
  });

  it("gathers drift, prose mentions and importers, and plans from them", async () => {
    const input = await gatherImpactInput({ root: dir, wikiDir: join(dir, ".codewiki"), before, after });
    const pages = new Map(input.pages.map((p) => [p.slug, p]));
    expect(pages.get("pool-class")).toMatchObject({ direct: "stale", mentions: [], refreshable: true });
    expect(pages.get("picking")?.direct).toBe("stale");
    // Citing no changed file, a Page gives a Refresh nothing to edit from; nor does a broken citation.
    expect(pages.get("borrowing")).toMatchObject({ direct: null, refreshable: false });
    expect(pages.get("naming")).toMatchObject({ direct: "broken", refreshable: false });
    // Deleted, a test file the graph leaves out, and a language with no grammar.
    expect(input.outsideGraph).toEqual(["gone.ts", "pool.test.ts", "settings.json"]);
    expect(input.importers?.get("pool.ts")).toEqual([
      // app.ts imports pool.ts too, for the type, and names no changed symbol.
      { path: "app.ts", mentions: [], symbolMentions: {} },
      {
        path: "user.ts",
        mentions: ["acquire"],
        symbolMentions: { borrow: ["acquire"], idle: [], lend: [] },
        // lend reaches acquire through borrow.
        symbolReach: { borrow: ["acquire"], idle: [], lend: ["acquire"] },
        affected: ["borrow", "lend"],
      },
    ]);
    // The second hop looks for what the change reached in user.ts.
    expect(input.importers?.get("user.ts")).toEqual([
      {
        path: "app.ts",
        mentions: ["lend"],
        symbolMentions: { run: ["lend"] },
        symbolReach: { run: ["lend"] },
        affected: ["run"],
      },
    ]);

    const plan = planImpact({
      revision: { before, after },
      ...input,
      policy: { mode: "expanded", propagation: "direct", dependencies: "refresh" },
    });
    const selected = new Map(plan.selected.map((p) => [p.slug, p]));
    // Stale only through a member it does not cite, or through a comment: noise, still refreshed by default.
    expect(selected.get("pool-class")).toMatchObject({ reason: "direct-stale", noise: true });
    expect(selected.get("picking")).toMatchObject({ reason: "direct-stale", noise: true });
    expect(selected.get("borrowing")).toMatchObject({ reason: "dependency", confidence: 1 });
    expect(selected.get("legacy")).toMatchObject({
      reason: "direct-broken",
      evidence: [{ changedPath: "moved.ts", symbols: [], depth: 0 }],
    });
    expect(selected.get("naming")).toMatchObject({
      reason: "direct-broken",
      evidence: [{ changedPath: "named.ts", symbols: ["oldName"], depth: 0 }],
    });
    // The three stale Pages cost a call each. The dependency and the two
    // broken Pages cost none: a Refresh turns them away.
    expect(plan.estimate).toMatchObject({ agentCalls: 3, turnedAway: 3 });
    // Absent from the persisted index, found anyway. No grammar, but a
    // whole-file Reference still has a hash: drift catches it first.
    expect(selected.get("settings")).toMatchObject({ reason: "direct-stale" });
    expect(plan.changed.unsupported).toEqual(["settings.json"]);
    expect(plan.excluded.find((p) => p.slug === "idling")).toMatchObject({ reason: "below-confidence", confidence: 0.25 });
    // Direct propagation cannot see the call chain.
    expect(plan.excluded.find((p) => p.slug === "lending")).toMatchObject({ reason: "below-confidence", confidence: 0.25 });
    expect(selected.has("running")).toBe(false);

    const closure = planImpact({
      revision: { before, after },
      ...input,
      policy: { mode: "expanded", propagation: "closure", depth: 2, dependencies: "refresh" },
    });
    const reached = new Map(closure.selected.map((p) => [p.slug, p]));
    expect(reached.get("lending")).toMatchObject({ reason: "dependency", confidence: 1 });
    // Two hops away, through lend: halved, and at the bar.
    expect(reached.get("running")).toMatchObject({ reason: "dependency", confidence: 0.5 });
    expect(reached.get("running")?.evidence).toEqual([
      { changedPath: "pool.ts", symbols: ["lend"], importer: "app.ts", depth: 2 },
    ]);
    expect(closure.excluded.find((p) => p.slug === "idling")).toMatchObject({ confidence: 0.25 });

    // The default lists what the call chain reaches for review, one hop out.
    const byDefault = planImpact({ revision: { before, after }, ...input });
    expect(byDefault.review.map((p) => p.slug)).toEqual(["borrowing", "lending"]);
    expect(byDefault.selected.map((p) => p.slug)).not.toContain("borrowing");
    // Who imported the deleted file is beyond the graph, and the plan says so.
    expect(byDefault.uncertainty.join(" ")).toContain("The import graph holds no edges into gone.ts (");

    const quiet = planImpact({ revision: { before, after }, ...input, policy: { mode: "expanded", revalidateNoise: true } });
    expect(quiet.revalidate.map((p) => p.slug)).toEqual(["picking", "pool-class"]);
  });

  it("broadens when git cannot list the files the import graph is built from", async () => {
    // Read as an empty repository, the listing failure would leave every
    // change outside an empty graph and plan no fallback at all.
    const unlisted: GitPort = {
      ...systemGit,
      listFiles: async () => GIT_FAILED,
      listFilesWithShas: async () => null,
    };
    const input = await gatherImpactInput({ root: dir, wikiDir: join(dir, ".codewiki"), before, after, git: unlisted });
    expect(input.importers).toBeNull();
    expect(planImpact({ revision: { before, after }, ...input }).fallback).toBe("graph-unavailable");
  });

  it("reads no symbol, drift verdict or import edge past the changed-file ceiling, and plans the same fallback", async () => {
    const wikiDir = join(dir, ".codewiki");
    const listed = await changedFiles(dir, before, after, { wiki: ".codewiki", limit: 2 });
    expect(listed.map((c) => c.path).sort()).toEqual(["gone.ts", "moved.ts", "named.ts", "pool.test.ts", "pool.ts", "settings.json"]);
    expect(listed.every((c) => c.symbols === null)).toBe(true);

    const bounded = await gatherImpactInput({ root: dir, wikiDir, before, after, maxChangedFiles: 2 });
    expect(bounded.importers).toBeNull();
    expect(bounded.pages.every((p) => p.direct === null && p.staleRefs === undefined && p.refreshable === undefined)).toBe(true);

    const full = await gatherImpactInput({ root: dir, wikiDir, before, after });
    const policy = { maxChangedFiles: 2 };
    const fromFull = planImpact({ revision: { before, after }, ...full, policy });
    expect(fromFull.fallback).toBe("too-many-changes");
    expect(planImpact({ revision: { before, after }, ...bounded, policy }).planId).toBe(fromFull.planId);
    // `planBetween` bounds the reading by the policy it plans under: past the
    // ceiling it neither sweeps drift nor builds the import graph. The full
    // reading above ran both, so the spies do see impact-io's calls.
    expect(checkDriftForPaths).toHaveBeenCalled();
    expect(loadImportGraph).toHaveBeenCalled();
    vi.mocked(checkDriftForPaths).mockClear();
    vi.mocked(loadImportGraph).mockClear();
    expect((await planBetween({ cwd: dir, wikiDir }, before, after, policy)).planId).toBe(fromFull.planId);
    expect(checkDriftForPaths).not.toHaveBeenCalled();
    expect(loadImportGraph).not.toHaveBeenCalled();
  });
});

/**
 * A source root below the repository's top level: References are relative to
 * it, so the diff must be too, and a change outside it is no change of its.
 */
describe("changedFiles when git cannot answer", () => {
  const before = "aaaa000";
  const after = "bbbb000";
  const AFTER = "export function kept(): number {\n  return 1;\n}\n";

  it("reads a side git could not produce as unknown, never as an empty file", async () => {
    // Read as empty, the missing `before` would count `kept` as added, and an
    // added name seeds no dependent: a transient failure would stop expansion.
    const git = createFakeGit({
      changesBetween: { [`${before}..${after}`]: [{ status: "modified", path: "lib.ts" }] },
      filesAtSha: { [`${after}:lib.ts`]: AFTER },
    });

    expect(await changedFiles("/repo", before, after, { git })).toEqual([
      { path: "lib.ts", status: "modified", symbols: null },
    ]);
  });

  it("refuses to plan from a listing git could not give", async () => {
    await expect(changedFiles("/repo", before, after, { git: createFakeGit({}) })).rejects.toThrow(
      "git could not list the changes",
    );
  });

  it("tells a name that resolves to no commit apart from git failing", async () => {
    await expect(resolveRevision("/repo", "main", createFakeGit({ revisions: {} }))).rejects.toThrow(
      "names no commit",
    );
    await expect(resolveRevision("/repo", "main", createFakeGit({}))).rejects.toThrow("git could not resolve");
  });
});

describe("changedFiles under a nested source root", { timeout: 30_000 }, () => {
  let dir: string;
  let before: string;
  let after: string;

  beforeAll(async () => {
    dir = await scratchDir("codewiki-impact-nested-");
    await git(dir, "init -q -b main");
    await mkdir(join(dir, "pkg", ".codewiki"), { recursive: true });
    await writeFile(join(dir, "pkg", "lib.ts"), "export function f(): number {\n  return 1;\n}\n", "utf8");
    await writeFile(join(dir, "outside.ts"), "export const o = 1;\n", "utf8");
    await writeFile(join(dir, "pkg", ".codewiki", "p.mdx"), "---\ntitle: p\n---\n", "utf8");
    await git(dir, "add -A");
    await git(dir, 'commit -q -m "one"');
    before = await git(dir, "rev-parse HEAD");
    await writeFile(join(dir, "pkg", "lib.ts"), "export function f(): number {\n  return 2;\n}\n", "utf8");
    await writeFile(join(dir, "outside.ts"), "export const o = 2;\n", "utf8");
    await writeFile(join(dir, "pkg", ".codewiki", "p.mdx"), "---\ntitle: q\n---\n", "utf8");
    await git(dir, "add -A");
    await git(dir, 'commit -q -m "two"');
    after = await git(dir, "rev-parse HEAD");
  }, 30_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("names paths as References under the source root do, and reads both sides from there", async () => {
    const changes = await changedFiles(join(dir, "pkg"), before, after);
    expect(changes).toEqual([{ path: "lib.ts", status: "modified", symbols: { changed: ["f"], added: [], removed: [] } }]);
  });

  it("resolves a revision name to the full sha, and refuses an option or an unknown name", async () => {
    await expect(resolveRevision(dir, "HEAD~1")).resolves.toBe(before);
    await expect(resolveRevision(join(dir, "pkg"), "main")).resolves.toBe(after);
    await expect(resolveRevision(dir, "--output=x")).rejects.toThrow("is not a revision");
    await expect(resolveRevision(dir, "no-such-branch")).rejects.toThrow("names no commit");
  });
});

describe("changedFiles attributes a change inside a function to the function", { timeout: 30_000 }, () => {
  const BEFORE = [
    "export function budgeted(limit: number) {",
    "  return {",
    "    invoke(n: number) {",
    "      return n >= limit;",
    "    },",
    "  };",
    "}",
    "export function outer(x: number): number {",
    "  return x + 1;",
    "}",
    "export class Box {",
    "  open(): number {",
    "    return 1;",
    "  }",
    "}",
    "",
  ].join("\n");
  const AFTER = BEFORE.replace("n >= limit", "n > limit")
    .replace("  return x + 1;", "  function helper(y: number): number {\n    return y;\n  }\n  return helper(x) + 1;")
    .replace("return 1;", "return 2;");
  let dir: string;
  let before: string;
  let after: string;

  beforeAll(async () => {
    dir = await scratchDir("codewiki-impact-factory-");
    await git(dir, "init -q -b main");
    await writeFile(join(dir, "factory.ts"), BEFORE, "utf8");
    await git(dir, "add -A");
    await git(dir, 'commit -q -m "one"');
    before = await git(dir, "rev-parse HEAD");
    await writeFile(join(dir, "factory.ts"), AFTER, "utf8");
    await git(dir, "add -A");
    await git(dir, 'commit -q -m "two"');
    after = await git(dir, "rev-parse HEAD");
  }, 30_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps a factory and a function beside what their bodies declare, and drops only a class", async () => {
    const [factory] = await changedFiles(dir, before, after);
    // `invoke` lives in the object `budgeted` returns and `helper` in
    // `outer`'s body: both functions' behavior changed. `open` is a member,
    // so it alone explains `Box`.
    expect(factory.symbols).toEqual({ changed: ["budgeted", "invoke", "open", "outer"], added: ["helper"], removed: [] });
  });
});
