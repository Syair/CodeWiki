import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import { createFakeGit } from "@/test/fake-git";
import { stampingGit } from "@/test/stamping-git";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { capabilitySearchHits } from "@/lib/wiki/search/capability-search";
import { computeCoverage } from "@/lib/wiki/coverage/coverage";
import { _resetPlacementMemoForTests } from "@/lib/wiki/placement/evidence-placement";
import { _setAfterLockAcquireForTests } from "@/lib/wiki/store/write-lock";
import { acquireCrossProcessLock, releaseCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { wikiWriteLockDir } from "@/lib/wiki/store/layout";
import { readCommittedRoutingMap } from "@/test/routing-map-file";
import { checkDriftForPaths } from "@/lib/wiki/freshness/affected";
import { scratchDir } from "@/test/scratch-dir";
import { stateChartBody, withModel } from "@/test/state-chart-page";
import { checkPageRenderability } from "@/lib/wiki/page/renderability";
import { savePage, SavePageError } from "./save-page";

const TS_FILE = `export function login(user: string): boolean {
  return user.length > 0;
}

export function logout(): void {}
`;

const AMBIGUOUS_HANDLE = `export const api = {
  handle(req: string) { return req; },
};

export const legacy = {
  handle(req: string) { return req.trim(); },
};
`;

/**
 * An ordinary clone whose HEAD is on origin/main, so the stamp check (I2)
 * accepts it: set per test, because its work tree is the test's cwd.
 */
let git: GitPort;
/** What a Page saved against {@link git} is stamped with. */
let stamp: string;

/** Every file under `dir`, relative path to bytes: what a refused write must leave alone. */
async function snapshotTree(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    out[relative(dir, path)] = await readFile(path, "utf8");
  }
  return out;
}

describe("savePage (create)", () => {
  let cwd: string;
  let wikiDir: string;

  beforeEach(async () => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
    _resetPlacementMemoForTests();
    cwd = await scratchDir("save-page-");
    wikiDir = join(cwd, ".codewiki");
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(cwd, "src", "auth.ts"), TS_FILE, "utf8");
    ({ git, stamp } = stampingGit({ cwd }));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  });

  /**
   * The same clone with the cited source committed and clean: an Unattended
   * write stamps only over cited paths git vouches for.
   */
  const committedGit = () => stampingGit({ cwd, dirtyFiles: [], files: ["src/auth.ts"] }).git;

  const input = (over: Partial<Parameters<typeof savePage>[0]> = {}) => ({
    title: "Login handling",
    type: "flow" as const,
    body:
      "# Login handling\n\nAuth starts at " +
      '<Citation path="src/auth.ts" symbol="login" />.\n',
    ...over,
  });

  it("creates a page with minted identity, direct provenance, and captured hashes", async () => {
    const outcome = await savePage(input(), { cwd, wikiDir, authority: "direct", git });
    expect(outcome.status).toBe("created");
    if (outcome.status !== "created") return;
    expect(outcome.page.slug).toBe("login-handling");
    expect(outcome.page.url).toBe(
      `/wiki/login-handling--${outcome.page.id}`,
    );
    expect(outcome.page.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);

    const source = await readFile(join(wikiDir, "login-handling.mdx"), "utf8");
    const split = splitPage(source);
    expect(split).not.toBeNull();
    const fm = split!.frontmatter;
    expect(fm.id).toBe(outcome.page.id);
    expect(fm.provenance).toBe("direct");
    expect(fm.generated_at_sha).toBe(stamp);
    expect(fm.generated_by?.agent_id).toBe("direct");
    // References derived from the body's citations, hashes captured at write
    // time — born Fresh by construction.
    expect(fm.references).toHaveLength(1);
    const ref = fm.references[0];
    expect(ref).toMatchObject({ kind: "symbol", path: "src/auth.ts", symbol: "login" });
    expect(ref.kind === "symbol" && ref.body_hash).toMatch(/^[0-9a-f]{16}$/);

    const map = await readCommittedRoutingMap(wikiDir);
    expect(map?.pages.some((p) => p.id === outcome.page.id)).toBe(true);
  });

  it("canonicalizes Citation paths before persistence and routing", async () => {
    // Deliberately NOT a case-variant of the `src/auth.ts` the fixture writes:
    // two files differing only in case are one file on macOS and Windows but
    // two on Linux, where the resolver rightly refuses the ambiguity. This
    // asserts canonicalization (backslashes, `./`, and the tracked spelling),
    // not collision handling, so it needs a name of its own.
    const sourceGit = stampingGit({ cwd, files: ["src/Session.ts"] }).git;
    await writeFile(
      join(cwd, "src", "Session.ts"),
      "export function login(user: string): boolean {\n  return user.length > 0;\n}\n",
      "utf8",
    );
    const outcome = await savePage(
      input({
        body: '# Login handling\n\nSee <Citation path=".\\\\src\\\\session.ts" symbol="login" />.\n',
      }),
      { cwd, wikiDir, authority: "direct", git: sourceGit },
    );
    expect(outcome.status).toBe("created");
    if (outcome.status !== "created") return;
    const source = await readFile(join(wikiDir, "login-handling.mdx"), "utf8");
    expect(source).toContain('<Citation path="src/Session.ts" symbol="login" />');
    expect(splitPage(source)!.frontmatter.references[0].path).toBe("src/Session.ts");
    const map = await readCommittedRoutingMap(wikiDir);
    expect(map?.byFile["src/Session.ts"]).toEqual([outcome.page.id]);
    const coverage = computeCoverage({ universe: ["src/Session.ts"], edges: [], map: map! });
    expect(coverage.totals.documented).toBe(1);
    const drift = await checkDriftForPaths({ cwd, wikiDir }, [".\\src\\session.ts"], {
      git: createFakeGit({
        files: ["src/Session.ts"],
        changedFiles: ["src/Session.ts"],
      }),
    });
    expect(drift.ok && drift.pages.map((page) => page.slug)).toEqual(["login-handling"]);
  });

  it("stamps direct-authored overviews as content despite role injection in the body", async () => {
    const outcome = await savePage(
      input({
        type: "overview",
        body:
          "role: area\n\n# Login handling\n\nAuth starts at " +
          '<Citation path="src/auth.ts" symbol="login" />.\n',
      }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(outcome.status).toBe("created");
    if (outcome.status !== "created") return;

    const source = await readFile(join(wikiDir, "login-handling.mdx"), "utf8");
    const fm = splitPage(source)!.frontmatter;
    expect(fm.role).toBe("content");

    const map = await readCommittedRoutingMap(wikiDir);
    expect(map?.pages[0]).toMatchObject({ role: "content", type: "overview" });
    const coverage = computeCoverage({
      universe: ["src/auth.ts"],
      edges: [],
      map: map!,
    });
    expect(coverage.totals).toMatchObject({ documented: 1, mapped: 0 });
  });

  it("yields an empty references list for a body with no citations", async () => {
    const outcome = await savePage(
      input({ body: "# Login handling\n\nProse only.\n" }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(outcome.status).toBe("created");
    const source = await readFile(join(wikiDir, "login-handling.mdx"), "utf8");
    expect(splitPage(source)!.frontmatter.references).toEqual([]);
  });

  it("rejects a backticked citation of a real file, but keeps a syntax example", async () => {
    const wrapped = await savePage(
      input({ body: 'Auth starts at `<Citation path="src/auth.ts" symbol="login" />`.\n' }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(wrapped.status).toBe("invalid");
    if (wrapped.status !== "invalid") return;
    expect(wrapped.errors).toEqual([
      expect.stringContaining("Remove the backticks to cite src/auth.ts"),
    ]);
    expect((await readdir(wikiDir)).filter((f) => f.endsWith(".mdx"))).toEqual([]);

    const example = await savePage(
      input({
        body:
          'A citation is written `<Citation path="..." symbol="..." />`, as here: ' +
          '<Citation path="src/auth.ts" symbol="login" />.\n',
      }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(example.status).toBe("created");
  });

  it("rejects a non-resolving symbol and writes nothing", async () => {
    const outcome = await savePage(
      input({
        body: 'See <Citation path="src/auth.ts" symbol="loginHandlr" />.\n',
      }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(outcome.status).toBe("invalid");
    if (outcome.status !== "invalid") return;
    expect(outcome.errors[0]).toContain("loginHandlr");
    expect(outcome.errors[0]).toContain("does not resolve");
    const files = (await readdir(wikiDir)).filter((f) => f.endsWith(".mdx"));
    expect(files).toEqual([]);
  });

  it("rejects an ambiguous symbol and accepts its container-qualified form", async () => {
    await writeFile(join(cwd, "src", "ambiguous.ts"), AMBIGUOUS_HANDLE, "utf8");
    const ambiguous = await savePage(
      input({
        body:
          '# Login handling\n\nSee <Citation path="src/ambiguous.ts" symbol="handle" />.\n',
      }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(ambiguous.status).toBe("invalid");
    if (ambiguous.status === "invalid") {
      expect(ambiguous.errors.join("\n")).toContain("api.handle");
      expect(ambiguous.errors.join("\n")).toContain("legacy.handle");
    }
    expect((await readdir(wikiDir)).filter((f) => f.endsWith(".mdx"))).toEqual([]);

    const qualified = await savePage(
      input({
        title: "API handling",
        body:
          '# API handling\n\nSee <Citation path="src/ambiguous.ts" symbol="api.handle" />.\n',
      }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(qualified.status).toBe("created");
    if (qualified.status !== "created") return;
    const page = splitPage(await readFile(join(wikiDir, "api-handling.mdx"), "utf8"))!;
    expect(page.frontmatter.references[0].kind).toBe("symbol");
    expect(page.frontmatter.references[0].body_hash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("rejects an out-of-bounds line range and a missing file", async () => {
    const lines = await savePage(
      input({ body: '<Citation path="src/auth.ts" lines={[4, 99]} />\n' }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(lines.status).toBe("invalid");
    if (lines.status === "invalid") {
      expect(lines.errors[0]).toContain("out of bounds");
    }

    const missing = await savePage(
      input({ body: '<Citation path="src/nope.ts" symbol="x" />\n' }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(missing.status).toBe("invalid");
    if (missing.status === "invalid") {
      expect(missing.errors[0]).toContain("does not exist");
    }
  });

  it("rejects a disallowed component", async () => {
    const outcome = await savePage(
      input({ body: "<Marquee>hi</Marquee>\n" }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(outcome.status).toBe("invalid");
    if (outcome.status === "invalid") {
      expect(outcome.errors[0]).toContain("Marquee");
    }
  });

  describe("a State chart", () => {
    const direct = () => ({ cwd, wikiDir, authority: "direct" as const, git });
    const chart = (body = stateChartBody()) => input({ body: `# Login handling\n\nWhat a visitor sees.\n\n${body}` });
    const plain = () =>
      input({
        body:
          "# Login handling\n\nAuth starts at " +
          '<Citation path="src/auth.ts" symbol="login" /> and ends at <Citation path="src/auth.ts" symbol="logout" />.\n',
      });
    const onDisk = () => readFile(join(wikiDir, "login-handling.mdx"), "utf8");

    it("is saved by a Direct author, and the Page the reader compiles holds it", async () => {
      const created = await savePage(chart(), direct());
      expect(created.status).toBe("created");

      // The chart's own URL reads the chart out of this compile, so a chart
      // that is in it is a chart that opens.
      const read = await checkPageRenderability(await onDisk());
      expect(read).toMatchObject({ ok: true, stateCharts: [{ id: "sign-in", task: "Sign in to the app" }] });
    });

    it("is saved by an Unattended run that creates the Page", async () => {
      const created = await savePage(chart(), { ...direct(), authority: "unattended", git: committedGit() });
      expect(created.status).toBe("created");
    });

    it.each([
      ["an executable expression", withModel('"Visitor"', 'String("Visitor")'), "not static data"],
      ["an unknown component version", withModel("version: 1", "version: 2"), "reads State chart version 1"],
      ["a transition to a state that does not exist", withModel('to: "signed-in"', 'to: "dashboard"'), 'no state has the id "dashboard"'],
      [
        "an evidence key with no Citation",
        withModel('evidenceKeys: ["src/auth.ts#login"]', 'evidenceKeys: ["src/auth.ts#register"]'),
        '"src/auth.ts#register" is not the key of a visible <Citation>',
      ],
    ])("refuses %s on create and on update, and writes nothing", async (_what, body, said) => {
      const refused = await savePage(chart(body), direct());
      expect(refused.status).toBe("invalid");
      expect(refused.status === "invalid" && refused.errors.join("\n")).toContain(said);
      expect((await readdir(wikiDir)).filter((f) => f.endsWith(".mdx"))).toEqual([]);

      const created = await savePage(chart(), direct());
      if (created.status !== "created") throw new Error(created.status);
      const treeBefore = await snapshotTree(wikiDir);
      const update = await savePage({ ...chart(body), id: created.page.id }, direct());
      expect(update.status).toBe("invalid");
      expect(update.status === "invalid" && update.errors.join("\n")).toContain(said);
      expect(await snapshotTree(wikiDir)).toEqual(treeBefore);
    });

    it("keeps a chart the Page holds: an update that leaves it out is refused, and one that names it removes it", async () => {
      const created = await savePage(chart(), direct());
      if (created.status !== "created") throw new Error(created.status);
      const treeBefore = await snapshotTree(wikiDir);

      const dropped = await savePage({ ...plain(), id: created.page.id }, direct());
      expect(dropped).toEqual({
        status: "invalid",
        errors: [expect.stringContaining('This Page owns the State chart "sign-in"')],
      });
      expect(await snapshotTree(wikiDir)).toEqual(treeBefore);

      const removed = await savePage(
        { ...plain(), id: created.page.id, removedStateCharts: ["sign-in"] },
        direct(),
      );
      expect(removed.status).toBe("updated");
      expect(await onDisk()).not.toContain("<StateChart");
    });

    it("refuses an update built from an older Page, when the caller names the bytes it was built from", async () => {
      const created = await savePage(plain(), direct());
      if (created.status !== "created") throw new Error(created.status);
      const builtFrom = await onDisk();
      // Another write lands before the held update is submitted.
      expect((await savePage({ ...chart(), id: created.page.id }, direct())).status).toBe("updated");
      const treeBefore = await snapshotTree(wikiDir);

      const stale = await savePage({ ...plain(), id: created.page.id, expectedSource: builtFrom }, direct());
      expect(stale).toEqual({
        status: "invalid",
        errors: [expect.stringContaining("changed since this update was built")],
      });
      expect(await snapshotTree(wikiDir)).toEqual(treeBefore);

      const current = await savePage(
        { ...chart(), id: created.page.id, expectedSource: await onDisk() },
        direct(),
      );
      expect(current.status).toBe("updated");
    });

    it("lets an update change a chart under its chart id, and add one to a Page that held none", async () => {
      const created = await savePage(plain(), direct());
      if (created.status !== "created") throw new Error(created.status);

      const added = await savePage({ ...chart(), id: created.page.id }, direct());
      expect(added.status).toBe("updated");

      const changed = await savePage(
        { ...chart(withModel('actor: "Visitor"', 'actor: "Member"')), id: created.page.id },
        direct(),
      );
      expect(changed.status).toBe("updated");
      expect(await checkPageRenderability(await onDisk())).toMatchObject({
        ok: true,
        stateCharts: [{ id: "sign-in", actor: "Member" }],
      });
    });
  });

  it("rejects Mermaid syntax errors and writes nothing", async () => {
    const outcome = await savePage(
      input({
        body: [
          "# Login handling",
          "",
          "This sequence explains credential removal.",
          "",
          '<Mermaid title="Credential removal" chart={`sequenceDiagram',
          "  participant Store",
          "  participant Disk",
          "  Store->>Disk: delete provider; remove file if empty",
          '`} />',
          "",
        ].join("\n"),
      }),
      { cwd, wikiDir, authority: "direct", git },
    );

    expect(outcome.status).toBe("invalid");
    if (outcome.status === "invalid") {
      expect(outcome.errors.join("\n")).toContain(
        'Mermaid "Credential removal"',
      );
    }
    expect((await readdir(wikiDir)).filter((name) => name.endsWith(".mdx"))).toEqual([]);
  });

  it("rejects a body that carries its own frontmatter", async () => {
    const outcome = await savePage(
      input({ body: "---\ntitle: Sneaky\nprovenance: outline\n---\n\nHi.\n" }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(outcome.status).toBe("invalid");
    if (outcome.status === "invalid") {
      expect(outcome.errors[0]).toContain("must not include frontmatter");
    }
  });

  it("rejects an unresolved cross-link before writing the page", async () => {
    const outcome = await savePage(
      input({
        body:
          "# Login handling\n\nAuth starts at " +
          '<Citation path="src/auth.ts" symbol="login" />. ' +
          '<CrossLink page="Imaginary helper" />\n',
      }),
      { cwd, wikiDir, authority: "direct", git },
    );

    expect(outcome.status).toBe("invalid");
    if (outcome.status === "invalid") {
      expect(outcome.errors.join("\n")).toContain(
        'CrossLink target "Imaginary helper" does not resolve',
      );
    }
    await expect(readFile(join(wikiDir, "login-handling.mdx"), "utf8")).rejects.toThrow();
  });

  it("rejects clearly unfinished page content before writing", async () => {
    for (const body of [
      "# Login handling\n\nEach result contains:\n",
      "# Login handling\n\n## Empty section\n",
      "# Login handling\n\n## Empty\n\n## Next\n\nComplete.\n",
    ]) {
      const outcome = await savePage(input({ body }), { cwd, wikiDir, authority: "direct", git });
      expect(outcome.status).toBe("invalid");
      if (outcome.status === "invalid") {
        expect(outcome.errors.join("\n")).toMatch(/complete|finish|no content|heading/i);
      }
    }
    expect((await readdir(wikiDir)).filter((name) => name.endsWith(".mdx"))).toEqual([]);
  });

  it("rejects a wall of text from the Direct write path", async () => {
    const sentence = "The expand path serializes behind a cross-process lock. ";
    const wall = sentence.repeat(14).trim(); // ~780 chars, one paragraph
    const outcome = await savePage(input({ body: `# Login handling\n\n${wall}\n` }), {
      cwd,
      wikiDir,
      authority: "direct",
      git,
    });
    expect(outcome.status).toBe("invalid");
    if (outcome.status === "invalid") {
      expect(outcome.errors.join("\n")).toContain("split it into 2–4 sentence paragraphs");
    }
    expect((await readdir(wikiDir)).filter((name) => name.endsWith(".mdx"))).toEqual([]);
  });

  it("rejects a runbook-style title", async () => {
    const outcome = await savePage(
      input({ title: "How login works" }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(outcome.status).toBe("invalid");
  });

  it("validates parentId against the routing map and stamps a valid one", async () => {
    const bad = await savePage(input({ parentId: "NOPE" }), { cwd, wikiDir, authority: "direct", git });
    expect(bad.status).toBe("invalid");
    if (bad.status === "invalid") {
      expect(bad.errors[0]).toContain('parentId "NOPE"');
    }

    const root = await savePage(input(), { cwd, wikiDir, authority: "direct", git });
    expect(root.status).toBe("created");
    if (root.status !== "created") return;
    const child = await savePage(
      input({ title: "Session tokens", parentId: root.page.id.toLowerCase() }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(child.status).toBe("created");
    const source = await readFile(join(wikiDir, "session-tokens.mdx"), "utf8");
    expect(splitPage(source)!.frontmatter.parent).toBe(root.page.id);
  });

  it("records the detected trunk after a direct write, never after an unattended one", async () => {
    const policy = join(wikiDir, "policy.json");

    const unattended = await savePage(input(), {
      cwd,
      wikiDir,
      authority: "unattended",
      git: committedGit(),
    });
    expect(unattended.status).toBe("created");
    await expect(readFile(policy, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    const direct = await savePage(
      input({ title: "Session storage", body: "# Session storage\n\nSessions live in memory.\n" }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(direct.status).toBe("created");
    expect(JSON.parse(await readFile(policy, "utf8"))).toEqual({ trunk: "main" });
  });

  it("creates under unattended authority: an Unattended run may create Pages", async () => {
    const outcome = await savePage(input(), {
      cwd,
      wikiDir,
      authority: "unattended",
      git: committedGit(),
    });
    expect(outcome.status).toBe("created");
    const source = await readFile(join(wikiDir, "login-handling.mdx"), "utf8");
    expect(splitPage(source)!.frontmatter.generated_at_sha).toBe(stamp);
  });

  it("refuses an unattended create citing uncommitted source, naming the path, and writes nothing", async () => {
    const cases: Array<{ git: GitPort; why: string }> = [
      {
        git: stampingGit({ cwd, dirtyFiles: ["src/auth.ts"], files: ["src/auth.ts"] }).git,
        why: "src/auth.ts has uncommitted changes",
      },
      { git: stampingGit({ cwd, dirtyFiles: [], files: [] }).git, why: "src/auth.ts is not committed at all" },
      // Git could not list either view: nothing vouches for the path.
      { git: stampingGit({ cwd }).git, why: "cannot confirm that src/auth.ts is committed and clean" },
    ];
    for (const { git: unclean, why } of cases) {
      const outcome = await savePage(input(), { cwd, wikiDir, authority: "unattended", git: unclean });
      expect(outcome, why).toEqual({ status: "invalid", errors: [expect.stringContaining(why)] });
      expect(outcome.status === "invalid" && outcome.errors[0], why).toContain("Unattended");
    }
    // No Page, and no policy: the refusal persisted nothing.
    expect((await readdir(wikiDir)).filter((f) => f.endsWith(".mdx") || f === "policy.json")).toEqual([]);

    // A person may: the rule binds only the least-trusted caller.
    const direct = await savePage(input(), {
      cwd,
      wikiDir,
      authority: "direct",
      git: stampingGit({ cwd, dirtyFiles: ["src/auth.ts"], files: ["src/auth.ts"] }).git,
    });
    expect(direct.status).toBe("created");
  });

  it("throws SavePageError when the source root has no git HEAD", async () => {
    await expect(
      savePage(input(), { cwd, wikiDir, authority: "direct", git: createFakeGit({}) }),
    ).rejects.toBeInstanceOf(SavePageError);
    const files = (await readdir(wikiDir)).filter((f) => f.endsWith(".mdx"));
    expect(files).toEqual([]);
  });

  it("turns away a duplicate title with the existing page's ref, writing nothing", async () => {
    const first = await savePage(input(), { cwd, wikiDir, authority: "direct", git });
    expect(first.status).toBe("created");
    if (first.status !== "created") return;

    const second = await savePage(
      input({ body: "Different prose, same concept.\n" }),
      { cwd, wikiDir, authority: "direct", git },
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
      savePage(input(), { cwd, wikiDir, authority: "direct", git }),
      savePage(input(), { cwd, wikiDir, authority: "direct", git }),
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
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(first.status).toBe("created");

    const second = await savePage(
      input({
        title: "Session lifecycle",
        body:
          '<Citation path="src/auth.ts" symbol="login" /> then ' +
          '<Citation path="src/auth.ts" symbol="logout" />\n',
      }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(second.status).toBe("created");
    if (second.status !== "created") return;
    expect(second.warnings).toHaveLength(1);
    expect(second.warnings![0]).toContain("Auth module");
    expect(second.warnings![0]).toContain("2 of 2");
  });

  it("steers an unattended create at a cross-link, never at the update it may not make", async () => {
    const first = await savePage(
      input({
        title: "Auth module",
        type: "module",
        body:
          '<Citation path="src/auth.ts" symbol="login" /> and ' +
          '<Citation path="src/auth.ts" symbol="logout" />\n',
      }),
      { cwd, wikiDir, authority: "direct", git },
    );
    expect(first.status).toBe("created");

    const second = await savePage(
      input({
        title: "Session lifecycle",
        body:
          '<Citation path="src/auth.ts" symbol="login" /> then ' +
          '<Citation path="src/auth.ts" symbol="logout" />\n',
      }),
      { cwd, wikiDir, authority: "unattended", git: committedGit() },
    );
    expect(second.status).toBe("created");
    if (second.status !== "created") return;
    expect(second.warnings).toHaveLength(1);
    expect(second.warnings![0]).toContain("Auth module");
    expect(second.warnings![0]).toContain("consider cross-linking");
    expect(second.warnings![0]).not.toContain("save_page");
  });

  describe("capabilities input (COD-64)", () => {
    it("lands a valid capability in frontmatter with captured hashes, findable by intent", async () => {
      const outcome = await savePage(
        input({
          title: "Auth module",
          type: "module",
          capabilities: [
            {
              path: "src/auth.ts",
              symbol: "login",
              purpose: "check whether a user name is allowed to sign in",
              status: "internal",
            },
          ],
        }),
        { cwd, wikiDir, authority: "direct", git },
      );
      expect(outcome.status).toBe("created");

      const source = await readFile(join(wikiDir, "auth-module.mdx"), "utf8");
      const fm = splitPage(source)!.frontmatter;
      expect(fm.capabilities).toHaveLength(1);
      expect(fm.capabilities[0]).toMatchObject({
        path: "src/auth.ts",
        symbol: "login",
        status: "internal",
      });
      expect(fm.capabilities[0].body_hash).toMatch(/^[0-9a-f]{16}$/);

      const hits = await capabilitySearchHits(cwd, wikiDir, "allowed to sign in");
      expect(hits).toHaveLength(1);
      expect(hits[0].symbol).toBe("login");
      expect(hits[0].stale).toBe(false);
    });

    it("rejects a non-resolving anchor with a per-capability error, writing nothing", async () => {
      const outcome = await savePage(
        input({
          capabilities: [
            {
              path: "src/auth.ts",
              symbol: "signIn",
              purpose: "sign a user in",
              status: "exported",
            },
          ],
        }),
        { cwd, wikiDir, authority: "direct", git },
      );
      expect(outcome.status).toBe("invalid");
      if (outcome.status !== "invalid") return;
      expect(outcome.errors[0]).toContain('capability "src/auth.ts#signIn"');
      const files = (await readdir(wikiDir)).filter((f) => f.endsWith(".mdx"));
      expect(files).toEqual([]);
    });

    it("fully replaces capabilities on update, absent meaning none", async () => {
      const created = await savePage(
        input({
          capabilities: [
            {
              path: "src/auth.ts",
              symbol: "login",
              purpose: "check a user can sign in",
              status: "internal",
            },
          ],
        }),
        { cwd, wikiDir, authority: "direct", git },
      );
      expect(created.status).toBe("created");
      if (created.status !== "created") return;

      const updated = await savePage(input({ id: created.page.id }), {
        cwd,
        wikiDir,
        authority: "direct",
        git,
      });
      expect(updated.status).toBe("updated");
      const source = await readFile(join(wikiDir, "login-handling.mdx"), "utf8");
      expect(splitPage(source)!.frontmatter.capabilities).toEqual([]);
    });
  });

  describe("update path (COD-62)", () => {
    it("forbids an update under unattended authority and writes nothing", async () => {
      const created = await savePage(input(), { cwd, wikiDir, authority: "direct", git });
      expect(created.status).toBe("created");
      if (created.status !== "created") return;
      const pagePath = join(wikiDir, "login-handling.mdx");
      const pageBefore = await readFile(pagePath, "utf8");
      const indexBefore = await readFile(join(wikiDir, "index.json"), "utf8");
      const treeBefore = await snapshotTree(wikiDir);

      const outcome = await savePage(
        input({
          id: created.page.id,
          body: "# Login handling\n\nRewritten " + '<Citation path="src/auth.ts" symbol="logout" />.\n',
        }),
        { cwd, wikiDir, authority: "unattended", git: stampingGit({ cwd, extraCommits: 1 }).git },
      );

      expect(outcome).toEqual({
        status: "forbidden",
        message: expect.stringContaining("may create Pages but never update one"),
      });
      expect(await readFile(pagePath, "utf8")).toBe(pageBefore);
      expect(await readFile(join(wikiDir, "index.json"), "utf8")).toBe(indexBefore);
      expect(await snapshotTree(wikiDir)).toEqual(treeBefore);
    });

    it("refuses an unattended update before the lock or the routing map, so a stale map is not rebuilt", async () => {
      const created = await savePage(input(), { cwd, wikiDir, authority: "direct", git });
      expect(created.status).toBe("created");
      if (created.status !== "created") return;
      // A missing index.json is one any map load rebuilds and writes, and a
      // held lock turns any refusal taken under it into "busy": a refusal
      // that came any later than the top would show as one or the other.
      await rm(join(wikiDir, "index.json"));
      const treeBefore = await snapshotTree(wikiDir);
      expect(await acquireCrossProcessLock(wikiWriteLockDir(wikiDir))).not.toBeNull();
      try {
        const outcome = await savePage(input({ id: created.page.id }), {
          cwd,
          wikiDir,
          authority: "unattended",
          git,
          lockWaitMs: 50,
        });
        expect(outcome.status).toBe("forbidden");
      } finally {
        await releaseCrossProcessLock(wikiWriteLockDir(wikiDir));
      }
      expect(await snapshotTree(wikiDir)).toEqual(treeBefore);
    });

    it("refuses an unattended update before validation, so an invalid body is forbidden, not invalid", async () => {
      const created = await savePage(input(), { cwd, wikiDir, authority: "direct", git });
      expect(created.status).toBe("created");
      if (created.status !== "created") return;
      // Invalid on the counts validation checks first: frontmatter in the
      // body, an unknown type and a citation to a file that does not exist.
      const invalid = input({
        id: created.page.id,
        type: "bogus" as never,
        body:
          "---\ntitle: Smuggled\n---\n# Login handling\n\nSee " +
          '<Citation path="src/missing.ts" symbol="nope" />.\n',
      });
      const treeBefore = await snapshotTree(wikiDir);
      // The same submission is invalid to a caller who may update, so the
      // unattended outcome below can only come from the refusal at the top.
      const direct = await savePage(invalid, { cwd, wikiDir, authority: "direct", git });
      expect(direct.status).toBe("invalid");
      expect(await snapshotTree(wikiDir)).toEqual(treeBefore);

      const outcome = await savePage(invalid, { cwd, wikiDir, authority: "unattended", git });
      // A resubmission that fixed these errors would still be refused, so
      // an "invalid" here would send the Agent on a pointless fix loop.
      expect(outcome.status).toBe("forbidden");
      expect(await snapshotTree(wikiDir)).toEqual(treeBefore);
    });

    it("fully replaces content, preserves identity, and restamps Fresh", async () => {
      const created = await savePage(input(), { cwd, wikiDir, authority: "direct", git });
      expect(created.status).toBe("created");
      if (created.status !== "created") return;

      // The trunk has moved on by one commit, and HEAD with it.
      const later = stampingGit({ cwd, extraCommits: 1 });
      expect(later.stamp).not.toBe(stamp);
      const updated = await savePage(
        input({
          id: created.page.id.toLowerCase(),
          title: "Login lifecycle",
          body:
            "# Login lifecycle\n\nNow also " +
            '<Citation path="src/auth.ts" symbol="logout" />.\n',
        }),
        { cwd, wikiDir, authority: "direct", git: later.git },
      );
      expect(updated.status).toBe("updated");
      if (updated.status !== "updated") return;
      // Immutable slug, immutable id.
      expect(updated.page.slug).toBe("login-handling");
      expect(updated.page.id).toBe(created.page.id);
      expect(updated.page.url).toBe(`/wiki/login-lifecycle--${created.page.id}`);

      const source = await readFile(join(wikiDir, "login-handling.mdx"), "utf8");
      const fm = splitPage(source)!.frontmatter;
      expect(fm.title).toBe("Login lifecycle");
      expect(fm.provenance).toBe("direct"); // origin, untouched
      expect(fm.generated_at_sha).toBe(later.stamp); // restamped
      expect(fm.references).toHaveLength(1);
      expect(fm.references[0]).toMatchObject({ kind: "symbol", symbol: "logout" });
      expect(
        fm.references[0].kind === "symbol" && fm.references[0].body_hash,
      ).toMatch(/^[0-9a-f]{16}$/);
      expect(source).toContain("Login lifecycle");
      expect(source).not.toContain("Auth starts at");
    });

    it("preserves the original provenance of a non-direct page", async () => {
      const outlinePage = [
        "---",
        "id: 01ARZ3NDEKTSV4RRFFQ69G5FAV",
        "title: Retry logic",
        "type: flow",
        "provenance: outline",
        "generated_at_sha: old0000",
        "---",
        "",
        "# Retry logic",
        "",
      ].join("\n");
      await writeFile(join(wikiDir, "retry-logic.mdx"), outlinePage, "utf8");

      const updated = await savePage(
        input({
          id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
          title: "Retry policy",
          body: "# Retry policy\n\nRewritten.\n",
        }),
        { cwd, wikiDir, authority: "direct", git },
      );
      expect(updated.status).toBe("updated");
      const source = await readFile(join(wikiDir, "retry-logic.mdx"), "utf8");
      const fm = splitPage(source)!.frontmatter;
      expect(fm.provenance).toBe("outline"); // origin never changes
      expect(fm.generated_at_sha).toBe(stamp);
    });

    it("clears prior Revalidation stamps on a full update while preserving structure", async () => {
      const stampedPage = [
        "---",
        "id: 01JVERIFIED0000000000000000",
        "title: Retry logic",
        "type: flow",
        "role: area",
        "parent: PARENT",
        "provenance: outline",
        "generated_at_sha: old0000",
        'generated_at: "2026-01-01T00:00:00.000Z"',
        "generated_by:",
        "  agent_id: old-agent",
        "  version: old-version",
        "verified_at_sha: verified0",
        'verified_at: "2026-02-01T00:00:00.000Z"',
        "verified_by: human",
        "verified_source_clean: true",
        "references: []",
        "custom_field: keep-me",
        "---",
        "",
        "# Retry logic",
        "",
        "Original prose.",
        "",
      ].join("\n");
      await writeFile(join(wikiDir, "retry-logic.mdx"), stampedPage, "utf8");
      const later = stampingGit({ cwd, extraCommits: 1 });

      const updated = await savePage(
        input({
          id: "01JVERIFIED0000000000000000",
          title: "Retry policy",
          body: "# Retry policy\n\nRewritten direct-authoring prose.\n",
        }),
        {
          cwd,
          wikiDir,
          authority: "direct",
          git: later.git,
          now: () => new Date("2026-08-13T00:00:00.000Z"),
        },
      );
      expect(updated.status).toBe("updated");

      const source = await readFile(join(wikiDir, "retry-logic.mdx"), "utf8");
      const fm = splitPage(source)!.frontmatter;
      expect(fm.id).toBe("01JVERIFIED0000000000000000");
      expect(fm.role).toBe("area");
      expect(fm.parent).toBe("PARENT");
      expect(fm.provenance).toBe("outline");
      expect(splitPage(source)!.data.custom_field).toBe("keep-me");
      expect(fm.generated_at_sha).toBe(later.stamp);
      expect(fm.generated_at).toBe("2026-08-13T00:00:00.000Z");
      expect(fm.generated_by).toEqual({ agent_id: "direct", version: null });
      expect(fm.verified_at_sha).toBeUndefined();
      expect(fm.verified_at).toBeUndefined();
      expect(fm.verified_by).toBeUndefined();
      expect(fm.verified_source_clean).toBeUndefined();
    });

    it("preserves a persisted structural role on a legitimate direct update", async () => {
      const areaPage = [
        "---",
        "id: 01JAREA00000000000000000000",
        "title: Retry area",
        "type: overview",
        "role: area",
        "provenance: outline",
        "generated_at_sha: old0000",
        "references: []",
        "---",
        "",
        "# Retry area",
        "",
      ].join("\n");
      await writeFile(join(wikiDir, "retry-area.mdx"), areaPage, "utf8");

      const updated = await savePage(
        input({
          id: "01JAREA00000000000000000000",
          title: "Retry area",
          type: "overview",
          body: "role: category\n\n# Retry area\n\nRewritten area prose.\n",
        }),
        { cwd, wikiDir, authority: "direct", git },
      );
      expect(updated.status).toBe("updated");
      const source = await readFile(join(wikiDir, "retry-area.mdx"), "utf8");
      expect(splitPage(source)!.frontmatter.role).toBe("area");
    });

    it("rejects a parent change, pointing at Consolidation", async () => {
      const root = await savePage(input(), { cwd, wikiDir, authority: "direct", git });
      const other = await savePage(
        input({ title: "Session tokens", body: "Prose.\n" }),
        { cwd, wikiDir, authority: "direct", git },
      );
      expect(root.status).toBe("created");
      expect(other.status).toBe("created");
      if (root.status !== "created" || other.status !== "created") return;

      const moved = await savePage(
        input({ id: root.page.id, parentId: other.page.id }),
        { cwd, wikiDir, authority: "direct", git },
      );
      expect(moved.status).toBe("invalid");
      if (moved.status === "invalid") {
        expect(moved.errors[0]).toContain("Consolidation");
      }

      // Same (unchanged) parent is accepted — a no-op, not a move.
      const same = await savePage(
        input({ id: root.page.id, parentId: undefined }),
        { cwd, wikiDir, authority: "direct", git },
      );
      expect(same.status).toBe("updated");
    });

    it("errors on an unknown id, naming it", async () => {
      await expect(
        savePage(input({ id: "01UNKNOWNUNKNOWNUNKNOWN000" }), {
          cwd,
          wikiDir,
          authority: "direct",
          git,
        }),
      ).rejects.toThrowError(/01UNKNOWNUNKNOWNUNKNOWN000/);
    });

    it("applies strict validation on update and leaves the original intact", async () => {
      const created = await savePage(input(), { cwd, wikiDir, authority: "direct", git });
      expect(created.status).toBe("created");
      if (created.status !== "created") return;
      const before = await readFile(join(wikiDir, "login-handling.mdx"), "utf8");

      const bad = await savePage(
        input({
          id: created.page.id,
          body: '<Citation path="src/auth.ts" symbol="gone" />\n',
        }),
        { cwd, wikiDir, authority: "direct", git },
      );
      expect(bad.status).toBe("invalid");
      const after = await readFile(join(wikiDir, "login-handling.mdx"), "utf8");
      expect(after).toBe(before);
    });

    it("refuses an update over evidence newer than this checkout, with its Checkout remedy, writing nothing", async () => {
      // Saved from a clone at the trunk's tip...
      const tip = stampingGit({ cwd, extraCommits: 1 });
      const created = await savePage(input(), { cwd, wikiDir, authority: "direct", git: tip.git });
      expect(created.status).toBe("created");
      if (created.status !== "created") return;
      const before = await snapshotTree(wikiDir);

      // ...then rewritten from one a commit behind it. The update rebuilds its
      // References from the body, so only the Page on disk still holds the
      // newer stamp: that is what the write is judged against (I6).
      const behind = stampingGit({ cwd, extraCommits: 1, behind: 1 });
      const outcome = await savePage(
        input({ id: created.page.id, body: "# Login handling\n\nRewritten prose.\n" }),
        { cwd, wikiDir, authority: "direct", git: behind.git },
      );

      expect(outcome).toEqual({
        status: "needs-checkout-remedy",
        code: "checkout-behind",
        remedy: "pull",
        values: [tip.stamp],
        readAt: null,
        message: expect.stringContaining("Monotone capture"),
      });
      expect(await snapshotTree(wikiDir)).toEqual(before);

      // Pulled to the tip, the same update lands.
      const pulled = await savePage(
        input({ id: created.page.id, body: "# Login handling\n\nRewritten prose.\n" }),
        { cwd, wikiDir, authority: "direct", git: tip.git },
      );
      expect(pulled.status).toBe("updated");
    });

    it("does not dedup against itself or others on update (retitle allowed)", async () => {
      const created = await savePage(input(), { cwd, wikiDir, authority: "direct", git });
      expect(created.status).toBe("created");
      if (created.status !== "created") return;

      // Same title back at itself — findDuplicate would score 1.0, but update
      // skips dedup: rewriting the page is the resolution of a duplicate.
      const same = await savePage(input({ id: created.page.id }), {
        cwd,
        wikiDir,
        authority: "direct",
        git,
      });
      expect(same.status).toBe("updated");
    });

    it("reads the update target under the lock, preserving an intervening write", async () => {
      const created = await savePage(input(), { cwd, wikiDir, authority: "direct", git });
      expect(created.status).toBe("created");
      if (created.status !== "created") return;

      const path = join(wikiDir, "login-handling.mdx");
      const before = await readFile(path, "utf8");
      await writeFile(path, before.replace("\n---\n", "\ncustom_field: old\n---\n"), "utf8");

      let intervened = false;
      _setAfterLockAcquireForTests(async (lockedDir) => {
        if (intervened || lockedDir !== wikiDir) return;
        intervened = true;
        const current = readFileSync(path, "utf8");
        writeFileSync(
          path,
          current.replace("custom_field: old", "custom_field: intervening"),
          "utf8",
        );
      });
      try {
        const updated = await savePage(
          input({ id: created.page.id, body: "# Login handling\n\nUpdated prose.\n" }),
          {
            cwd,
            wikiDir,
            authority: "direct",
            git,
            now: () => new Date("2026-08-13T00:00:00.000Z"),
          },
        );
        expect(updated.status).toBe("updated");
      } finally {
        _setAfterLockAcquireForTests(null);
      }

      const final = splitPage(await readFile(path, "utf8"))!;
      expect(final.data.custom_field).toBe("intervening");
      expect(final.body).toContain("Updated prose.");
    });
  });

  it("returns busy while another writer holds the lock", async () => {
    expect(await acquireCrossProcessLock(wikiWriteLockDir(wikiDir))).not.toBeNull();
    try {
      const outcome = await savePage(input(), {
        cwd,
        wikiDir,
        authority: "direct",
        git,
        lockWaitMs: 50,
      });
      expect(outcome.status).toBe("busy");
    } finally {
      await releaseCrossProcessLock(wikiWriteLockDir(wikiDir));
    }
  });
});
