import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeAgent, type Agent } from "@/lib/agents";
import { createFakeGit } from "@/lib/git";
import { splitPage } from "@/lib/drift/frontmatter";
import {
  extractGroupedRefreshProposals,
  mapRefreshPreparationsOrdered,
  refreshPage,
  refreshPages,
  revalidatePage,
  type RefreshPageResult,
  type RefreshPagesOptions,
} from "./page-refresh";
import { commitWikiBatch } from "./batch-commit";

describe("refresh preparation helper", () => {
  it("bounds work, preserves input order, and settles every item before the earliest error", async () => {
    let active = 0;
    let peak = 0;
    const settled: number[] = [];
    let releaseFirstWave!: () => void;
    const firstWave = new Promise<void>((resolve) => {
      releaseFirstWave = resolve;
    });
    let firstWaveStarted = 0;
    const output = await mapRefreshPreparationsOrdered(
      Array.from({ length: 10 }, (_, index) => index),
      3,
      async (item) => {
        active += 1;
        peak = Math.max(peak, active);
        if (item < 3) {
          firstWaveStarted += 1;
          if (firstWaveStarted === 3) releaseFirstWave();
          await firstWave;
        }
        active -= 1;
        settled.push(item);
        return item * 2;
      },
    );
    expect(output).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
    expect(peak).toBe(3);
    expect(settled).toHaveLength(10);

    active = 0;
    peak = 0;
    settled.length = 0;
    let releaseEarliest!: () => void;
    const earliestGate = new Promise<void>((resolve) => {
      releaseEarliest = resolve;
    });
    let releaseLater!: () => void;
    const laterGate = new Promise<void>((resolve) => {
      releaseLater = resolve;
    });
    let resolveOthers!: () => void;
    const othersDone = new Promise<void>((resolve) => {
      resolveOthers = resolve;
    });
    let resolveNonzero!: () => void;
    const nonzeroDone = new Promise<void>((resolve) => {
      resolveNonzero = resolve;
    });
    let nonzeroSettled = 0;
    const rejected = mapRefreshPreparationsOrdered(
      Array.from({ length: 10 }, (_, index) => index),
      3,
      async (item) => {
        active += 1;
        peak = Math.max(peak, active);
        if (item === 0) await earliestGate;
        if (item === 1) {
          await laterGate;
          await Promise.reject(new Error("later")).finally(() => {
            active -= 1;
            settled.push(item);
            nonzeroSettled += 1;
            if (nonzeroSettled === 9) resolveNonzero();
          });
          return item;
        }
        active -= 1;
        settled.push(item);
        if (item === 0) throw new Error("earliest");
        nonzeroSettled += 1;
        if (nonzeroSettled === 8) resolveOthers();
        return item;
      },
    );
    await othersDone;
    releaseLater();
    await nonzeroDone;
    releaseEarliest();
    await expect(rejected).rejects.toThrow("earliest");
    expect(peak).toBe(3);
    expect(settled).toHaveLength(10);
  });
});

const INITIAL_SOURCE = `export function login(user: string): boolean {
  return user.trim().length > 0;
}
`;

const CHANGED_SOURCE = `export function login(user: string): boolean {
  return user.trim().length >= 3;
}
`;

const AMBIGUOUS_HANDLE = `export const api = {
  handle(req: string) { return req; },
};

export const legacy = {
  handle(req: string) { return req.trim(); },
};
`;

function pageSource(
  id = "PAGE_LOGIN",
  title = "Login flow",
): string {
  return `---
id: ${id}
title: ${title}
type: flow
role: content
parent: PARENT_AUTH
provenance: outline
generated_at_sha: old0000
references:
  - kind: symbol
    path: src/auth.ts
    symbol: login
    body_hash: old-body
    signature_hash: old-signature
capabilities:
  - path: src/auth.ts
    symbol: login
    purpose: validate a user name before login
    status: internal
    body_hash: old-capability-body
    signature_hash: old-capability-signature
---

# Login flow

This hand-written nuance must survive every localized refresh.

The login check currently accepts every non-empty user name.

<Citation path="src/auth.ts" symbol="login" />

The surrounding request flow remains unchanged.
`;
}

const patch = JSON.stringify({
  disposition: "patch",
  edits: [
    {
      find: "The login check currently accepts every non-empty user name.",
      replaceWith: "The login check now requires at least three characters.",
    },
  ],
  summary: "Update the login length rule.",
});

function groupedResponse(
  proposals: Array<{ slug: string; raw: string }>,
): string {
  return [
    "```json",
    JSON.stringify({ pages: proposals.map(({ slug }) => ({ slug })) }),
    "```",
    ...proposals.flatMap(({ slug, raw }) => [
      `<CODEWIKI_REFRESH slug="${slug}">`,
      raw,
      "</CODEWIKI_REFRESH>",
    ]),
  ].join("\n");
}

describe("incremental Page refresh", () => {
  let cwd: string;
  let wikiDir: string;
  let pagePath: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "page-refresh-"));
    wikiDir = join(cwd, ".codewiki");
    pagePath = join(wikiDir, "login-flow.mdx");
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(cwd, "src", "auth.ts"), CHANGED_SOURCE, "utf8");
    await writeFile(pagePath, pageSource(), "utf8");
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("applies an exact localized patch and preserves unaffected Page content", async () => {
    const agent = createFakeAgent({ respond: patch });
    const result = await refreshPage({
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({
        headSha: "new1234",
        changedFiles: ["src/auth.ts"],
        dirtyFiles: [],
      }),
      now: () => new Date("2026-07-24T04:00:00.000Z"),
    });

    expect(result).toMatchObject({
      status: "updated",
      attempts: 1,
      editsApplied: 1,
    });
    const written = await readFile(pagePath, "utf8");
    expect(written).toContain("This hand-written nuance must survive");
    expect(written).toContain("now requires at least three characters");
    expect(written).not.toContain("accepts every non-empty");

    const split = splitPage(written);
    expect(split?.frontmatter.id).toBe("PAGE_LOGIN");
    expect(split?.frontmatter.role).toBe("content");
    expect(split?.frontmatter.parent).toBe("PARENT_AUTH");
    expect(split?.frontmatter.provenance).toBe("outline");
    expect(split?.frontmatter.generated_at_sha).toBe("new1234");
    expect(split?.frontmatter.generated_by?.agent_id).toBe("fake");
    expect(split?.frontmatter.references[0]).toMatchObject({
      kind: "symbol",
      path: "src/auth.ts",
      symbol: "login",
    });
    expect(
      split?.frontmatter.references[0].kind === "symbol" &&
        split.frontmatter.references[0].body_hash,
    ).toMatch(/^[0-9a-f]{16}$/);
    expect(split?.frontmatter.capabilities[0]).toMatchObject({
      path: "src/auth.ts",
      symbol: "login",
      purpose: "validate a user name before login",
      status: "internal",
    });
    expect(split?.frontmatter.capabilities[0].body_hash).toMatch(
      /^[0-9a-f]{16}$/,
    );
    expect(split?.frontmatter.capabilities[0].signature_hash).toMatch(
      /^[0-9a-f]{16}$/,
    );

    expect(agent.calls).toHaveLength(1);
    expect(agent.calls[0].prompt).toContain(pageSource());
    expect(agent.calls[0].prompt).toContain(CHANGED_SOURCE.trim());
    expect(agent.calls[0].prompt).toContain(
      "Symbol signature and body changed since generation.",
    );
    expect(agent.calls[0].prompt).toContain("Return JSON only");
  });

  it("leaves the Page byte-for-byte intact when a spawned Agent proposes unchanged", async () => {
    const before = await readFile(pagePath, "utf8");
    const agent = createFakeAgent({
      respond: JSON.stringify({
        disposition: "unchanged",
        summary: "The prose remains accurate.",
      }),
    });

    const result = await refreshPage({
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({
        headSha: "new1234",
        changedFiles: ["src/auth.ts"],
      }),
    });

    expect(result).toMatchObject({
      status: "revalidation-required",
      attempts: 1,
    });
    expect(await readFile(pagePath, "utf8")).toBe(before);
  });

  it("retries one invalid patch locally, then applies the corrected edit", async () => {
    const agent = createFakeAgent({
      respond: [
        JSON.stringify({
          disposition: "patch",
          edits: [{ find: "missing prose", replaceWith: "replacement" }],
        }),
        patch,
      ],
    });

    const result = await refreshPage({
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({
        headSha: "new1234",
        changedFiles: ["src/auth.ts"],
      }),
    });

    expect(result).toMatchObject({
      status: "updated",
      attempts: 2,
      editsApplied: 1,
    });
    expect(agent.calls[1].prompt).toContain("did not match the current Page body");
  });

  it("retries a Mermaid syntax error and publishes only the repaired chart", async () => {
    const diagram = (message: string) =>
      [
        "The login check now requires at least three characters.",
        "",
        '<Mermaid title="Login validation" chart={`sequenceDiagram',
        "  participant API",
        "  participant Auth",
        `  API->>Auth: ${message}`,
        '`} />',
      ].join("\n");
    const proposal = (message: string) =>
      JSON.stringify({
        disposition: "patch",
        edits: [
          {
            find: "The login check currently accepts every non-empty user name.",
            replaceWith: diagram(message),
          },
        ],
      });
    const agent = createFakeAgent({
      respond: [
        proposal("validate user; require three characters"),
        proposal("validate user, require three characters"),
      ],
    });

    const result = await refreshPage({
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({
        headSha: "new1234",
        changedFiles: ["src/auth.ts"],
      }),
    });

    expect(result).toMatchObject({ status: "updated", attempts: 2 });
    expect(agent.calls[1].prompt).toContain('Mermaid "Login validation"');
    const written = await readFile(pagePath, "utf8");
    expect(written).toContain("validate user, require three characters");
    expect(written).not.toContain("validate user; require three characters");
  });

  it("writes nothing when a patch changes the Citation contract", async () => {
    const before = await readFile(pagePath, "utf8");
    const agent = createFakeAgent({
      respond: JSON.stringify({
        disposition: "patch",
        edits: [
          {
            find: '<Citation path="src/auth.ts" symbol="login" />',
            replaceWith: '<Citation path="src/auth.ts" symbol="other" />',
          },
        ],
      }),
    });

    const result = await refreshPage({
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({
        headSha: "new1234",
        changedFiles: ["src/auth.ts"],
      }),
    });

    expect(result).toMatchObject({
      status: "needs-full-repair",
      attempts: 2,
    });
    expect(await readFile(pagePath, "utf8")).toBe(before);
  });

  it("rejects an attempted capability/frontmatter edit", async () => {
    const before = await readFile(pagePath, "utf8");
    const capabilityEdit = JSON.stringify({
      disposition: "patch",
      edits: [
        {
          find: "status: internal",
          replaceWith: "status: exported",
        },
      ],
    });
    const agent = createFakeAgent({
      respond: [capabilityEdit, capabilityEdit],
    });

    const result = await refreshPage({
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({
        headSha: "new1234",
        changedFiles: ["src/auth.ts"],
      }),
    });

    expect(result).toMatchObject({
      status: "needs-full-repair",
      attempts: 2,
    });
    expect(await readFile(pagePath, "utf8")).toBe(before);
  });

  // The anchored-edit guards below stand between an agent's proposal and a
  // splice into the user's committed page. A miss here does not fail loudly —
  // it writes the wrong bytes into a file the user owns — so each guard gets a
  // test that the page came through byte-identical.

  it("refuses an ambiguous find rather than patching the first occurrence", async () => {
    const before = await readFile(pagePath, "utf8");
    // "login" occurs in the prose and again inside the Citation attribute.
    // Splicing the first match would silently edit a place the agent may not
    // have meant, and the agent has no way to say which it meant.
    const ambiguous = JSON.stringify({
      disposition: "patch",
      edits: [{ find: "login", replaceWith: "signin" }],
    });
    const agent = createFakeAgent({ respond: [ambiguous, ambiguous] });

    const result = await refreshPage({
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({ headSha: "new1234", changedFiles: ["src/auth.ts"] }),
    });

    expect(result).toMatchObject({ status: "needs-full-repair", attempts: 2 });
    expect(await readFile(pagePath, "utf8")).toBe(before);
  });

  it("refuses overlapping edits and names them by the agent's own numbering", async () => {
    const before = await readFile(pagePath, "utf8");
    // Edits 1 and 3 intersect: applying both would corrupt the span, because
    // the second splice lands inside bytes the first already replaced.
    //
    // Three edits, deliberately out of positional order: edit 2 sits earliest
    // in the body, so the guard's sort reorders them to (2, 1, 3) and the
    // clash is found at sorted position 2. A message keyed on that position
    // would report "Edits 2 and 3" — naming an edit that is not involved.
    const overlapping = JSON.stringify({
      disposition: "patch",
      edits: [
        { find: "The surrounding request flow", replaceWith: "The outer flow" },
        { find: "This hand-written nuance", replaceWith: "This note" },
        { find: "request flow remains unchanged.", replaceWith: "flow is unchanged." },
      ],
    });
    const agent = createFakeAgent({ respond: [overlapping, overlapping] });

    const result = await refreshPage({
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({ headSha: "new1234", changedFiles: ["src/auth.ts"] }),
    });

    expect(result).toMatchObject({ status: "needs-full-repair", attempts: 2 });
    expect(await readFile(pagePath, "utf8")).toBe(before);
    expect(JSON.stringify(result)).toContain("Edits 1 and 3 overlap.");
  });

  it("refuses a proposal carrying more edits than the prompt allows", async () => {
    const before = await readFile(pagePath, "utf8");
    // MAX_EDITS is 16. A proposal this large is a runaway rewrite wearing a
    // patch's clothes, and full repair is the honest response.
    const tooMany = JSON.stringify({
      disposition: "patch",
      edits: Array.from({ length: 17 }, (_, i) => ({
        find: `nonexistent anchor ${i}`,
        replaceWith: `replacement ${i}`,
      })),
    });
    const agent = createFakeAgent({ respond: [tooMany, tooMany] });

    const result = await refreshPage({
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({ headSha: "new1234", changedFiles: ["src/auth.ts"] }),
    });

    expect(result).toMatchObject({ status: "needs-full-repair", attempts: 2 });
    expect(await readFile(pagePath, "utf8")).toBe(before);
  });

  it("writes nothing after a malformed JSON proposal and malformed retry", async () => {
    const before = await readFile(pagePath, "utf8");
    const agent = createFakeAgent({
      respond: ["not-json", '{"disposition":"patch","edits":[}'],
    });

    const result = await refreshPage({
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({
        headSha: "new1234",
        changedFiles: ["src/auth.ts"],
      }),
    });

    expect(result).toMatchObject({
      status: "needs-full-repair",
      attempts: 2,
    });
    expect(agent.calls).toHaveLength(2);
    expect(await readFile(pagePath, "utf8")).toBe(before);
  });

  it("detects a concurrent Page edit and never overwrites it", async () => {
    const concurrent = pageSource().replace(
      "This hand-written nuance",
      "A concurrent editor's nuance",
    );
    const agent: Agent = {
      id: "fake",
      version: "1",
      model: null,
      effort: null,
      toolChannel: null,
      async invoke() {
        await writeFile(pagePath, concurrent, "utf8");
        return { stdout: patch, stderr: "", code: 0 };
      },
    };

    const result = await refreshPage({
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({
        headSha: "new1234",
        changedFiles: ["src/auth.ts"],
      }),
    });

    expect(result).toMatchObject({ status: "conflict", target: "page" });
    expect(await readFile(pagePath, "utf8")).toBe(concurrent);
  });

  it("detects concurrent source drift after the Agent inspected its evidence", async () => {
    const before = await readFile(pagePath, "utf8");
    const agent: Agent = {
      id: "fake",
      version: "1",
      model: null,
      effort: null,
      toolChannel: null,
      async invoke() {
        await writeFile(join(cwd, "src", "auth.ts"), INITIAL_SOURCE, "utf8");
        return { stdout: patch, stderr: "", code: 0 };
      },
    };

    const result = await refreshPage({
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({
        headSha: "new1234",
        changedFiles: ["src/auth.ts"],
      }),
    });

    expect(result).toMatchObject({ status: "conflict", target: "source" });
    expect(await readFile(pagePath, "utf8")).toBe(before);
  });
});

describe("grouped incremental Page refresh", () => {
  let cwd: string;
  let wikiDir: string;
  let firstPath: string;
  let secondPath: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "page-refresh-group-"));
    wikiDir = join(cwd, ".codewiki");
    firstPath = join(wikiDir, "login-flow.mdx");
    secondPath = join(wikiDir, "admin-login-flow.mdx");
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(cwd, "src", "auth.ts"), CHANGED_SOURCE, "utf8");
    await writeFile(firstPath, pageSource(), "utf8");
    await writeFile(
      secondPath,
      pageSource("PAGE_ADMIN_LOGIN", "Admin login flow"),
      "utf8",
    );
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("extracts each grouped proposal independently", () => {
    const raw = groupedResponse([
      { slug: "login-flow", raw: patch },
      { slug: "admin-login-flow", raw: "not-json" },
    ]);

    const proposals = extractGroupedRefreshProposals(raw, [
      "login-flow",
      "admin-login-flow",
      "omitted-flow",
    ]);

    expect(proposals.get("login-flow")).toBe(patch);
    expect(proposals.get("admin-login-flow")).toBe("not-json");
    expect(proposals.has("omitted-flow")).toBe(false);
  });

  it("refreshes two Pages with one Agent call and records run savings", async () => {
    const agent = createFakeAgent({
      respond: groupedResponse([
        { slug: "login-flow", raw: patch },
        { slug: "admin-login-flow", raw: patch },
      ]),
    });

    let commitCalls = 0;
    let mutationCount = 0;
    const result = await refreshPages({
      slugs: ["login-flow", "admin-login-flow"],
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({
        headSha: "new1234",
        changedFiles: ["src/auth.ts"],
        dirtyFiles: [],
      }),
      now: () => new Date("2026-07-24T04:10:00.000Z"),
      commitBatch: async (dir, mutations) => {
        commitCalls++;
        mutationCount = mutations.length;
        // No refreshed Page is visible before the single publication phase.
        expect(await readFile(firstPath, "utf8")).not.toContain(
          "now requires at least three characters",
        );
        expect(await readFile(secondPath, "utf8")).not.toContain(
          "now requires at least three characters",
        );
        return commitWikiBatch(dir, mutations);
      },
    });

    expect(result.pages.map(({ result }) => result.status)).toEqual([
      "updated",
      "updated",
    ]);
    expect(agent.calls).toHaveLength(1);
    expect(commitCalls).toBe(1);
    expect(mutationCount).toBe(2);
    expect(agent.calls[0].prompt).toContain("login-flow");
    expect(agent.calls[0].prompt).toContain("admin-login-flow");
    expect(result.metrics).toMatchObject({
      agentCalls: 1,
      avoidedFullRegenerations: 2,
      outcomes: { updated: 2 },
      fallbackReasons: {},
    });
    expect(result.metrics.inputTokens).toBeGreaterThan(0);
    expect(result.metrics.outputTokens).toBeGreaterThan(0);
    expect(result.metrics.avoidedFullPageOutputTokens).toBeGreaterThan(0);
    expect(await readFile(firstPath, "utf8")).toContain(
      "now requires at least three characters",
    );
    expect(await readFile(secondPath, "utf8")).toContain(
      "now requires at least three characters",
    );
  });

  it("reports queued, running, and completed Page progress during the batch", async () => {
    const agent = createFakeAgent({
      respond: groupedResponse([
        { slug: "login-flow", raw: patch },
        { slug: "admin-login-flow", raw: patch },
      ]),
    });
    const progress: Array<{
      slug: string;
      status: "queued" | "running" | "done";
      result?: RefreshPageResult;
    }> = [];

    await refreshPages({
      slugs: ["login-flow", "admin-login-flow"],
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({
        headSha: "new1234",
        changedFiles: ["src/auth.ts"],
        dirtyFiles: [],
      }),
      onProgress: (event) => progress.push(event),
    } as RefreshPagesOptions & {
      onProgress: (event: (typeof progress)[number]) => void;
    });

    expect(progress.map(({ slug, status }) => `${slug}:${status}`)).toEqual([
      "login-flow:queued",
      "admin-login-flow:queued",
      "login-flow:running",
      "admin-login-flow:running",
      "login-flow:done",
      "admin-login-flow:done",
    ]);
    expect(progress.at(-1)?.result?.status).toBe("updated");
  });

  it("isolates a malformed member and retries only that Page", async () => {
    const secondBefore = await readFile(secondPath, "utf8");
    const agent = createFakeAgent({
      respond: [
        groupedResponse([
          { slug: "login-flow", raw: patch },
          { slug: "admin-login-flow", raw: "not-json" },
        ]),
        "still-not-json",
      ],
    });

    const result = await refreshPages({
      slugs: ["login-flow", "admin-login-flow"],
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({
        headSha: "new1234",
        changedFiles: ["src/auth.ts"],
      }),
    });

    expect(result.pages[0].result.status).toBe("updated");
    expect(result.pages[1].result).toMatchObject({
      status: "needs-full-repair",
      attempts: 2,
    });
    expect(agent.calls).toHaveLength(2);
    expect(agent.calls[1].prompt).toContain("Admin login flow");
    expect(await readFile(firstPath, "utf8")).toContain(
      "now requires at least three characters",
    );
    expect(await readFile(secondPath, "utf8")).toBe(secondBefore);
    expect(result.metrics.outcomes).toEqual({
      updated: 1,
      "needs-full-repair": 1,
    });
    expect(result.metrics.avoidedFullRegenerations).toBe(1);
    expect(Object.keys(result.metrics.fallbackReasons)).not.toHaveLength(0);
  });

  it("isolates a concurrent edit to one grouped Page", async () => {
    const concurrent = pageSource(
      "PAGE_ADMIN_LOGIN",
      "Admin login flow",
    ).replace(
      "This hand-written nuance",
      "A concurrent editor's admin nuance",
    );
    const response = groupedResponse([
      { slug: "login-flow", raw: patch },
      { slug: "admin-login-flow", raw: patch },
    ]);
    const agent: Agent = {
      id: "fake",
      version: "1",
      model: null,
      effort: null,
      toolChannel: null,
      async invoke() {
        await writeFile(secondPath, concurrent, "utf8");
        return { stdout: response, stderr: "", code: 0 };
      },
    };

    const result = await refreshPages({
      slugs: ["login-flow", "admin-login-flow"],
      agent,
      cwd,
      wikiDir,
      git: createFakeGit({
        headSha: "new1234",
        changedFiles: ["src/auth.ts"],
      }),
    });

    expect(result.pages[0].result.status).toBe("updated");
    expect(result.pages[1].result).toMatchObject({
      status: "conflict",
      target: "page",
    });
    expect(await readFile(firstPath, "utf8")).toContain(
      "now requires at least three characters",
    );
    expect(await readFile(secondPath, "utf8")).toBe(concurrent);
  });
});

describe("explicit Revalidation", () => {
  let cwd: string;
  let wikiDir: string;
  let pagePath: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "page-revalidate-"));
    wikiDir = join(cwd, ".codewiki");
    pagePath = join(wikiDir, "login-flow.mdx");
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(cwd, "src", "auth.ts"), CHANGED_SOURCE, "utf8");
    await writeFile(pagePath, pageSource(), "utf8");
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("recaptures evidence without changing prose or generation metadata", async () => {
    const before = splitPage(await readFile(pagePath, "utf8"))!;
    const result = await revalidatePage({
      slug: "login-flow",
      authority: "human",
      cwd,
      wikiDir,
      git: createFakeGit({
        headSha: "new1234",
        dirtyFiles: [],
      }),
      now: () => new Date("2026-07-24T04:05:00.000Z"),
    });

    expect(result).toMatchObject({
      status: "revalidated",
      verifiedAtSha: "new1234",
      sourceClean: true,
    });
    const after = splitPage(await readFile(pagePath, "utf8"))!;
    expect(after.body).toBe(before.body);
    expect(after.frontmatter.id).toBe(before.frontmatter.id);
    expect(after.frontmatter.parent).toBe(before.frontmatter.parent);
    expect(after.frontmatter.role).toBe(before.frontmatter.role);
    expect(after.frontmatter.provenance).toBe(before.frontmatter.provenance);
    expect(after.frontmatter.capabilities[0]).toMatchObject({
      path: "src/auth.ts",
      symbol: "login",
      purpose: "validate a user name before login",
      status: "internal",
    });
    expect(after.frontmatter.generated_at_sha).toBe("old0000");
    expect(after.frontmatter.verified_at_sha).toBe("new1234");
    expect(after.frontmatter.verified_by).toBe("human");
    expect(after.frontmatter.verified_source_clean).toBe(true);
    expect(
      after.frontmatter.references[0].kind === "symbol" &&
        after.frontmatter.references[0].body_hash,
    ).toMatch(/^[0-9a-f]{16}$/);
  });

  it("rejects ambiguous symbols during Revalidation with qualification guidance", async () => {
    await writeFile(join(cwd, "src", "auth.ts"), AMBIGUOUS_HANDLE, "utf8");
    const before = await readFile(pagePath, "utf8");
    const ambiguousPage = pageSource()
      .replaceAll("symbol: login", "symbol: handle")
      .replaceAll('symbol="login"', 'symbol="handle"');
    await writeFile(pagePath, ambiguousPage, "utf8");

    const result = await revalidatePage({
      slug: "login-flow",
      authority: "human",
      cwd,
      wikiDir,
      git: createFakeGit({ headSha: "new1234", dirtyFiles: [] }),
    });
    expect(result.status).toBe("invalid");
    if (result.status === "invalid") {
      expect(result.errors.join("\n")).toContain("api.handle");
      expect(result.errors.join("\n")).toContain("legacy.handle");
    }
    expect(await readFile(pagePath, "utf8")).toBe(ambiguousPage);
    expect(before).not.toBe(ambiguousPage);
  });

  it("revalidates a container-qualified symbol", async () => {
    await writeFile(join(cwd, "src", "auth.ts"), AMBIGUOUS_HANDLE, "utf8");
    const qualifiedPage = pageSource()
      .replaceAll("symbol: login", "symbol: api.handle")
      .replaceAll('symbol="login"', 'symbol="api.handle"');
    await writeFile(pagePath, qualifiedPage, "utf8");

    const result = await revalidatePage({
      slug: "login-flow",
      authority: "human",
      cwd,
      wikiDir,
      git: createFakeGit({ headSha: "new1234", dirtyFiles: [] }),
    });
    expect(result.status).toBe("revalidated");
    const after = splitPage(await readFile(pagePath, "utf8"))!;
    expect(after.frontmatter.references[0].kind).toBe("symbol");
    if (after.frontmatter.references[0].kind === "symbol") {
      expect(after.frontmatter.references[0].symbol).toBe("api.handle");
      expect(after.frontmatter.references[0].body_hash).toMatch(/^[0-9a-f]{16}$/);
    }
  });

  it("resolves CrossLinks against a rebuilt map when index.json is absent", async () => {
    // The routing map is a rebuildable cache (ADR-0013): a missing or
    // version-stale index.json means "cold", not "this wiki has no pages". Read
    // as nullable, every authored CrossLink on an untouched Page reads dangling.
    await writeFile(
      join(wikiDir, "session-store.mdx"),
      [
        "---",
        "id: PAGE_SESSION",
        "title: Session store",
        "type: module",
        "generated_at_sha: old0000",
        "---",
        "",
        "# Session store",
        "",
        "Prose.",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      pagePath,
      pageSource().replace(
        "The surrounding request flow remains unchanged.",
        'Tokens live in <CrossLink page="Session store" />.',
      ),
      "utf8",
    );

    const result = await revalidatePage({
      slug: "login-flow",
      authority: "direct",
      cwd,
      wikiDir,
      git: createFakeGit({ headSha: "new1234", dirtyFiles: [] }),
    });

    expect(result).toMatchObject({ status: "revalidated" });
  });

  it("rejects a non-authoritative spawned revalidation request", async () => {
    const before = await readFile(pagePath, "utf8");
    const result = await revalidatePage({
      slug: "login-flow",
      authority: "spawned" as "human",
      cwd,
      wikiDir,
      git: createFakeGit({ headSha: "new1234", dirtyFiles: [] }),
    });

    expect(result).toMatchObject({ status: "forbidden" });
    expect(await readFile(pagePath, "utf8")).toBe(before);
  });
});
