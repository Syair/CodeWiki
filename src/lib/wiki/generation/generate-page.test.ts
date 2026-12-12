import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import { createFakeGit } from "@/test/fake-git";
import { stampingGit } from "@/test/stamping-git";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { computeCoverage } from "@/lib/wiki/coverage/coverage";
import { capabilitySearchHits } from "@/lib/wiki/search/capability-search";
import { regeneratePage } from "./regenerate-page";
import { generatePage } from "./generate-page";
import type { GenEvent } from "./gen-events";
import { confirmationMisuseMessage } from "@/lib/wiki/publication/monotone-capture";
import { resolveAnchor } from "@/lib/wiki/publication/publication";
import { commitWikiBatch } from "@/lib/wiki/publication/batch-commit";
import { CODEWIKI_PAGE_COMPLETE } from "@/lib/wiki/page/page-completeness";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { _setAfterLockAcquireForTests } from "@/lib/wiki/store/write-lock";
import { roleOf } from "@/lib/wiki/page/schema";
import { writeRoutingMap } from "@/lib/wiki/store/routing-map";
import { readCommittedRoutingMap } from "@/test/routing-map-file";
import { extractMdx } from "@/lib/wiki/page/extract";
import { checkDriftForPaths } from "@/lib/wiki/freshness/affected";
import { scratchDir } from "@/test/scratch-dir";
import { createFakeAgent } from "@/test/agents";

const AMBIGUOUS_HANDLE = `export const api = {
  handle(req: string) { return req; },
};

export const legacy = {
  handle(req: string) { return req.trim(); },
};
`;

/**
 * Fake-driven tests for the per-page generation pipeline — the payoff of the
 * Agent seam (COD-42). Injecting a `createFakeAgent` makes the interface its
 * test surface, exercising phase transitions, streaming, the validation retry,
 * agent failure, and cancellation with no `claude`/`codex` on PATH.
 */

const fenceWithoutMarker = (body: string) => "```mdx\n" + body + "\n```";
const fence = (body: string) =>
  `${fenceWithoutMarker(body)}\n${CODEWIKI_PAGE_COMPLETE}`;

// The tmp cwd is not a git repo; the fake GitPort supplies the sha stamp,
// modelling an ordinary clone whose HEAD is on origin/main (I2).
let fakeGit: GitPort;
/** What a Page generated against {@link fakeGit} is stamped with. */
let stamp: string;

const validPage = (title: string, extra = "") =>
  fence(
    `---\ntitle: ${title}\ntype: module\ngenerated_at_sha: abc123\n---\n\nBody prose.${extra ? `\n\n${extra}` : ""}\n`,
  );

const storedPage = (input: {
  id: string;
  title: string;
  type?: string;
  role?: string;
  parent?: string;
}) =>
  [
    "---",
    `id: ${input.id}`,
    `title: ${input.title}`,
    `type: ${input.type ?? "module"}`,
    ...(input.role ? [`role: ${input.role}`] : []),
    ...(input.parent ? [`parent: ${input.parent}`] : []),
    "generated_at_sha: abc123",
    "references: []",
    "---",
    "",
    `# ${input.title}`,
    "",
    "Stored page prose.",
    "",
  ].join("\n");

// A test whose generation succeeds publishes a Page through the wiki write lock
// and rebuilds the Routing map on disk: about 0.1 s alone, up to 2.5 s under
// local load, and past 5 s once on a loaded Windows runner. Refusals that stop
// before publication keep the default (COD-327).
const PUBLICATION_TIMEOUT = 15_000;

describe("generatePage (fake agent)", () => {
  let cwd: string;
  let wikiDir: string;
  beforeEach(async () => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
    cwd = await scratchDir("gen-page-");
    wikiDir = join(cwd, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
    ({ git: fakeGit, stamp } = stampingGit({ cwd }));
  });
  afterEach(async () => {
    _setAfterLockAcquireForTests(null);
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  });

  it("reuses current Planning evidence and rejects a changed excerpt before deferred publication", { timeout: PUBLICATION_TIMEOUT }, async () => {
    await writeFile(join(cwd, "entry.ts"), "export const value = 1;\n");
    const agent = createFakeAgent({ respond: validPage("Evidence page") });
    const events: GenEvent[] = [];
    const result = await generatePage({ authority: "human", cwd, wikiDir, agent, git: fakeGit, topic: "Evidence page", type: "module",
      candidateReferences: [{ kind: "file", path: "entry.ts" }], deferPublish: true, onEvent: event => events.push(event) });
    expect(agent.calls[0].prompt).toContain("export const value = 1");
    expect(events).toContainEqual(expect.objectContaining({ kind: "timing", stage: "source-evidence" }));
    expect(result.ok).toBe(true);
    if (!result.ok || !("publication" in result)) throw new Error("Expected deferred page");
    await writeFile(join(cwd, "entry.ts"), "export const value = 2;\n");
    await expect(result.publication()).rejects.toThrow(/evidence/i);
  });

  it("refuses evidence changed while the model was writing", async () => {
    await writeFile(join(cwd, "entry.ts"), "export const value = 1;\n");
    const fake = createFakeAgent({ respond: validPage("Changed evidence") });
    const agent = { ...fake, invoke: async (...args: Parameters<typeof fake.invoke>) => {
      await writeFile(join(cwd, "entry.ts"), "export const value = 2;\n");
      return fake.invoke(...args);
    } };
    const result = await generatePage({ authority: "human", cwd, wikiDir, agent, git: fakeGit, topic: "Changed evidence", type: "module",
      targetFiles: ["entry.ts"] });
    expect(result).toMatchObject({ ok: false, phase: "evidence" });
  });

  it("can disable evidence reuse without removing generation", { timeout: PUBLICATION_TIMEOUT }, async () => {
    await writeFile(join(cwd, "entry.ts"), "export const privateMarker = 1;\n");
    const agent = createFakeAgent({ respond: validPage("No evidence") });
    const result = await generatePage({ authority: "human", cwd, wikiDir, agent, git: fakeGit, topic: "No evidence", type: "module",
      candidateReferences: [{ kind: "file", path: "entry.ts" }], reuseSourceEvidence: false });
    expect(result.ok).toBe(true);
    expect(agent.calls[0].prompt).not.toContain("privateMarker");
  });

  it("generates a page, streams stdout, and writes it to disk", { timeout: PUBLICATION_TIMEOUT }, async () => {
    const agent = createFakeAgent({
      respond: fence(
        [
          "---",
          "title: Retry logic",
          "type: module",
          "generated_at_sha: abc123",
          'generated_at: "2020-01-01T00:00:00.000Z"',
          "generated_by:",
          "  agent_id: untrusted-agent",
          "  version: untrusted-version",
          "---",
          "",
          "Body prose.",
          "",
        ].join("\n"),
      ),
    });
    // A caller may carry an anchor but not invent one, so the fixed stamp this
    // asserts has to be minted through Publication.
    const minted = await resolveAnchor({
      cwd,
      wikiDir,
      git: fakeGit,
      authority: "human",
      now: () => new Date("2026-08-12T12:34:56.000Z"),
    });
    expect(minted.ok).toBe(true);
    if (!minted.ok) return;

    const events: GenEvent[] = [];
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Retry logic",
      cwd,
      wikiDir,
      anchor: minted.anchor,
      onEvent: (e) => events.push(e),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.slug).toBe("retry-logic");
    expect(result.attempts).toBe(1);

    // The page landed on disk under the resolved slug.
    const written = await readFile(join(wikiDir, "retry-logic.mdx"), "utf8");
    expect(written).toContain("title: Retry logic");
    const frontmatter = splitPage(written)!.frontmatter;
    expect(frontmatter.generated_at_sha).toBe(stamp);
    expect(frontmatter.generated_at).toBe("2026-08-12T12:34:56.000Z");
    expect(frontmatter.generated_by).toEqual({
      agent_id: "fake",
      version: "fake-1.0",
    });
    expect(written).not.toContain("abc123");
    expect(written).not.toContain("untrusted-agent");

    // The agent saw exactly one invocation, in the source root.
    expect(agent.calls).toHaveLength(1);
    expect(agent.calls[0].opts.cwd).toBe(cwd);

    // Phase markers + streamed stdout + done all surfaced through onEvent.
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain("start");
    expect(events.find((event) => event.kind === "start")).toMatchObject({
      agentId: "fake",
      agentModel: null,
    });
    expect(kinds).toContain("done");
    const streamed = events
      .filter((e): e is Extract<GenEvent, { kind: "agent-stdout" }> => e.kind === "agent-stdout")
      .map((e) => e.data)
      .join("");
    expect(streamed).toContain("title: Retry logic");
  });

  it("rejects a generated Citation without a path and writes nothing", async () => {
    const malformed = fence(
      [
        "---",
        "title: Broken citation",
        "type: module",
        "generated_at_sha: abc123",
        "---",
        "",
        'See <Citation symbol="login" />.',
        "",
      ].join("\n"),
    );
    const agent = createFakeAgent({ respond: malformed });
    const extracted = extractMdx(malformed);
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Broken citation",
      cwd,
      wikiDir,
      git: fakeGit,
      initialOutput: { source: extracted.source, complete: extracted.complete },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join("\n")).toContain(
        'missing required "path" attribute',
      );
    }
    expect(agent.calls).toHaveLength(1);
    await expect(readFile(join(wikiDir, "broken-citation.mdx"), "utf8")).rejects.toThrow();
  });

  it("preserves the original Page when both attempts cite a missing file", { timeout: PUBLICATION_TIMEOUT }, async () => {
    const prior = storedPage({ id: "AUTH", title: "Authentication" });
    const path = join(wikiDir, "authentication.mdx");
    await writeFile(path, prior);
    const agent = createFakeAgent({
      respond: validPage("Authentication", 'See <Citation path="missing.ts" lines={[1, 1]} />.'),
    });
    const result = await regeneratePage({
      authority: "human", agent, topic: "Authentication", slug: "authentication", cwd, wikiDir, git: fakeGit,
    });
    expect(result).toMatchObject({ ok: false, phase: "validation", attempts: 2 });
    expect(agent.calls[1].prompt).toContain('"missing.ts": cited file does not exist');
    expect(await readFile(path, "utf8")).toBe(prior);
  });

  it.each([false, true])("refuses a changed Agent citation outside Planning evidence at handoff (batch: %s)", { timeout: PUBLICATION_TIMEOUT }, async (batch) => {
    const file = join(cwd, "auth.ts");
    await writeFile(file, "export function login() { return true; }\n");
    const edit = () => writeFile(file, "export function login() { return false; }\n");
    const agent = createFakeAgent({
      respond: validPage("Authentication", 'See <Citation path="auth.ts" symbol="login" />.'),
    });
    const request = { authority: "human" as const, agent, topic: "Authentication", cwd, wikiDir, git: fakeGit };
    if (batch) {
      const result = await generatePage({ ...request, deferPublish: true });
      if (!result.ok || !("publication" in result)) throw new Error("Expected a deferred Page");
      await edit();
      await expect(result.publication()).rejects.toThrow(/evidence changed/i);
    } else {
      _setAfterLockAcquireForTests(async () => { if (agent.calls.length) await edit(); });
      const result = await generatePage(request);
      expect(result).toMatchObject({ ok: false, phase: "evidence", preservedSource: expect.stringContaining("auth.ts") });
    }
    expect(agent.calls).toHaveLength(1);
    await expect(readFile(join(wikiDir, "authentication.mdx"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retries a missing Citation on creation and rechecks the file at batch handoff", { timeout: PUBLICATION_TIMEOUT }, async () => {
    await writeFile(join(cwd, "auth.ts"), "export function login() {}\n");
    const agent = createFakeAgent({
      respond: [
        validPage("Authentication", 'See <Citation path="absent.ts" />.'),
        validPage("Authentication", 'See <Citation path="auth.ts" symbol="login" />.'),
      ],
    });
    const result = await generatePage({
      authority: "human", agent, topic: "Authentication", cwd, wikiDir, git: fakeGit, deferPublish: true,
    });
    expect(result).toMatchObject({ ok: true, attempts: 2 });
    if (!result.ok || !("publication" in result)) throw new Error("Expected a deferred Page");
    await rm(join(cwd, "auth.ts"));
    await expect(result.publication()).rejects.toThrow(/auth.ts.*cited file/);
    await expect(readFile(join(wikiDir, "authentication.mdx"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("stamps a fresh overview as content when the agent injects an Area role", { timeout: PUBLICATION_TIMEOUT }, async () => {
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "auth.ts"), "export const auth = true;\n", "utf8");
    const agent = createFakeAgent({
      respond: fence(
        [
          "---",
          "title: Authentication overview",
          "type: overview",
          "role: area",
          "generated_at_sha: untrusted",
          "---",
          "",
          "# Authentication overview",
          "",
          'This overview explains the authentication boundary in <Citation path="src/auth.ts" />.',
          "",
        ].join("\n"),
      ),
    });

    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Authentication overview",
      type: "overview",
      cwd,
      wikiDir,
      git: fakeGit,
    });

    expect(result.ok).toBe(true);
    const written = splitPage(
      await readFile(join(wikiDir, "authentication-overview.mdx"), "utf8"),
    )!;
    expect(written.frontmatter.role).toBe("content");

    const map = await readCommittedRoutingMap(wikiDir);
    expect(map?.pages[0]).toMatchObject({ role: "content", type: "overview" });
    const coverage = computeCoverage({
      universe: ["src/auth.ts"],
      edges: [],
      map: map!,
    });
    expect(coverage.totals).toMatchObject({ documented: 1, mapped: 0 });
  });

  it("stamps a content role when the agent emits an overview the caller never asked for", { timeout: PUBLICATION_TIMEOUT }, async () => {
    // Expansion passes no `type` at all, so the requested type and the emitted
    // one routinely differ. An unstamped `overview` infers Area, so
    // deciding the role from what the *caller* asked would let an Agent mint
    // structural Area status just by writing `type: overview`.
    const agent = createFakeAgent({
      respond: fence(
        [
          "---",
          "title: Session handling",
          "type: overview",
          "generated_at_sha: untrusted",
          "references: []",
          "---",
          "",
          "# Session handling",
          "",
          "Prose about how sessions are handled across the app.",
          "",
        ].join("\n"),
      ),
    });

    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Session handling",
      cwd,
      wikiDir,
      git: fakeGit,
      provenance: "agent-expand",
    });

    expect(result.ok).toBe(true);
    const written = splitPage(
      await readFile(join(wikiDir, "session-handling.mdx"), "utf8"),
    )!;
    expect(written.frontmatter.role).toBe("content");
    expect(roleOf(written.frontmatter)).toBe("content");
  });

  it("stamps the full bootstrap Area community while preserving Agent evidence", { timeout: PUBLICATION_TIMEOUT }, async () => {
    const files = Array.from({ length: 60 }, (_, index) => `src/community/${index}.ts`);
    await Promise.all(
      files.map(async (path) => {
        const absolute = join(cwd, path);
        await mkdir(join(absolute, ".."), { recursive: true });
        await writeFile(absolute, `export const value${path.replace(/[^A-Za-z0-9]/g, "_")} = 1;\n`, "utf8");
      }),
    );
    const agent = createFakeAgent({
      respond: fence(
        [
          "---",
          "title: Large subsystem",
          "type: overview",
          "generated_at_sha: untrusted",
          "references:",
          "  - kind: file",
          `    path: ${files[0]}`,
          "---",
          "",
          '# Large subsystem\n\nSee <Citation path="src/community/0.ts" symbol="valuesrc_community_0_ts" />.',
          "",
        ].join("\n"),
      ),
    });
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Large subsystem",
      type: "overview",
      cwd,
      wikiDir,
      git: fakeGit,
      areaFiles: files,
    });

    expect(result.ok).toBe(true);
    const written = splitPage(await readFile(join(wikiDir, "large-subsystem.mdx"), "utf8"))!;
    expect(written.frontmatter.role).toBe("area");
    expect(written.frontmatter.references.map((reference) => reference.path)).toEqual([...files].sort());
    expect(written.frontmatter.references[0]?.body_hash).toMatch(/^[0-9a-f]{16}$/);
    expect(written.body).toContain(
      '<Citation path="src/community/0.ts" symbol="valuesrc_community_0_ts" />',
    );

    const map = await readCommittedRoutingMap(wikiDir);
    expect(map?.pages[0]).toMatchObject({ role: "area", references: [...files].sort() });
    const coverage = computeCoverage({ universe: files, edges: [], map: map! });
    expect(coverage.totals).toEqual({ files: 60, documented: 0, mapped: 60, unmapped: 0 });
  });

  it("canonicalizes generated Citation and Reference paths before capture", { timeout: PUBLICATION_TIMEOUT }, async () => {
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(
      join(cwd, "src", "Auth.ts"),
      "export function login(user: string): boolean {\n  return user.length > 0;\n}\n",
      "utf8",
    );
    const agent = createFakeAgent({
      respond: fence(
        [
          "---",
          "title: Authentication",
          "type: flow",
          "generated_at_sha: fake123",
          "references:",
          "  - kind: symbol",
          "    path: SRC\\\\auth.ts",
          "    symbol: login",
          "---",
          "",
          '# Authentication\n\nSee <Citation path=".\\\\src\\\\auth.ts" symbol="login" />.',
          "",
        ].join("\n"),
      ),
    });
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Authentication",
      cwd,
      wikiDir,
      git: stampingGit({ cwd, files: ["src/Auth.ts"] }).git,
    });
    expect(result.ok).toBe(true);
    const source = await readFile(join(wikiDir, "authentication.mdx"), "utf8");
    expect(source).toContain('<Citation path="src/Auth.ts" symbol="login" />');
    expect(splitPage(source)!.frontmatter.references[0].path).toBe("src/Auth.ts");
    const map = await readCommittedRoutingMap(wikiDir);
    expect(map?.byFile["src/Auth.ts"]).toHaveLength(1);
    const coverage = computeCoverage({ universe: ["src/Auth.ts"], edges: [], map: map! });
    expect(coverage.totals.documented).toBe(1);
    const drift = await checkDriftForPaths({ cwd, wikiDir }, [".\\src\\auth.ts"], {
      git: createFakeGit({ files: ["src/Auth.ts"], changedFiles: ["src/Auth.ts"] }),
    });
    expect(drift.ok && drift.pages.map((page) => page.slug)).toEqual(["authentication"]);
  });

  it("derives References from canonicalized Citations and ignores an Agent-written list", { timeout: PUBLICATION_TIMEOUT }, async () => {
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(
      join(cwd, "src", "Auth.ts"),
      "export function login(user: string): boolean {\n  return user.length > 0;\n}\n",
      "utf8",
    );
    const agent = createFakeAgent({
      respond: fence(
        [
          "---",
          "title: Authentication",
          "type: flow",
          "references:",
          "  - kind: file",
          "    path: src/invented.ts",
          "---",
          "",
          "# Authentication",
          "",
          'This page explains <Citation path="SRC\\\\auth.ts" symbol="login" />.',
          "",
        ].join("\n"),
      ),
    });
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Authentication",
      cwd,
      wikiDir,
      git: stampingGit({ cwd, files: ["src/Auth.ts"] }).git,
    });

    expect(result.ok).toBe(true);
    const source = await readFile(join(wikiDir, "authentication.mdx"), "utf8");
    const page = splitPage(source)!;
    expect(page.frontmatter.references).toHaveLength(1);
    expect(page.frontmatter.references[0].path).toBe("src/Auth.ts");
    expect(page.frontmatter.references[0].body_hash).toMatch(/^[0-9a-f]{16}$/);
    expect(page.frontmatter.generated_at_sha).toBe(stamp);
    const map = await readCommittedRoutingMap(wikiDir);
    expect(map?.byFile["src/Auth.ts"]).toHaveLength(1);
    expect(map?.byFile["src/invented.ts"]).toBeUndefined();
  });

  it("rejects a backticked Citation of a real file and repairs it on the one retry", { timeout: PUBLICATION_TIMEOUT }, async () => {
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(
      join(cwd, "src", "Auth.ts"),
      "export function login(user: string): boolean {\n  return user.length > 0;\n}\n",
      "utf8",
    );
    const authPage = (citation: string) =>
      fence(`---\ntitle: Authentication\ntype: flow\n---\n\n# Authentication\n\nLogin starts here. ${citation}\n`);
    const agent = createFakeAgent({
      respond: [
        authPage('`<Citation path="src/Auth.ts" symbol="login" />`'),
        authPage('<Citation path="src/Auth.ts" symbol="login" />'),
      ],
    });
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Authentication",
      cwd,
      wikiDir,
      git: stampingGit({ cwd, files: ["src/Auth.ts"] }).git,
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.attempts).toBe(2);
    expect(agent.calls[1].prompt).toContain("is wrapped in backticks, so it renders as code and cites nothing");
    const source = await readFile(join(wikiDir, "authentication.mdx"), "utf8");
    expect(splitPage(source)!.frontmatter.references).toMatchObject([
      { kind: "symbol", path: "src/Auth.ts", symbol: "login" },
    ]);
  });

  it("keeps ambiguous generated symbol evidence hashless instead of guessing", { timeout: PUBLICATION_TIMEOUT }, async () => {
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "ambiguous.ts"), AMBIGUOUS_HANDLE, "utf8");
    const agent = createFakeAgent({
      respond: fence(
        [
          "---",
          "title: Ambiguous handles",
          "type: flow",
          "generated_at_sha: fake123",
          "references:",
          "  - kind: symbol",
          "    path: src/ambiguous.ts",
          "    symbol: handle",
          "---",
          "",
          '# Ambiguous handles\n\nSee <Citation path="src/ambiguous.ts" symbol="handle" />.',
          "",
        ].join("\n"),
      ),
    });
    const { git } = stampingGit({
      cwd,
      files: ["src/ambiguous.ts"],
      changedFiles: ["src/ambiguous.ts"],
    });
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Ambiguous handles",
      cwd,
      wikiDir,
      git,
    });

    expect(result.ok).toBe(true);
    const source = await readFile(join(wikiDir, "ambiguous-handles.mdx"), "utf8");
    const page = splitPage(source)!;
    expect(page.frontmatter.references[0].body_hash).toBeUndefined();
    const drift = await checkDriftForPaths({ cwd, wikiDir }, ["src/ambiguous.ts"], { git });
    expect(drift.ok).toBe(true);
    if (drift.ok) expect(drift.pages[0].state).toBe("unknown");
  });

  it("requires an explicit create parent to exist and be structurally valid", { timeout: PUBLICATION_TIMEOUT }, async () => {
    const missingAgent = createFakeAgent({ respond: validPage("Child page") });
    const missing = await generatePage({
      authority: "human",
      agent: missingAgent,
      topic: "Child page",
      cwd,
      wikiDir,
      parent: "MISSING_PARENT",
      git: fakeGit,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.errors.join("\n")).toContain("MISSING_PARENT");
    expect(missingAgent.calls).toHaveLength(0);
    await expect(readFile(join(wikiDir, "child-page.mdx"), "utf8")).rejects.toThrow();

    await writeFile(
      join(wikiDir, "parent.mdx"),
      storedPage({ id: "PARENT", title: "Parent page" }),
      "utf8",
    );
    const validAgent = createFakeAgent({ respond: validPage("Child page") });
    const valid = await generatePage({
      authority: "human",
      agent: validAgent,
      topic: "Child page",
      cwd,
      wikiDir,
      parent: "PARENT",
      git: fakeGit,
    });
    expect(valid.ok).toBe(true);
    const written = splitPage(await readFile(join(wikiDir, "child-page.mdx"), "utf8"))!;
    expect(written.frontmatter.parent).toBe("PARENT");

    await writeFile(
      join(wikiDir, "nested-category.mdx"),
      storedPage({
        id: "NESTED_CATEGORY",
        title: "Nested category",
        type: "overview",
        role: "category",
        parent: "PARENT",
      }),
      "utf8",
    );
    await writeRoutingMap(wikiDir);
    const invalidAgent = createFakeAgent({ respond: validPage("Another child") });
    const invalid = await generatePage({
      authority: "human",
      agent: invalidAgent,
      topic: "Another child",
      cwd,
      wikiDir,
      parent: "NESTED_CATEGORY",
      git: fakeGit,
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.errors.join("\n")).toContain("structurally invalid");
    expect(invalidAgent.calls).toHaveLength(0);
  });

  it("refuses a parent whose ancestor chain loops or dangles, before invoking the Agent (COD-199)", async () => {
    const pages: Array<[string, { id: string; title: string; parent?: string }]> = [
      ["loop-a.mdx", { id: "LOOP_A", title: "Loop A", parent: "LOOP_B" }],
      ["loop-b.mdx", { id: "LOOP_B", title: "Loop B", parent: "LOOP_A" }],
      ["self-loop.mdx", { id: "SELF", title: "Self loop", parent: "SELF" }],
      ["orphaned.mdx", { id: "ORPHANED", title: "Orphaned", parent: "GHOST" }],
    ];
    for (const [file, page] of pages) {
      await writeFile(join(wikiDir, file), storedPage(page), "utf8");
    }
    await writeRoutingMap(wikiDir);

    const refusal = async (parent: string) => {
      const agent = createFakeAgent({ respond: validPage("Child page") });
      const result = await generatePage({ authority: "human", agent, topic: "Child page", cwd, wikiDir, parent, git: fakeGit });
      expect(agent.calls).toHaveLength(0);
      return result.ok ? "" : result.errors.join("\n");
    };
    expect(await refusal("LOOP_A")).toContain("its ancestor chain contains a cycle");
    expect(await refusal("SELF")).toContain("its ancestor chain contains a cycle");
    expect(await refusal("ORPHANED")).toContain('ancestor "GHOST" is missing from the routing map');
  });

  it("rejects regeneration parent changes, including descendant, missing, and null targets", async () => {
    await writeFile(
      join(wikiDir, "root-page.mdx"),
      storedPage({ id: "ROOT", title: "Root page" }),
      "utf8",
    );
    await writeFile(
      join(wikiDir, "child-page.mdx"),
      storedPage({ id: "CHILD", title: "Child page", parent: "ROOT" }),
      "utf8",
    );
    await writeFile(
      join(wikiDir, "grandchild-page.mdx"),
      storedPage({ id: "GRANDCHILD", title: "Grandchild page", parent: "CHILD" }),
      "utf8",
    );

    for (const parent of ["GRANDCHILD", "MISSING_PARENT", null]) {
      const agent = createFakeAgent({ respond: validPage("Child page") });
      const result = await regeneratePage({
        authority: "human",
        agent,
        topic: "Child page",
        cwd,
        wikiDir,
        slug: "child-page",
        parent,
        git: fakeGit,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        const message = result.errors.join("\n");
        expect(message).toContain("Consolidation");
        if (parent) expect(message).toContain(parent);
      }
      expect(agent.calls).toHaveLength(0);
    }

    const unchanged = splitPage(await readFile(join(wikiDir, "child-page.mdx"), "utf8"))!;
    expect(unchanged.frontmatter.parent).toBe("ROOT");
  });

  it.each([
    ["Coverage", "coverage-2"],
    ["Models", "models-2"],
  ])("suffixes the reserved %s static-route slug", async (title, expectedSlug) => {
    const agent = createFakeAgent({ respond: validPage(title) });
    const result = await generatePage({
      authority: "human",
      agent,
      topic: title,
      cwd,
      wikiDir,
      git: fakeGit,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.slug).toBe(expectedSlug);
    await expect(readFile(join(wikiDir, `${expectedSlug}.mdx`), "utf8")).resolves.toContain(
      `title: ${title}`,
    );
  }, PUBLICATION_TIMEOUT);

  it("defers disk publication for an outer batch commit", { timeout: PUBLICATION_TIMEOUT }, async () => {
    const agent = createFakeAgent({ respond: validPage("Deferred page") });
    const prepared = await generatePage({
      authority: "human",
      agent,
      topic: "Deferred page",
      cwd,
      wikiDir,
      git: fakeGit,
      deferPublish: true,
    });

    expect(prepared.ok).toBe(true);
    expect("publication" in prepared).toBe(true);
    await expect(
      readFile(join(wikiDir, "deferred-page.mdx"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    if (!(prepared.ok && "publication" in prepared)) return;

    const committed = await commitWikiBatch(wikiDir, [prepared.publication]);
    if (!committed.ok || !committed.results[0].ok) throw new Error("Expected the batch to land the Page");
    expect(committed.results[0].value.slug).toBe("deferred-page");
    await expect(
      readFile(join(wikiDir, "deferred-page.mdx"), "utf8"),
    ).resolves.toContain("title: Deferred page");
  });

  it("writes content after an inner fenced code example without a retry", { timeout: PUBLICATION_TIMEOUT }, async () => {
    const body = [
      "---",
      "title: Validation script",
      "type: module",
      "generated_at_sha: abc123",
      "---",
      "",
      "Run it manually from the repo root:",
      "",
      "```",
      "pnpm test",
      "```",
      "",
      "The command runs the suite.",
    ].join("\n");
    const agent = createFakeAgent({ respond: fence(body) });

    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Validation script",
      cwd,
      wikiDir,
      git: fakeGit,
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.attempts).toBe(1);
    expect(agent.calls).toHaveLength(1);
    const written = await readFile(join(wikiDir, "validation-script.mdx"), "utf8");
    expect(written).toContain("pnpm test");
    expect(written).toContain("The command runs the suite.");
  });

  it("retries an unresolved cross-link instead of writing a dangling edge", { timeout: PUBLICATION_TIMEOUT }, async () => {
    const agent = createFakeAgent({
      respond: [
        validPage("Retry logic", '<CrossLink page="Imaginary helper" />'),
        validPage("Retry logic"),
      ],
    });

    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Retry logic",
      cwd,
      wikiDir,
      git: fakeGit,
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.attempts).toBe(2);
    expect(agent.calls).toHaveLength(2);
    expect(agent.calls[1].prompt).toContain('CrossLink target "Imaginary helper"');
    expect(await readFile(join(wikiDir, "retry-logic.mdx"), "utf8")).not.toContain(
      "Imaginary helper",
    );
  });

  it("validates cross-links against the Pages on disk, not a stale committed map", { timeout: PUBLICATION_TIMEOUT }, async () => {
    // A committed map that predates a Page — a `git pull` brought the Page, or
    // it was written by hand — is not the map of the Pages on disk.
    await writeFile(
      join(wikiDir, "old-page.mdx"),
      storedPage({ id: "01JOLDPAGE0000000000000000", title: "Old page" }),
      "utf8",
    );
    await writeRoutingMap(wikiDir);
    await writeFile(
      join(wikiDir, "pulled-page.mdx"),
      storedPage({ id: "01JPULLEDPAGE0000000000000", title: "Pulled page" }),
      "utf8",
    );
    const agent = createFakeAgent({
      respond: [validPage("Retry logic", '<CrossLink page="Pulled page" />')],
    });

    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Retry logic",
      cwd,
      wikiDir,
      git: fakeGit,
    });

    expect(result.ok).toBe(true);
    expect(agent.calls).toHaveLength(1);
    expect(agent.calls[0].prompt).toContain("Pulled page");
    expect(await readFile(join(wikiDir, "retry-logic.mdx"), "utf8")).toContain(
      'id="01JPULLEDPAGE0000000000000"',
    );
  });

  it("authors capabilities end-to-end: prompted, validated, stamped, findable", { timeout: PUBLICATION_TIMEOUT }, async () => {
    // A real source file so capture can resolve + hash the capability's symbol.
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(
      join(cwd, "src", "cart.ts"),
      "export function computeCartValue(items: { price: number }[]) {\n" +
        "  return items.reduce((s, i) => s + i.price, 0);\n" +
        "}\n",
      "utf8",
    );
    const moduleWithCapabilities = fence(
      [
        "---",
        "title: Cart module",
        "type: module",
        "generated_at_sha: abc123",
        "capabilities:",
        "  - path: src/cart.ts",
        "    symbol: computeCartValue",
        "    purpose: sum the total price of all items in a shopping cart",
        "    status: exported",
        "---",
        "",
        "Body prose.",
        "",
      ].join("\n"),
    );
    const agent = createFakeAgent({ respond: moduleWithCapabilities });
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Cart module",
      type: "module",
      cwd,
      wikiDir,
      git: fakeGit,
    });
    expect(result.ok).toBe(true);

    // The generation prompt carries the Capabilities authoring instructions.
    expect(agent.calls[0].prompt).toContain("capabilities:");
    expect(agent.calls[0].prompt).toContain("searcher's terms");

    // The written page has a populated, schema-valid capabilities[] with
    // capture-stamped hashes (the drift pipeline sees it like a symbol ref).
    const written = await readFile(join(wikiDir, "cart-module.mdx"), "utf8");
    const caps = splitPage(written)!.frontmatter.capabilities;
    expect(caps).toHaveLength(1);
    expect(caps[0].status).toBe("exported");
    expect(caps[0].body_hash).toMatch(/^[0-9a-f]{16}$/);

    // And it is findable end-to-end by intent words the symbol name lacks.
    const hits = await capabilitySearchHits(cwd, wikiDir, "sum total prices");
    expect(hits).toHaveLength(1);
    expect(hits[0].symbol).toBe("computeCartValue");
    expect(hits[0].stale).toBe(false);
  });

  it("authors capabilities on a non-Module page — the gate is citations, not type", { timeout: PUBLICATION_TIMEOUT }, async () => {
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(
      join(cwd, "src", "cart.ts"),
      "export function computeCartValue(items: number[]) {\n" +
        "  return items.reduce((a, b) => a + b, 0);\n" +
        "}\n",
      "utf8",
    );
    // A flow page (not a Module) that cites a reusable function authors it.
    const flowWithCapabilities = fence(
      [
        "---",
        "title: Cart pricing",
        "type: flow",
        "generated_at_sha: abc123",
        "capabilities:",
        "  - path: src/cart.ts",
        "    symbol: computeCartValue",
        "    purpose: sum the total price of all items in a shopping cart",
        "    status: exported",
        "---",
        "",
        "Body prose.",
        "",
      ].join("\n"),
    );
    const agent = createFakeAgent({ respond: flowWithCapabilities });
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Cart pricing",
      type: "flow",
      cwd,
      wikiDir,
      git: fakeGit,
    });
    expect(result.ok).toBe(true);

    // The widened prompt asks any citing page for capabilities, not Module-only.
    expect(agent.calls[0].prompt).toContain("regardless of the page's type");
    expect(agent.calls[0].prompt).not.toContain("Non-module pages omit");

    // The flow page's capabilities are validated, stamped, and findable.
    const written = await readFile(join(wikiDir, "cart-pricing.mdx"), "utf8");
    const caps = splitPage(written)!.frontmatter.capabilities;
    expect(caps).toHaveLength(1);
    expect(caps[0].body_hash).toMatch(/^[0-9a-f]{16}$/);
    const hits = await capabilitySearchHits(cwd, wikiDir, "sum total prices");
    expect(hits.map((h) => h.symbol)).toEqual(["computeCartValue"]);
  });

  it("repairs a trailing-colon validation failure from the rejected MDX", { timeout: PUBLICATION_TIMEOUT }, async () => {
    const agent = createFakeAgent({
      respond: [
        validPage("Retry logic", "The route does more work:"),
        validPage("Retry logic", "The route then renders the page."),
      ],
    });
    const events: GenEvent[] = [];
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Retry logic",
      cwd,
      wikiDir,
      git: fakeGit,
      onEvent: (e) => events.push(e),
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.attempts).toBe(2);
    expect(agent.calls).toHaveLength(2);
    // The retry prompt restates the validation errors and feeds back the
    // rejected document so the Agent can repair it instead of starting over.
    expect(agent.calls[1].prompt).toContain("previous attempt failed validation");
    expect(agent.calls[1].prompt).toContain("trailing colon");
    expect(agent.calls[1].prompt).toContain("The route does more work:");
    expect(agent.calls[1].prompt).toContain("Make only the smallest edits needed");
    expect(agent.calls[1].prompt).not.toContain("## Your task");
    expect(events.some((e) => e.kind === "validation-error")).toBe(true);
  });

  it("feeds a Mermaid parser error into the existing repair retry", { timeout: PUBLICATION_TIMEOUT }, async () => {
    const brokenDiagram = [
      '<Mermaid title="Credential removal" chart={`sequenceDiagram',
      "  participant Store",
      "  participant Disk",
      "  Store->>Disk: delete provider; remove file if empty",
      '`} />',
    ].join("\n");
    const repairedDiagram = brokenDiagram.replace(
      "delete provider; remove file if empty",
      "delete provider, remove file if empty",
    );
    const agent = createFakeAgent({
      respond: [
        validPage("Credential lifecycle", brokenDiagram),
        validPage("Credential lifecycle", repairedDiagram),
      ],
    });

    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Credential lifecycle",
      cwd,
      wikiDir,
      git: fakeGit,
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.attempts).toBe(2);
    expect(agent.calls).toHaveLength(2);
    expect(agent.calls[1].prompt).toContain('Mermaid "Credential removal"');
    expect(agent.calls[1].prompt).toContain("Parse error on line 4");
    const written = await readFile(
      join(wikiDir, "credential-lifecycle.mdx"),
      "utf8",
    );
    expect(written).toContain("delete provider, remove file if empty");
    expect(written).not.toContain("delete provider; remove file if empty");
  });

  it("validates and writes a prefetched grouped document without another Agent call", { timeout: PUBLICATION_TIMEOUT }, async () => {
    const agent = createFakeAgent({ respond: "should not run" });
    const extracted = extractMdx(validPage("Grouped auth"));
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Grouped auth",
      cwd,
      wikiDir,
      git: fakeGit,
      initialOutput: { source: extracted.source, complete: extracted.complete },
    });

    expect(result.ok).toBe(true);
    expect(agent.calls).toHaveLength(0);
    expect(await readFile(join(wikiDir, "grouped-auth.mdx"), "utf8")).toContain("title: Grouped auth");
  });

  it("retries a missing grouped document through the existing single-Page path", { timeout: PUBLICATION_TIMEOUT }, async () => {
    const agent = createFakeAgent({ respond: validPage("Recovered auth") });
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Recovered auth",
      cwd,
      wikiDir,
      git: fakeGit,
      initialOutput: { source: null, complete: false },
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.attempts).toBe(2);
    expect(agent.calls).toHaveLength(1);
    expect(agent.calls[0].prompt).toContain("previous attempt failed validation");
  });

  it("stamps the approved purpose and includes the local Planning Brief", { timeout: PUBLICATION_TIMEOUT }, async () => {
    const agent = createFakeAgent({ respond: validPage("Retry logic") });
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Retry logic",
      purpose: "Explains how retry ownership and backoff fit together.",
      planningBrief: '{"focus":"retry"}',
      cwd,
      wikiDir,
      git: fakeGit,
    });
    expect(result.ok).toBe(true);
    const written = splitPage(await readFile(join(wikiDir, "retry-logic.mdx"), "utf8"));
    expect(written?.frontmatter.purpose).toBe(
      "Explains how retry ownership and backoff fit together.",
    );
    expect(agent.calls[0].prompt).toContain("approved purpose");
    expect(agent.calls[0].prompt).toContain('{"focus":"retry"}');
  });

  it("retries a complete-looking page when the transport marker is missing", { timeout: PUBLICATION_TIMEOUT }, async () => {
    const body = "---\ntitle: Retry logic\ntype: module\ngenerated_at_sha: abc123\n---\n\nBody prose.\n";
    const agent = createFakeAgent({
      respond: [fenceWithoutMarker(body), fence(body)],
    });
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Retry logic",
      cwd,
      wikiDir,
      git: fakeGit,
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.attempts).toBe(2);
    expect(agent.calls[1].prompt).toContain(CODEWIKI_PAGE_COMPLETE);
  });

  it("preserves but never writes source after two missing completion markers", async () => {
    const body = "---\ntitle: Retry logic\ntype: module\ngenerated_at_sha: abc123\n---\n\nBody prose.\n";
    const agent = createFakeAgent({ respond: fenceWithoutMarker(body) });
    const events: GenEvent[] = [];
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Retry logic",
      cwd,
      wikiDir,
      git: fakeGit,
      onEvent: (event) => events.push(event),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.preservedSource).toContain("Body prose.");
    await expect(readFile(join(wikiDir, "retry-logic.mdx"), "utf8")).rejects.toThrow();
    const failure = events.find(
      (event): event is Extract<GenEvent, { kind: "error" }> =>
        event.kind === "error" && event.phase === "validation",
    );
    expect(failure && "preserved_source" in failure ? failure.preserved_source : null).toContain(
      "Body prose.",
    );
  });

  it("returns a validation error after the retry also fails to extract MDX", async () => {
    const agent = createFakeAgent({ respond: "no fenced block here, just prose" });
    const result = await generatePage({ authority: "human", agent, topic: "Thing", cwd, wikiDir, git: fakeGit });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.phase).toBe("validation");
      expect(result.attempts).toBe(2);
    }
    expect(agent.calls).toHaveLength(2);
  });

  it("hard-errors when the target has no git HEAD instead of stamping a fake sha", async () => {
    const agent = createFakeAgent({ respond: validPage("Retry logic") });
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Retry logic",
      cwd,
      wikiDir,
      git: createFakeGit({}), // headSha → null: not a repo
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.phase).toBe("git");
    expect(agent.calls).toHaveLength(0); // fails before spending an agent run
  });

  it("refuses an off-trunk or misconfigured anchor under the trunk phase, before any Agent run", async () => {
    const agent = createFakeAgent({ respond: validPage("Retry logic") });

    const unpushed = await generatePage({
      agent,
      topic: "Retry logic",
      cwd,
      wikiDir,
      authority: "human",
      git: stampingGit({ cwd, unpushed: true }).git,
    });
    expect(unpushed).toMatchObject({ ok: false, phase: "trunk" });
    if (!unpushed.ok) expect(unpushed.message).toContain("push it, fetch, and retry");

    await writeFile(join(wikiDir, "policy.json"), JSON.stringify({ trunk: "gone" }), "utf8");
    const misconfigured = await generatePage({ agent, topic: "Retry logic", cwd, wikiDir, authority: "human", git: fakeGit });
    expect(misconfigured).toMatchObject({ ok: false, phase: "trunk" });
    if (!misconfigured.ok) expect(misconfigured.message).toContain('declares trunk "gone"');

    expect(agent.calls).toHaveLength(0);
  });

  it("reports a git that timed out under the git phase, so the reader retries", async () => {
    const agent = createFakeAgent({ respond: validPage("Retry logic") });
    const result = await generatePage({
      agent,
      topic: "Retry logic",
      cwd,
      wikiDir,
      authority: "human",
      git: stampingGit({ cwd, timeouts: ["firstParentLine"] }).git,
    });
    expect(result).toMatchObject({ ok: false, phase: "git" });
    expect(agent.calls).toHaveLength(0);
  });

  it("surfaces a non-zero agent exit as an agent-phase failure", async () => {
    const agent = createFakeAgent({ respond: { stdout: "", stderr: "kaboom", code: 1 } });
    const result = await generatePage({ authority: "human", agent, topic: "Thing", cwd, wikiDir, git: fakeGit });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.phase).toBe("agent");
  });

  it("retries a provider capacity refusal once, then succeeds", { timeout: PUBLICATION_TIMEOUT }, async () => {
    const refusal = { stdout: "", stderr: "OpenAI Codex v0.156.0\nERROR: Selected model is at capacity. Please try a different model.", code: 1 };
    const agent = createFakeAgent({ respond: [refusal, validPage("Thing")] });
    const result = await generatePage({ authority: "human", agent, topic: "Thing", cwd, wikiDir, git: fakeGit, transientRetryDelayMs: 1 });
    expect(result.ok).toBe(true);
    expect(agent.calls).toHaveLength(2);
  });

  it("does not retry a transient failure twice, nor a non-transient one at all", async () => {
    const refusal = { stdout: "", stderr: "ERROR: Selected model is at capacity. Please try a different model.", code: 1 };
    const twice = createFakeAgent({ respond: [refusal, refusal] });
    const busy = await generatePage({ authority: "human", agent: twice, topic: "Thing", cwd, wikiDir, git: fakeGit, transientRetryDelayMs: 1 });
    expect(busy.ok).toBe(false);
    if (!busy.ok) {
      expect(busy.phase).toBe("agent");
      expect(busy.message).toContain("Selected model is at capacity");
    }
    expect(twice.calls).toHaveLength(2);

    const crashed = createFakeAgent({ respond: { stdout: "", stderr: "kaboom", code: 1 } });
    await generatePage({ authority: "human", agent: crashed, topic: "Thing", cwd, wikiDir, git: fakeGit, transientRetryDelayMs: 1 });
    expect(crashed.calls).toHaveLength(1);
  });

  it("regen preserves the page's role stamp instead of demoting a Category", { timeout: PUBLICATION_TIMEOUT }, async () => {
    // A Category shelf: role is stamped in code at write time and never authored
    // by the agent, so a regen that doesn't read it back drops the key — and
    // roleOf() then infers "area" from type: overview, silently demoting the
    // page in the navigation forest.
    await writeFile(
      join(wikiDir, "platform.mdx"),
      [
        "---",
        "id: 01JCATEGORY",
        "title: Platform",
        "type: overview",
        "role: category",
        "provenance: structural",
        "generated_at_sha: abc123",
        "---",
        "",
        "Shelf prose.",
        "",
      ].join("\n"),
      "utf8",
    );
    const agent = createFakeAgent({
      respond: fence(
        "---\ntitle: Platform\ntype: overview\ngenerated_at_sha: abc123\n---\n\nRewritten prose.\n",
      ),
    });

    const result = await regeneratePage({
      authority: "human",
      agent,
      topic: "Platform",
      cwd,
      wikiDir,
      git: fakeGit,
      slug: "platform",
    });

    expect(result.ok).toBe(true);
    const written = splitPage(await readFile(join(wikiDir, "platform.mdx"), "utf8"))!;
    expect(written.body).toContain("Rewritten prose.");
    expect(written.frontmatter.role).toBe("category");
    // The rest of the read-back identity is unchanged by the role fix.
    expect(written.frontmatter.id).toBe("01JCATEGORY");
    expect(written.frontmatter.provenance).toBe("structural");
  });

  it("reformat: repairs a corrupt page in place, feeding the broken source back and keeping its id", { timeout: PUBLICATION_TIMEOUT }, async () => {
    // A page corrupted by an external editor: YAML the strict parser rejects
    // plus a component outside the locked vocabulary.
    const broken =
      `---\nid: 01JSALVAGE\ntitle: Retry logic\ntype: module\ngenerated_at_sha: "abc123"\nreferences: [unclosed\n---\n\n<Bogus>content worth keeping</Bogus>\n`;
    await writeFile(join(wikiDir, "retry-logic.mdx"), broken, "utf8");

    const agent = createFakeAgent({ respond: validPage("Retry logic") });
    const result = await regeneratePage({
      authority: "human",
      agent,
      topic: "Retry logic",
      cwd,
      wikiDir,
      git: fakeGit,
      slug: "retry-logic",
      reformat: true,
    });

    expect(result.ok).toBe(true);
    // The reformat prompt carries the broken source, its validation errors,
    // and the preserve-content contract — not the research framing.
    expect(agent.calls).toHaveLength(1);
    expect(agent.calls[0].prompt).toContain("<Bogus>content worth keeping</Bogus>");
    expect(agent.calls[0].prompt).toContain('Disallowed component "<Bogus>"');
    expect(agent.calls[0].prompt).toContain("preserving its content");

    const written = await readFile(join(wikiDir, "retry-logic.mdx"), "utf8");
    // Identity salvaged from the corrupt frontmatter, so inbound cross-links survive.
    expect(written).toContain("01JSALVAGE");
    expect(written).not.toContain("Bogus");
  });

  it("reformat: skips the topic-noun title gate so a legacy title survives repair", { timeout: PUBLICATION_TIMEOUT }, async () => {
    const title = "How retries work"; // fails validateTitle (leading "How")
    await writeFile(
      join(wikiDir, "how-retries-work.mdx"),
      `---\ntitle: ${title}\ntype: module\ngenerated_at_sha: "abc123"\n---\n\n<Bogus />\n`,
      "utf8",
    );
    const agent = createFakeAgent({ respond: validPage(title) });
    const result = await regeneratePage({
      authority: "human",
      agent,
      topic: title,
      cwd,
      wikiDir,
      git: fakeGit,
      slug: "how-retries-work",
      reformat: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.attempts).toBe(1); // no title-gate retry
  });

  it("refuses to regenerate a Page that is not there, before any agent run", async () => {
    // "reformat with nothing to repair" used to be a runtime validation error
    // reachable from `generatePage`; the flag combination no longer typechecks,
    // and what is left is the honest failure — a missing target (COD-174).
    const agent = createFakeAgent({ respond: validPage("Thing") });
    const result = await regeneratePage({
      authority: "human",
      agent,
      topic: "Thing",
      cwd,
      wikiDir,
      git: fakeGit,
      slug: "not-a-page",
      reformat: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.phase).toBe("read");
    expect(agent.calls).toHaveLength(0);
  });

  it("maps an aborted signal to a cancelled result", async () => {
    const agent = createFakeAgent({ respond: validPage("Retry logic") });
    const controller = new AbortController();
    controller.abort();
    const events: GenEvent[] = [];
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Retry logic",
      cwd,
      wikiDir,
      git: fakeGit,
      abortSignal: controller.signal,
      onEvent: (e) => events.push(e),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.phase).toBe("cancelled");
    expect(events.some((e) => e.kind === "cancelled")).toBe(true);
  });

  it("reports a cancel during the validation retry as cancelled", async () => {
    // The first answer fails validation; the run is cancelled while the
    // retry is in flight. The cancellation is told the same as on attempt 1,
    // so a progress reducer stops showing the retry as running.
    const controller = new AbortController();
    const agent = createFakeAgent({
      respond: (_prompt, index) => {
        if (index === 0) return fenceWithoutMarker("---\ntitle: Retry logic\ntype: module\n---\n\nBody.\n");
        controller.abort();
        return validPage("Retry logic");
      },
    });
    const events: GenEvent[] = [];
    const result = await generatePage({
      authority: "human",
      agent,
      topic: "Retry logic",
      cwd,
      wikiDir,
      git: fakeGit,
      abortSignal: controller.signal,
      onEvent: (e) => events.push(e),
    });
    expect(result).toMatchObject({ ok: false, phase: "cancelled", attempts: 2 });
    expect(events.map((e) => e.kind)).toContain("validation-error");
    expect(events.at(-1)?.kind).toBe("cancelled");
  });

  describe("regeneration judged before its Agent is paid", () => {
    /** Every event but the timing records, which say nothing about the outcome. */
    const told = (events: GenEvent[]) => events.filter((event) => event.kind !== "timing");

    it("refuses a stamp that would move the Page's evidence backward, before spawning the Agent", async () => {
      // The Page was stamped at origin/main's tip, and this checkout is one
      // commit behind it: regenerating here would move its Freshness anchor
      // back (Monotone capture), so the Agent is never spawned.
      const tip = stampingGit({ cwd, extraCommits: 1 });
      const ahead = storedPage({ id: "01JAHEAD", title: "Retry logic" }).replace(
        "generated_at_sha: abc123",
        `generated_at_sha: ${tip.stamp}`,
      );
      await writeFile(join(wikiDir, "retry-logic.mdx"), ahead, "utf8");
      const agent = createFakeAgent({ respond: validPage("Retry logic") });
      const events: GenEvent[] = [];

      const result = await regeneratePage({
        authority: "human",
        agent,
        topic: "Retry logic",
        cwd,
        wikiDir,
        git: stampingGit({ cwd, extraCommits: 1, behind: 1 }).git,
        slug: "retry-logic",
        onEvent: (event) => events.push(event),
      });

      const refusal = {
        code: "checkout-behind",
        remedy: "pull",
        values: [tip.stamp],
        readAt: null,
        message: expect.stringContaining("Monotone capture"),
      };
      expect(result).toEqual({
        ok: false,
        phase: "checkout",
        refusal,
        errors: [],
        attempts: 0,
        message: expect.stringContaining("Pull main in the code repository"),
      });
      if (!result.ok) expect(result.message).toBe(result.refusal?.message);
      // One error event carrying the refusal, and no start: nothing was spawned.
      expect(told(events)).toEqual([
        { kind: "error", phase: "checkout", message: expect.any(String), refusal },
      ]);
      expect(agent.calls).toHaveLength(0);
      expect(await readFile(join(wikiDir, "retry-logic.mdx"), "utf8")).toBe(ahead);
    });

    it("refuses an Unattended regeneration before git or the Agent is asked", async () => {
      const stored = storedPage({ id: "01JSTORED", title: "Retry logic" });
      await writeFile(join(wikiDir, "retry-logic.mdx"), stored, "utf8");
      const agent = createFakeAgent({ respond: validPage("Retry logic") });
      const events: GenEvent[] = [];

      const result = await regeneratePage({
        authority: "unattended",
        agent,
        topic: "Retry logic",
        cwd,
        wikiDir,
        // Not a repository: an anchor resolved first would refuse under `git`.
        git: createFakeGit({}),
        slug: "retry-logic",
        onEvent: (event) => events.push(event),
      });

      const message =
        "An Unattended run may create Pages but never rewrite an existing one. " +
        "Nothing was written.";
      expect(result).toEqual({ ok: false, phase: "forbidden", errors: [message], attempts: 0, message });
      expect(told(events)).toEqual([{ kind: "error", phase: "forbidden", message }]);
      expect(agent.calls).toHaveLength(0);
      expect(await readFile(join(wikiDir, "retry-logic.mdx"), "utf8")).toBe(stored);
    });

    it("leaves a create unjudged: it has no Page on disk to move backward", { timeout: PUBLICATION_TIMEOUT }, async () => {
      // The same Checkout-behind clone, and an Unattended caller: a fresh Page
      // holds no evidence, and creating is what an Unattended run may do.
      const agent = createFakeAgent({ respond: validPage("Retry logic") });

      const result = await generatePage({
        authority: "unattended",
        agent,
        topic: "Retry logic",
        cwd,
        wikiDir,
        git: stampingGit({ cwd, extraCommits: 1, behind: 1 }).git,
      });

      expect(result).toMatchObject({ ok: true, slug: "retry-logic" });
      expect(agent.calls).toHaveLength(1);
    });

    it("refuses a create that carries a Missing-evidence confirmation, before git or the Agent is asked", async () => {
      // A create replaces no evidence, so a confirmation on one is a caller
      // error: refused in Monotone capture's words, never silently dropped.
      const agent = createFakeAgent({ respond: validPage("Retry logic") });
      const events: GenEvent[] = [];

      const result = await generatePage({
        authority: "human",
        agent,
        topic: "Retry logic",
        cwd,
        wikiDir,
        // Not a repository: an anchor resolved first would refuse under `git`.
        git: createFakeGit({}),
        confirmation: { shas: ["abc1234"], readAt: 0 },
        onEvent: (event) => events.push(event),
      });

      const message = confirmationMisuseMessage("create");
      expect(message).toContain("A create replaces no evidence");
      expect(result).toEqual({ ok: false, phase: "validation", errors: [message], attempts: 0, message });
      expect(told(events)).toEqual([{ kind: "error", phase: "validation", message }]);
      expect(agent.calls).toHaveLength(0);
      await expect(readFile(join(wikiDir, "retry-logic.mdx"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("carries a shallow wiki repository clone's refused anchor as its Checkout remedy, before spawning the Agent", async () => {
      // A shallow clone cannot verify the wiki's code.root, so
      // even a create, which I6 never judges, is refused as shallow history,
      // and the refusal reaches the caller as the clone's remedy.
      const clone = stampingGit({ cwd, ignored: [`${WIKI_DIR}/`] });
      clone.graph.shallow = { boundary: [clone.head] };
      const agent = createFakeAgent({ respond: validPage("Retry logic") });
      const events: GenEvent[] = [];

      const result = await generatePage({
        authority: "human",
        agent,
        topic: "Retry logic",
        cwd,
        wikiDir,
        git: clone.git,
        onEvent: (event) => events.push(event),
      });

      const refusal = {
        code: "shallow-history",
        remedy: "fetch-full-history",
        values: [],
        readAt: null,
        message: expect.stringContaining("code.root"),
      };
      expect(result).toEqual({
        ok: false,
        phase: "checkout",
        refusal,
        errors: [],
        attempts: 0,
        message: expect.stringContaining("Fetch full history (git fetch --unshallow)"),
      });
      expect(told(events)).toEqual([
        { kind: "error", phase: "checkout", message: expect.any(String), refusal },
      ]);
      expect(agent.calls).toHaveLength(0);
      await expect(readFile(join(wikiDir, "retry-logic.mdx"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("reports a Monotone refusal at publication under the checkout phase, with its refusal", async () => {
      // The Page's anchor sits on a feature branch the clone still reaches,
      // so the fail-fast allows replacing it (the off-Trunk recovery). The
      // branch is deleted while the Agent works, and in a wiki repository a
      // value the clone no longer reaches may be newer than its last fetch:
      // prepare judges the prior again and refuses, never as the trunk's
      // story or a validation error.
      const clone = stampingGit({ cwd, ignored: [`${WIKI_DIR}/`] });
      const feature = "fea7".repeat(10);
      clone.graph.commits.push({ sha: feature, parents: [clone.head] });
      clone.graph.refs["refs/heads/feature"] = feature;
      const held = storedPage({ id: "01JHELD", title: "Retry logic" }).replace(
        "generated_at_sha: abc123",
        `generated_at_sha: ${feature}`,
      );
      await writeFile(join(wikiDir, "retry-logic.mdx"), held, "utf8");
      const agent = createFakeAgent({
        respond: () => {
          delete clone.graph.refs["refs/heads/feature"];
          return validPage("Retry logic");
        },
      });
      const events: GenEvent[] = [];

      const result = await regeneratePage({
        authority: "human",
        agent,
        topic: "Retry logic",
        cwd,
        wikiDir,
        git: clone.git,
        slug: "retry-logic",
        onEvent: (event) => events.push(event),
      });

      const refusal = expect.objectContaining({ code: "evidence-missing", values: [feature] });
      expect(result).toMatchObject({ ok: false, phase: "checkout", attempts: 1, refusal });
      expect(told(events).at(-1)).toMatchObject({ kind: "error", phase: "checkout", refusal });
      expect(agent.calls).toHaveLength(1);
      expect(await readFile(join(wikiDir, "retry-logic.mdx"), "utf8")).toBe(held);
    });

    it("reports an Unattended run's unclean cited path under validation, not the trunk", async () => {
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(
        join(cwd, "src", "Auth.ts"),
        "export function login(user: string): boolean {\n  return user.length > 0;\n}\n",
        "utf8",
      );
      const agent = createFakeAgent({
        respond: fence(
          "---\ntitle: Authentication\ntype: flow\n---\n\n# Authentication\n\n" +
            'See <Citation path="src/Auth.ts" symbol="login" />.\n',
        ),
      });

      const result = await generatePage({
        authority: "unattended",
        agent,
        topic: "Authentication",
        cwd,
        wikiDir,
        git: stampingGit({ cwd, files: ["src/Auth.ts"], dirtyFiles: ["src/Auth.ts"] }).git,
      });

      expect(result).toMatchObject({ ok: false, phase: "validation" });
      if (!result.ok) expect(result.errors.join(" ")).toContain("src/Auth.ts has uncommitted changes");
    });
  });
});
