import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeGit } from "@/lib/git";
import { splitPage } from "@/lib/drift/frontmatter";
import { releaseExpandLock, tryAcquireExpandLock } from "./expand-lock";
import { loadRoutingMap } from "./routing-map";
import { deriveReferences, savePage, SavePageError } from "./save-page";

const TS_FILE = `export function login(user: string): boolean {
  return user.length > 0;
}

export function logout(): void {}
`;

const git = createFakeGit({ headSha: "abc1234" });

describe("deriveReferences", () => {
  it("derives symbol, lines, and file kinds from Citation tags", () => {
    const body = [
      'Start at <Citation path="src/auth.ts" symbol="login" />, config at',
      '<Citation path="src/config.ts" lines={[3, 9]} />, docs in',
      '<Citation path="README.md" />.',
    ].join("\n");
    const { references, errors } = deriveReferences(body);
    expect(errors).toEqual([]);
    expect(references).toEqual([
      { kind: "symbol", path: "src/auth.ts", symbol: "login" },
      { kind: "lines", path: "src/config.ts", lines: [3, 9] },
      { kind: "file", path: "README.md" },
    ]);
  });

  it("dedupes identical citation units", () => {
    const body =
      '<Citation path="src/auth.ts" symbol="login" /> and again ' +
      '<Citation path="src/auth.ts" symbol="login" />';
    const { references } = deriveReferences(body);
    expect(references).toHaveLength(1);
  });

  it("ignores citations inside code fences and inline code", () => {
    const body = [
      "```tsx",
      '<Citation path="example/fake.ts" symbol="nope" />',
      "```",
      'Inline `<Citation path="also/fake.ts" />` too.',
      '<Citation path="src/auth.ts" symbol="login" />',
    ].join("\n");
    const { references, errors } = deriveReferences(body);
    expect(errors).toEqual([]);
    expect(references).toEqual([
      { kind: "symbol", path: "src/auth.ts", symbol: "login" },
    ]);
  });

  it("rejects a missing or expression-valued path", () => {
    expect(deriveReferences("<Citation symbol=\"x\" />").errors[0]).toContain(
      'missing required "path"',
    );
    expect(deriveReferences("<Citation path={p} />").errors[0]).toContain(
      "string literal",
    );
  });

  it("rejects symbol+lines together and malformed lines", () => {
    const both = deriveReferences(
      '<Citation path="a.ts" symbol="x" lines={[1, 2]} />',
    );
    expect(both.errors[0]).toContain("not both");
    const bad = deriveReferences('<Citation path="a.ts" lines="1-2" />');
    expect(bad.errors[0]).toContain("two-number array");
  });
});

describe("savePage (create)", () => {
  let cwd: string;
  let wikiDir: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "save-page-"));
    wikiDir = join(cwd, ".codewiki");
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(cwd, "src", "auth.ts"), TS_FILE, "utf8");
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  const input = (over: Partial<Parameters<typeof savePage>[0]> = {}) => ({
    title: "Login handling",
    type: "flow" as const,
    body:
      "# Login handling\n\nAuth starts at " +
      '<Citation path="src/auth.ts" symbol="login" />.\n',
    ...over,
  });

  it("creates a page with minted identity, direct provenance, and captured hashes", async () => {
    const outcome = await savePage(input(), { cwd, wikiDir, git });
    expect(outcome.status).toBe("created");
    if (outcome.status !== "created") return;
    expect(outcome.page.slug).toBe("login-handling");
    expect(outcome.page.url).toBe("/wiki/login-handling");
    expect(outcome.page.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);

    const source = await readFile(join(wikiDir, "login-handling.mdx"), "utf8");
    const split = splitPage(source);
    expect(split).not.toBeNull();
    const fm = split!.frontmatter;
    expect(fm.id).toBe(outcome.page.id);
    expect(fm.provenance).toBe("direct");
    expect(fm.generated_at_sha).toBe("abc1234");
    expect(fm.generated_by?.agent_id).toBe("direct");
    // References derived from the body's citations, hashes captured at write
    // time — born Fresh by construction.
    expect(fm.references).toHaveLength(1);
    const ref = fm.references[0];
    expect(ref).toMatchObject({ kind: "symbol", path: "src/auth.ts", symbol: "login" });
    expect(ref.kind === "symbol" && ref.body_hash).toMatch(/^[0-9a-f]{16}$/);

    // Routing map rebuilt with the new page.
    const map = await loadRoutingMap(wikiDir);
    expect(map?.pages.some((p) => p.id === outcome.page.id)).toBe(true);
  });

  it("yields an empty references list for a body with no citations", async () => {
    const outcome = await savePage(
      input({ body: "# Login handling\n\nProse only.\n" }),
      { cwd, wikiDir, git },
    );
    expect(outcome.status).toBe("created");
    const source = await readFile(join(wikiDir, "login-handling.mdx"), "utf8");
    expect(splitPage(source)!.frontmatter.references).toEqual([]);
  });

  it("rejects a non-resolving symbol and writes nothing", async () => {
    const outcome = await savePage(
      input({
        body: 'See <Citation path="src/auth.ts" symbol="loginHandlr" />.\n',
      }),
      { cwd, wikiDir, git },
    );
    expect(outcome.status).toBe("invalid");
    if (outcome.status !== "invalid") return;
    expect(outcome.errors[0]).toContain("loginHandlr");
    expect(outcome.errors[0]).toContain("does not resolve");
    const files = (await readdir(wikiDir)).filter((f) => f.endsWith(".mdx"));
    expect(files).toEqual([]);
  });

  it("rejects an out-of-bounds line range and a missing file", async () => {
    const lines = await savePage(
      input({ body: '<Citation path="src/auth.ts" lines={[4, 99]} />\n' }),
      { cwd, wikiDir, git },
    );
    expect(lines.status).toBe("invalid");
    if (lines.status === "invalid") {
      expect(lines.errors[0]).toContain("out of bounds");
    }

    const missing = await savePage(
      input({ body: '<Citation path="src/nope.ts" symbol="x" />\n' }),
      { cwd, wikiDir, git },
    );
    expect(missing.status).toBe("invalid");
    if (missing.status === "invalid") {
      expect(missing.errors[0]).toContain("does not exist");
    }
  });

  it("rejects a disallowed component", async () => {
    const outcome = await savePage(
      input({ body: "<Marquee>hi</Marquee>\n" }),
      { cwd, wikiDir, git },
    );
    expect(outcome.status).toBe("invalid");
    if (outcome.status === "invalid") {
      expect(outcome.errors[0]).toContain("Marquee");
    }
  });

  it("rejects a body that carries its own frontmatter", async () => {
    const outcome = await savePage(
      input({ body: "---\ntitle: Sneaky\nprovenance: outline\n---\n\nHi.\n" }),
      { cwd, wikiDir, git },
    );
    expect(outcome.status).toBe("invalid");
    if (outcome.status === "invalid") {
      expect(outcome.errors[0]).toContain("must not include frontmatter");
    }
  });

  it("rejects a runbook-style title", async () => {
    const outcome = await savePage(
      input({ title: "How login works" }),
      { cwd, wikiDir, git },
    );
    expect(outcome.status).toBe("invalid");
  });

  it("validates parentId against the routing map and stamps a valid one", async () => {
    const bad = await savePage(input({ parentId: "NOPE" }), { cwd, wikiDir, git });
    expect(bad.status).toBe("invalid");
    if (bad.status === "invalid") {
      expect(bad.errors[0]).toContain('parentId "NOPE"');
    }

    const root = await savePage(input(), { cwd, wikiDir, git });
    expect(root.status).toBe("created");
    if (root.status !== "created") return;
    const child = await savePage(
      input({ title: "Session tokens", parentId: root.page.id }),
      { cwd, wikiDir, git },
    );
    expect(child.status).toBe("created");
    const source = await readFile(join(wikiDir, "session-tokens.mdx"), "utf8");
    expect(splitPage(source)!.frontmatter.parent).toBe(root.page.id);
  });

  it("throws SavePageError when the source root has no git HEAD", async () => {
    await expect(
      savePage(input(), { cwd, wikiDir, git: createFakeGit({}) }),
    ).rejects.toBeInstanceOf(SavePageError);
    const files = (await readdir(wikiDir)).filter((f) => f.endsWith(".mdx"));
    expect(files).toEqual([]);
  });

  it("turns away a duplicate title with the existing page's ref, writing nothing", async () => {
    const first = await savePage(input(), { cwd, wikiDir, git });
    expect(first.status).toBe("created");
    if (first.status !== "created") return;

    const second = await savePage(
      input({ body: "Different prose, same concept.\n" }),
      { cwd, wikiDir, git },
    );
    expect(second.status).toBe("duplicate");
    if (second.status !== "duplicate") return;
    expect(second.page.id).toBe(first.page.id);
    expect(second.score).toBeGreaterThanOrEqual(0.6);
    const files = (await readdir(wikiDir)).filter((f) => f.endsWith(".mdx"));
    expect(files).toEqual(["login-handling.mdx"]);
  });

  it("dedups concurrent creates of the same concept to one page", async () => {
    const [a, b] = await Promise.all([
      savePage(input(), { cwd, wikiDir, git }),
      savePage(input(), { cwd, wikiDir, git }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual(["created", "duplicate"]);
    const files = (await readdir(wikiDir)).filter((f) => f.endsWith(".mdx"));
    expect(files).toEqual(["login-handling.mdx"]);
  });

  it("warns on high source overlap but never rejects", async () => {
    const first = await savePage(
      input({
        title: "Auth module",
        type: "module",
        body:
          '<Citation path="src/auth.ts" symbol="login" /> and ' +
          '<Citation path="src/auth.ts" symbol="logout" />\n',
      }),
      { cwd, wikiDir, git },
    );
    expect(first.status).toBe("created");

    const second = await savePage(
      input({
        title: "Session lifecycle",
        body:
          '<Citation path="src/auth.ts" symbol="login" /> then ' +
          '<Citation path="src/auth.ts" symbol="logout" />\n',
      }),
      { cwd, wikiDir, git },
    );
    expect(second.status).toBe("created");
    if (second.status !== "created") return;
    expect(second.warnings).toHaveLength(1);
    expect(second.warnings![0]).toContain("Auth module");
    expect(second.warnings![0]).toContain("2 of 2");
  });

  it("returns busy while another writer holds the lock", async () => {
    expect(await tryAcquireExpandLock(wikiDir)).toBe(true);
    try {
      const outcome = await savePage(input(), {
        cwd,
        wikiDir,
        git,
        lockWaitMs: 50,
      });
      expect(outcome.status).toBe("busy");
    } finally {
      await releaseExpandLock(wikiDir);
    }
  });
});
