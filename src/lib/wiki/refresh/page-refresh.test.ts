import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, type AgentResult } from "@/lib/agents/agent";
import { TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import { createFakeGit, type FakeCommitGraph } from "@/test/fake-git";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { _setAfterLockAcquireForTests } from "@/lib/wiki/store/write-lock";
import { captureReferenceHashes } from "@/lib/drift/capture";
import {
  refreshPage,
  refreshPages,
  revalidatePage,
  type RefreshPageResult,
  type RefreshPagesOptions,
} from "./page-refresh";
import { extractGroupedRefreshProposals } from "./refresh-proposal";
import { reviewOf } from "./refresh-evidence";
import { stampingGit, type StampingGitOptions } from "@/test/stamping-git";
import { commitWikiBatch, type CommitWikiBatch } from "@/lib/wiki/publication/batch-commit";
import { REFRESH_FORBIDDEN } from "@/lib/wiki/publication/caller-authority";
import { fixedPlacement } from "@/test/fixed-placement";
import type { RefreshRunReport } from "./refresh-timing";
import { scratchDir } from "@/test/scratch-dir";
import { stateChartBody, VALID_MODEL } from "@/test/state-chart-page";
import { createFakeAgent } from "@/test/agents";

/** Every source file these fixtures cite, all committed at HEAD. */
const TRACKED_SOURCES = ["src/auth.ts", "src/admin.ts", "src/session.ts"];

/**
 * A fake git whose cited sources are committed and clean, so the clean-source
 * refusal lets a refresh through unless a test says otherwise, and
 * whose HEAD is on origin/main, so the Run anchor passes the stamp check (I2).
 * `createFakeGit` answers null for both listings by default, which that
 * refusal reads as "cannot tell" and refuses.
 */
function cleanGit(cwd: string, fixture: Omit<StampingGitOptions, "cwd"> = {}): GitPort {
  return stampingGit({ cwd, dirtyFiles: [], files: TRACKED_SOURCES, ...fixture }).git;
}

/**
 * The stamp every Page refreshed against {@link cleanGit} carries: its history
 * is the same whatever the cwd, so its HEAD always stamps as this.
 */
const STAMP = stampingGit({ cwd: tmpdir() }).stamp;
/** The Run anchor a refresh against {@link cleanGit} reports. */
const RUN_ANCHOR = { sha: STAMP, trunk: "main", ref: "origin/main" };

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
    cwd = await scratchDir("page-refresh-");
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

  it.each(["page", "source"] as const)("locates the %s change that prevented confirmation", async (target) => {
    const original = await readFile(pagePath, "utf8");
    const review = await reviewOf(original, splitPage(original)!.frontmatter, cwd);
    if (!review) throw new Error("Missing Page review");
    const line = original.split("\n").findIndex(row => row.includes("hand-written")) + 1;
    if (target === "page") {
      await writeFile(pagePath, original.replace("hand-written", "revised"));
    } else {
      await writeFile(join(cwd, "src", "auth.ts"), INITIAL_SOURCE);
    }
    const before = await readFile(pagePath, "utf8");
    const result = await revalidatePage({ authority: "human", slug: "login-flow", cwd, wikiDir, review, git: cleanGit(cwd) });
    expect(result).toMatchObject({
      status: "conflict", target,
      message: expect.stringContaining(target === "page" ? `MDX line ${line}` : "src/auth.ts"),
    });
    expect(await readFile(pagePath, "utf8")).toBe(before);
    expect(JSON.stringify(review)).not.toContain("hand-written");
    expect(JSON.stringify(review)).not.toContain("export function");
  });

  // Runs the real incremental refresh, including parsing evidence and publishing the Page.
  it("applies an exact localized patch and preserves unaffected Page content", async () => {
    const agent = createFakeAgent({ respond: patch });
    const result = await refreshPage({
      authority: "human",
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, {
        changedFiles: ["src/auth.ts"],
        dirtyFiles: [],
      }),
      now: () => new Date("2026-07-24T04:00:00.000Z"),
    });

    expect(result).toMatchObject({
      status: "updated",
      attempts: 1,
      editsApplied: 1,
      // The Run anchor comes back with the result, equal to the Page's stamp.
      anchor: RUN_ANCHOR,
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
    expect(split?.frontmatter.generated_at_sha).toBe(STAMP);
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
  }, 15_000);

  it("leaves a single Page untouched when cancelled during lease entry after Agent work", async () => {
    const before = await readFile(pagePath, "utf8");
    const controller = new AbortController();
    const agent = createFakeAgent({ respond: patch });
    _setAfterLockAcquireForTests(() => {
      if (agent.calls.length) controller.abort();
    });
    try {
      const result = await refreshPage({
        authority: "human",
        slug: "login-flow",
        agent,
        cwd,
        wikiDir,
        git: cleanGit(cwd, { changedFiles: ["src/auth.ts"] }),
        abortSignal: controller.signal,
      });
      expect(result).toEqual({ status: "cancelled" });
      expect(agent.calls).toHaveLength(1);
      expect(await readFile(pagePath, "utf8")).toBe(before);
    } finally {
      _setAfterLockAcquireForTests(null);
    }
  });

  it("keeps a State chart its edits do not touch byte for byte", async () => {
    // The chart cites only what this Page cites: its transitions rest on `login`.
    const chartBlock = stateChartBody(
      `model={${VALID_MODEL.replace('["src/auth.ts#login", "src/auth.ts#logout"]', '["src/auth.ts#login"]')}}`,
    );
    const block = chartBlock.slice(chartBlock.indexOf("<StateChart"));
    await writeFile(pagePath, `${pageSource().trimEnd()}\n\n${block.trim()}\n`, "utf8");

    const result = await refreshPage({
      authority: "human",
      slug: "login-flow",
      agent: createFakeAgent({ respond: patch }),
      cwd,
      wikiDir,
      git: cleanGit(cwd, { changedFiles: ["src/auth.ts"], dirtyFiles: [] }),
      now: () => new Date("2026-07-24T04:00:00.000Z"),
    });

    expect(result).toMatchObject({ status: "updated", editsApplied: 1 });
    const written = await readFile(pagePath, "utf8");
    expect(written).toContain("now requires at least three characters");
    expect(written).toContain(block.trim());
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
      authority: "human",
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, {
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
      authority: "human",
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, {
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
      authority: "human",
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, {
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
      authority: "human",
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, {
        changedFiles: ["src/auth.ts"],
      }),
    });

    expect(result).toMatchObject({
      status: "needs-full-repair",
      attempts: 2,
    });
    expect(await readFile(pagePath, "utf8")).toBe(before);
  });

  describe("Checkout behind", () => {
    const c1 = "c1".repeat(20);
    const c2 = "c2".repeat(20);

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    /**
     * What a write would leave in the wiki dir: Pages and policy.json. A
     * run's timing report under `.cache/` is run state, written refused or not.
     */
    const pagesAndPolicy = async () =>
      (await readdir(wikiDir)).filter((name) => name !== ".cache").sort();

    it("refuses a Page whose anchor is newer than HEAD before any Agent call", async () => {
      // The newer commit added the cited file: this checkout simply lacks it,
      // which must read as a pull, not as a Page that needs regenerating.
      await rm(join(cwd, "src", "auth.ts"));
      const before = await readFile(pagePath, "utf8");
      // An empty script throws on any call, so a paid call cannot hide.
      const agent = createFakeAgent({ respond: [] });

      const result = await refreshPage({
        authority: "human",
        slug: "login-flow",
        agent,
        cwd,
        wikiDir,
        git: cleanGit(cwd, { changedFiles: ["src/auth.ts"] }),
        placement: fixedPlacement(
          (value) => ({ class: "newer", full: value.padEnd(40, "0"), line: "tracking" }),
          {
            basis: {
              trunk: "main",
              kind: "tracking",
              ref: "origin/main",
              fullRef: "refs/remotes/origin/main",
              tip: c2,
              unpushed: null,
              label: `origin/main@${c2.slice(0, 12)}`,
            },
          },
        ),
      });

      expect(result).toMatchObject({
        status: "needs-checkout-remedy",
        slug: "login-flow",
        remedy: "pull",
        code: "checkout-behind",
        values: ["old0000"],
        // A pull is advice, not a confirmation to time: only a Missing-evidence
        // refusal carries a read time.
        readAt: null,
      });
      const message = result.status === "needs-checkout-remedy" ? result.message : "";
      expect(message).toContain("old0000");
      // Counted, never "its citations": a Location commit holds back only its own.
      expect(message).toContain("so 1 of its 1 citation cannot be compared");
      expect(message).toContain("Pull main in the code repository before any write on this Page.");
      expect(message).toContain("No Agent was called and nothing was written.");
      expect(agent.calls).toHaveLength(0);
      expect(await readFile(pagePath, "utf8")).toBe(before);
    });

    it("judges the Run anchor against the Page on disk before any Agent call (Monotone capture)", async () => {
      // The run's placement found the Page on the line, so the drift-level
      // refusal lets it through; but the Run anchor, read after preparation,
      // stamps a commit behind the Page's own anchor: HEAD moved back while
      // the run prepared. Monotone capture (I6) judges that stamp against the
      // Page on disk once the anchor is minted, so no Agent is paid for a
      // proposal publication would refuse; the Page needs a pull, and nothing
      // about its prose needs repairing.
      const tip = stampingGit({ cwd, extraCommits: 1 });
      const anchored = pageSource().replace("generated_at_sha: old0000", `generated_at_sha: ${tip.stamp}`);
      await writeFile(pagePath, anchored, "utf8");
      const listing = await pagesAndPolicy();
      // An empty script throws on any call, so a paid call cannot hide.
      const agent = createFakeAgent({ respond: [] });

      const result = await refreshPage({
        authority: "human",
        slug: "login-flow",
        agent,
        cwd,
        wikiDir,
        git: cleanGit(cwd, { changedFiles: ["src/auth.ts"], extraCommits: 1, behind: 1 }),
        placement: fixedPlacement(),
      });

      expect(result).toEqual({
        status: "needs-checkout-remedy",
        slug: "login-flow",
        code: "checkout-behind",
        remedy: "pull",
        values: [tip.stamp],
        readAt: null,
        message: expect.stringContaining("Monotone capture"),
      });
      expect(agent.calls).toHaveLength(0);
      expect(await readFile(pagePath, "utf8")).toBe(anchored);
      // A refused write persists nothing: not the Page, not the detected trunk.
      expect(await pagesAndPolicy()).toEqual(listing);
    });

    it("refuses evidence a wiki repository's code clone lacks before any Agent call, with its read time", async () => {
      // The wiki dir is ignored by the code repository, so the Page's anchor,
      // absent from this clone, may simply be newer than its last fetch. The
      // drift report compares an absent value rather than holding it back, so
      // only Monotone capture against the Run anchor refuses it.
      const missing = "f00d".repeat(10);
      const held = pageSource().replace("generated_at_sha: old0000", `generated_at_sha: ${missing}`);
      await writeFile(pagePath, held, "utf8");
      const listing = await pagesAndPolicy();
      const agent = createFakeAgent({ respond: [] });

      const result = await refreshPage({
        authority: "human",
        slug: "login-flow",
        agent,
        cwd,
        wikiDir,
        git: cleanGit(cwd, { changedFiles: ["src/auth.ts"], ignored: [".codewiki/"] }),
        now: () => new Date("2026-07-24T04:00:01.500Z"),
      });

      expect(result).toEqual({
        status: "needs-checkout-remedy",
        slug: "login-flow",
        code: "evidence-missing",
        // A human fetches in the main checkout, then confirms.
        remedy: "fetch-then-confirm",
        values: [missing],
        // Rounded down to the coarsest FETCH_HEAD mtime granularity.
        readAt: Date.parse("2026-07-24T04:00:00.000Z"),
        message: expect.stringContaining("Missing-evidence confirmation"),
      });
      expect(agent.calls).toHaveLength(0);
      expect(await readFile(pagePath, "utf8")).toBe(held);
      expect(await pagesAndPolicy()).toEqual(listing);
    });

    it("reads a shallow wiki repository clone's refused Run anchor as its Checkout remedy, single and batch", async () => {
      // A shallow clone cannot verify the wiki's code.root, so
      // Publication refuses every stamp from it as shallow history, whatever
      // the Page holds. The run's own placement is fixed, so only the Run
      // anchor, read from the clone itself, can see it.
      const clone = stampingGit({
        cwd,
        dirtyFiles: [],
        files: TRACKED_SOURCES,
        changedFiles: ["src/auth.ts"],
        ignored: [".codewiki/"],
      });
      clone.graph.shallow = { boundary: [clone.head] };
      const second = pageSource("PAGE_TWO", "Login two");
      await writeFile(join(wikiDir, "login-two.mdx"), second, "utf8");
      const before = await readFile(pagePath, "utf8");
      const listing = await pagesAndPolicy();
      // An empty script throws on any call, so a paid call cannot hide.
      const agent = createFakeAgent({ respond: [] });
      const refused = (slug: string) => ({
        status: "needs-checkout-remedy",
        slug,
        code: "shallow-history",
        remedy: "fetch-full-history",
        // The clone's remedy, not any value of the Page's.
        values: [],
        readAt: null,
        message: expect.stringContaining(
          "Fetch full history (git fetch --unshallow) in the code repository before any write",
        ),
      });

      const single = await refreshPage({
        authority: "human",
        slug: "login-flow",
        agent,
        cwd,
        wikiDir,
        git: clone.git,
        placement: fixedPlacement(),
      });
      expect(single).toEqual(refused("login-flow"));

      const batch = await refreshPages({
        authority: "human",
        slugs: ["login-flow", "login-two"],
        agent,
        cwd,
        wikiDir,
        git: clone.git,
        placement: fixedPlacement(),
      });
      expect(batch.pages).toEqual([
        { slug: "login-flow", result: refused("login-flow") },
        { slug: "login-two", result: refused("login-two") },
      ]);
      expect(batch.metrics.outcomes).toEqual({ "needs-checkout-remedy": 2 });

      expect(agent.calls).toHaveLength(0);
      expect(await readFile(pagePath, "utf8")).toBe(before);
      expect(await readFile(join(wikiDir, "login-two.mdx"), "utf8")).toBe(second);
      expect(await pagesAndPolicy()).toEqual(listing);
    });

    it("judges the Page again at publication, after the branch holding its evidence is deleted", async () => {
      // The Page's anchor sits on a feature branch: off the trunk's line but
      // in the clone, so the preflight allows replacing it (the off-trunk
      // recovery). While the Agent works the branch is deleted, and in a
      // wiki repository a value the clone no longer reaches may be newer than
      // its last fetch. Publication re-judges the prior with a placement
      // opened under its lock, and reports the refusal as its Checkout
      // remedy, never as a repair or an invalid Page.
      const clone = stampingGit({
        cwd,
        dirtyFiles: [],
        files: TRACKED_SOURCES,
        changedFiles: ["src/auth.ts"],
        ignored: [".codewiki/"],
      });
      const feature = "fea7".repeat(10);
      clone.graph.commits.push({ sha: feature, parents: [clone.head] });
      clone.graph.refs["refs/heads/feature"] = feature;
      const held = pageSource().replace("generated_at_sha: old0000", `generated_at_sha: ${feature}`);
      await writeFile(pagePath, held, "utf8");
      const agent = createFakeAgent({
        respond: () => {
          delete clone.graph.refs["refs/heads/feature"];
          return patch;
        },
      });

      const result = await refreshPage({
        authority: "human",
        slug: "login-flow",
        agent,
        cwd,
        wikiDir,
        git: clone.git,
      });

      expect(result).toMatchObject({
        status: "needs-checkout-remedy",
        slug: "login-flow",
        code: "evidence-missing",
        values: [feature],
        readAt: expect.any(Number),
      });
      expect(agent.calls).toHaveLength(1);
      expect(await readFile(pagePath, "utf8")).toBe(held);
    });

    /**
     * A clone whose HEAD, local main and origin/main are one commit, plus a
     * feature commit on top of it that only `refs/heads/feature` reaches.
     * `land()` fast-forwards origin/main onto the feature commit, as a merge
     * and a fetch during an Agent run would.
     */
    const withFeatureBranch = (feature: string) => {
      const clone = stampingGit({
        cwd,
        dirtyFiles: [],
        files: TRACKED_SOURCES,
        changedFiles: ["src/auth.ts"],
      });
      clone.graph.commits.push({ sha: feature, parents: [clone.head] });
      clone.graph.refs["refs/heads/feature"] = feature;
      return {
        git: clone.git,
        land: () => {
          clone.graph.refs["refs/remotes/origin/main"] = feature;
        },
      };
    };

    it("judges the Page again at publication, after a fetch lands its evidence on origin/main", async () => {
      // The Page's anchor F is one commit past HEAD on a feature branch: off
      // the trunk's line, so the preflight lets the Run anchor replace it
      // (the off-trunk recovery). While the Agent works, the branch is merged
      // and fetched: F is now on origin/main's first-parent line, newer than
      // the stamp. The lines the anchor's placement walked before the Agent
      // ran still say otherwise, so publication judges I6 with a placement
      // of its own, opened under its lock: a stamp may not move F backward.
      const feature = "fea8".repeat(10);
      const clone = withFeatureBranch(feature);
      const held = pageSource().replace("generated_at_sha: old0000", `generated_at_sha: ${feature}`);
      await writeFile(pagePath, held, "utf8");
      const listing = await pagesAndPolicy();
      const agent = createFakeAgent({
        respond: () => {
          clone.land();
          return patch;
        },
      });

      const result = await refreshPage({
        authority: "human",
        slug: "login-flow",
        agent,
        cwd,
        wikiDir,
        git: clone.git,
      });

      expect(result).toEqual({
        status: "needs-checkout-remedy",
        slug: "login-flow",
        code: "checkout-behind",
        remedy: "pull",
        values: [feature],
        readAt: null,
        message: expect.stringContaining("Monotone capture"),
      });
      expect(agent.calls).toHaveLength(1);
      expect(await readFile(pagePath, "utf8")).toBe(held);
      // A refused write persists nothing: not the Page, not the detected
      // trunk. The Routing map the candidate was validated against is a
      // derived cache, built before publication judged anything.
      expect((await pagesAndPolicy()).filter((name) => name !== "index.json")).toEqual(listing);
    });

    it("judges each group again as it lands, after a fetch moves origin/main during its Agent call", async () => {
      // The batch's form of the case above: two Pages in one group, one of
      // them holding the feature commit. The group's commit opens its own
      // placement under the lock, so the fetch is seen there; the sibling,
      // whose evidence the fetch leaves behind the stamp, still lands.
      const feature = "fea9".repeat(10);
      const clone = withFeatureBranch(feature);
      const held = pageSource("PAGE_FEATURE", "Login feature").replace(
        "generated_at_sha: old0000",
        `generated_at_sha: ${feature}`,
      );
      await writeFile(join(wikiDir, "login-feature.mdx"), held, "utf8");
      const slugs = ["login-flow", "login-feature"];
      const agent = createFakeAgent({
        respond: (prompt) => {
          clone.land();
          return answerFor(prompt, slugs);
        },
      });

      const result = await refreshPages({
        authority: "human",
        slugs,
        agent,
        cwd,
        wikiDir,
        git: clone.git,
      });

      expect(agent.calls).toHaveLength(1);
      expect(result.pages).toEqual([
        { slug: "login-flow", result: expect.objectContaining({ status: "updated" }) },
        {
          slug: "login-feature",
          result: {
            status: "needs-checkout-remedy",
            slug: "login-feature",
            code: "checkout-behind",
            remedy: "pull",
            values: [feature],
            readAt: null,
            message: expect.stringContaining("Monotone capture"),
          },
        },
      ]);
      expect(result.metrics.outcomes).toEqual({ updated: 1, "needs-checkout-remedy": 1 });
      expect(await readFile(join(wikiDir, "login-feature.mdx"), "utf8")).toBe(held);
    });

    it("counts only the citation a newer Location commit holds back", async () => {
      // A second Reference re-pointed at c2, newer than HEAD; the anchor and
      // the first Reference are on the line and still compared.
      const partly = pageSource().replace(
        "capabilities:",
        `  - kind: file\n    path: src/admin.ts\n    located_at: "${c2}"\ncapabilities:`,
      );
      await writeFile(pagePath, partly, "utf8");
      const agent = createFakeAgent({ respond: [] });

      const result = await refreshPage({
        authority: "human",
        slug: "login-flow",
        agent,
        cwd,
        wikiDir,
        git: cleanGit(cwd, { changedFiles: ["src/auth.ts"] }),
        placement: fixedPlacement((value) =>
          value === c2
            ? { class: "newer", full: c2, line: "tracking" }
            : { class: "line", full: value.padEnd(40, "0"), line: "tracking" },
        ),
      });

      expect(result).toMatchObject({ status: "needs-checkout-remedy", values: [c2] });
      const message = result.status === "needs-checkout-remedy" ? result.message : "";
      expect(message).toContain("so 1 of its 2 citations cannot be compared, and a refresh");
      expect(agent.calls).toHaveLength(0);
      expect(await readFile(pagePath, "utf8")).toBe(partly);
    });

    it("opens one placement for a whole batch, and pays for no Behind Page", async () => {
      vi.stubEnv(TRUNK_REMOTE_ENV, "");
      const anchored = pageSource().replace("generated_at_sha: old0000", `generated_at_sha: ${c2}`);
      await writeFile(pagePath, anchored, "utf8");
      await writeFile(
        join(wikiDir, "login-two.mdx"),
        anchored.replace("id: PAGE_LOGIN", "id: PAGE_LOGIN_TWO"),
        "utf8",
      );
      // c1 ─ c2: main holds the Pages' anchor, HEAD is checked out behind it.
      // HEAD is still on main's line (no Tracking ref), so the Run anchor is
      // accepted and every refusal below is the Pages' own.
      const graph: FakeCommitGraph = {
        commits: [{ sha: c1 }, { sha: c2, parents: [c1] }],
        refs: { "refs/heads/main": c2 },
        head: c1,
        gitVersion: "git version 2.45.0",
        workTree: { toplevel: await realpath(cwd) },
      };
      const fake = createFakeGit({
        graph,
        dirtyFiles: [],
        files: TRACKED_SOURCES,
        changedFiles: ["src/auth.ts"],
      });
      let opens = 0;
      const git: GitPort = {
        ...fake,
        async repoFacts(dir) {
          opens += 1;
          return fake.repoFacts(dir);
        },
      };
      const agent = createFakeAgent({ respond: [] });

      const result = await refreshPages({
        authority: "human",
        slugs: ["login-flow", "login-two"],
        agent,
        cwd,
        wikiDir,
        git,
      });

      // One placement for the batch's preparation and one for its Run anchor,
      // which must read HEAD after preparation: never one per Page.
      expect(opens).toBe(2);
      expect(agent.calls).toHaveLength(0);
      expect(result.metrics.agentCalls).toBe(0);
      expect(result.pages.map(({ result: page }) => page.status)).toEqual([
        "needs-checkout-remedy",
        "needs-checkout-remedy",
      ]);
      expect(result.pages[0].result).toMatchObject({ remedy: "pull", values: [c2] });
      // Counted under its own status, never as a Page needing repair.
      expect(result.metrics.outcomes).toEqual({ "needs-checkout-remedy": 2 });
      expect(await readFile(pagePath, "utf8")).toBe(anchored);
    });

    it("judges each prepared Page against the Run anchor before any group is paid, and refreshes the rest", async () => {
      // A wiki repository whose checkout is one commit behind origin/main.
      // The run's placement is fixed, so the drift-level refusal lets every
      // Page through; only Monotone capture against the Run anchor can tell
      // the three apart:
      // - "login-ahead" holds origin/main's tip, newer than the stamp (pull);
      // - "login-missing" holds a commit this code clone lacks, which may be
      //   newer than its last fetch (evidence missing);
      // - "login-flow" holds a malformed stamp, which never was a commit and
      //   may be replaced.
      const tip = stampingGit({ cwd, extraCommits: 1 });
      const missing = "f00d".repeat(10);
      const ahead = pageSource("PAGE_AHEAD", "Login ahead").replace(
        "generated_at_sha: old0000",
        `generated_at_sha: ${tip.stamp}`,
      );
      const held = pageSource("PAGE_MISSING", "Login missing").replace(
        "generated_at_sha: old0000",
        `generated_at_sha: ${missing}`,
      );
      await writeFile(join(wikiDir, "login-ahead.mdx"), ahead, "utf8");
      await writeFile(join(wikiDir, "login-missing.mdx"), held, "utf8");
      const agent = createFakeAgent({ respond: patch });

      const result = await refreshPages({
        authority: "human",
        slugs: ["login-ahead", "login-missing", "login-flow"],
        agent,
        cwd,
        wikiDir,
        git: cleanGit(cwd, {
          changedFiles: ["src/auth.ts"],
          extraCommits: 1,
          behind: 1,
          ignored: [".codewiki/"],
        }),
        placement: fixedPlacement(),
        now: () => new Date("2026-07-24T04:00:01.500Z"),
      });

      expect(result.pages).toEqual([
        {
          slug: "login-ahead",
          result: {
            status: "needs-checkout-remedy",
            slug: "login-ahead",
            code: "checkout-behind",
            remedy: "pull",
            values: [tip.stamp],
            readAt: null,
            message: expect.stringContaining("Monotone capture"),
          },
        },
        {
          slug: "login-missing",
          result: {
            status: "needs-checkout-remedy",
            slug: "login-missing",
            code: "evidence-missing",
            remedy: "fetch-then-confirm",
            values: [missing],
            readAt: Date.parse("2026-07-24T04:00:00.000Z"),
            message: expect.stringContaining("Missing-evidence confirmation"),
          },
        },
        { slug: "login-flow", result: expect.objectContaining({ status: "updated" }) },
      ]);
      // Only the sibling was paid for, alone in its group.
      expect(agent.calls).toHaveLength(1);
      expect(agent.calls[0].prompt).toContain("id: PAGE_LOGIN");
      expect(agent.calls[0].prompt).not.toContain("PAGE_AHEAD");
      expect(agent.calls[0].prompt).not.toContain("PAGE_MISSING");
      expect(result.metrics.agentCalls).toBe(1);
      expect(result.metrics.outcomes).toEqual({ "needs-checkout-remedy": 2, updated: 1 });
      expect(await readFile(join(wikiDir, "login-ahead.mdx"), "utf8")).toBe(ahead);
      expect(await readFile(join(wikiDir, "login-missing.mdx"), "utf8")).toBe(held);
      expect(splitPage(await readFile(pagePath, "utf8"))?.frontmatter.generated_at_sha).toBe(
        result.anchor?.sha,
      );
    });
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
      authority: "human",
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, {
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
      authority: "human",
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, { changedFiles: ["src/auth.ts"] }),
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
      authority: "human",
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, { changedFiles: ["src/auth.ts"] }),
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
      authority: "human",
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, { changedFiles: ["src/auth.ts"] }),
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
      authority: "human",
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, {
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
      authority: "human",
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, {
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
      authority: "human",
      slug: "login-flow",
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, {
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
    cwd = await scratchDir("page-refresh-group-");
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
      authority: "human",
      slugs: ["login-flow", "admin-login-flow"],
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, {
        changedFiles: ["src/auth.ts"],
        dirtyFiles: [],
      }),
      now: () => new Date("2026-07-24T04:10:00.000Z"),
      commitBatch: async (dir, mutations) => {
        commitCalls++;
        mutationCount = mutations.length;
        // No refreshed Page is visible before its group's publication phase.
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
      authority: "human",
      slugs: ["login-flow", "admin-login-flow"],
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, {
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
      authority: "human",
      slugs: ["login-flow", "admin-login-flow"],
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, {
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
      authority: "human",
      slugs: ["login-flow", "admin-login-flow"],
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, {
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

const REFRESHED = "now requires at least three characters";

/** A commit HEAD could fast-forward to: the cited symbol changes again. */
const FAST_FORWARDED_SOURCE = `export function login(user: string): boolean {
  return user.trim().length >= 5;
}
`;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Resolve once `condition` holds; the batch under test runs real file I/O. */
async function until(condition: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the batch.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** The members a prompt asks about: grouped sections are headed `## <slug>`. */
function answerFor(prompt: string, slugs: readonly string[]): string {
  const members = slugs.filter((slug) => prompt.includes(`## ${slug}\n`));
  return members.length > 0
    ? groupedResponse(members.map((slug) => ({ slug, raw: patch })))
    : patch;
}

function scriptedAgent(
  respond: (prompt: string, call: number) => Promise<AgentResult> | AgentResult,
): Agent & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    id: "fake",
    version: "1",
    model: null,
    effort: null,
    toolChannel: null,
    prompts,
    async invoke(prompt, opts) {
      prompts.push(prompt);
      const result = await respond(prompt, prompts.length - 1);
      return opts?.signal?.aborted ? { ...result, code: 143 } : result;
    },
  };
}

async function readRunReports(wikiDir: string): Promise<RefreshRunReport[]> {
  const dir = join(wikiDir, ".cache", "refresh-runs");
  const names = (await readdir(dir)).sort();
  return Promise.all(
    names.map(async (name) =>
      JSON.parse(await readFile(join(dir, name), "utf8")) as RefreshRunReport,
    ),
  );
}

describe("fast batch refresh", () => {
  let cwd: string;
  let wikiDir: string;
  const onTrunk = () =>
    cleanGit(cwd, {
      changedFiles: ["src/auth.ts"],
      dirtyFiles: [],
    });

  /** `count` Stale Pages citing the same changed symbol, slugs page-1.. */
  async function writePages(count: number): Promise<string[]> {
    const slugs = Array.from({ length: count }, (_, i) => `page-${i + 1}`);
    await Promise.all(
      slugs.map((slug, i) =>
        writeFile(
          join(wikiDir, `${slug}.mdx`),
          pageSource(`PAGE_${i + 1}`, `Login flow ${i + 1}`),
          "utf8",
        ),
      ),
    );
    return slugs;
  }

  const pageText = (slug: string) =>
    readFile(join(wikiDir, `${slug}.mdx`), "utf8");

  beforeEach(async () => {
    // The width these tests request is clamped by the ambient Agent capacity;
    // pin it so a developer's CODEWIKI_AGENT_CONCURRENCY cannot narrow a run.
    vi.stubEnv("CODEWIKI_AGENT_CONCURRENCY", "5");
    vi.stubEnv("CODEWIKI_REFRESH_CONCURRENCY", "");
    cwd = await scratchDir("page-refresh-fast-");
    wikiDir = join(cwd, ".codewiki");
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(cwd, "src", "auth.ts"), CHANGED_SOURCE, "utf8");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(cwd, { recursive: true, force: true });
  });

  it("refuses an off-trunk batch before paying for a single Agent call", async () => {
    const slugs = await writePages(4);
    const before = await Promise.all(slugs.map(pageText));
    // An empty script throws on any call, so a paid call cannot hide.
    const agent = createFakeAgent({ respond: [] });

    const result = await refreshPages({
      authority: "human",
      slugs,
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, { changedFiles: ["src/auth.ts"], branch: "feature/refresh" }),
    });

    expect(agent.calls).toHaveLength(0);
    expect(result.metrics.agentCalls).toBe(0);
    // No anchor was minted, so the result names none.
    expect(result.anchor).toBeNull();
    for (const { result: page } of result.pages) {
      expect(page.status).toBe("invalid");
      expect(JSON.stringify(page)).toContain('branch \\"feature/refresh\\"');
      expect(JSON.stringify(page)).toContain("cannot support a Lag count");
    }
    expect(await Promise.all(slugs.map(pageText))).toEqual(before);
    const [report] = await readRunReports(wikiDir);
    expect(report).toMatchObject({ kind: "batch", status: "refused", agentCalls: 0 });

    const single = await refreshPage({
      authority: "human",
      slug: slugs[0],
      agent,
      cwd,
      wikiDir,
      git: cleanGit(cwd, { changedFiles: ["src/auth.ts"], detached: true }),
    });
    expect(single.status).toBe("invalid");
    expect(JSON.stringify(single)).toContain("HEAD is detached at");
    expect(agent.calls).toHaveLength(0);
  });

  it(
    "stamps every Page with the one anchor the run resolved, wherever HEAD moves after",
    async () => {
      const slugs = await writePages(4);
      // origin/main is [later, earlier]. HEAD reads as `earlier` for the
      // batch's preparation and for its Run anchor, then as `later`. Both sit
      // on the Tracking ref's line, so a Page that resolved its own anchor
      // would publish too, stamped with the later one.
      const history = stampingGit({
        cwd,
        extraCommits: 1,
        dirtyFiles: [],
        files: TRACKED_SOURCES,
        changedFiles: ["src/auth.ts"],
      });
      const [later, earlier] = history.line;
      const headFullSha = vi
        .fn<GitPort["headFullSha"]>()
        .mockResolvedValueOnce({ ok: true, value: earlier })
        .mockResolvedValueOnce({ ok: true, value: earlier })
        .mockResolvedValue({ ok: true, value: later });
      const git: GitPort = { ...history.git, headFullSha };

      const result = await refreshPages({
        authority: "human",
        slugs,
        agent: createFakeAgent({ respond: (prompt) => answerFor(prompt, slugs) }),
        cwd,
        wikiDir,
        git,
        groupConcurrency: 2,
      });

      expect(result.pages.map(({ result: page }) => page.status)).toEqual(
        slugs.map(() => "updated"),
      );
      // The result names the anchor the run stamped, not wherever HEAD went:
      // it is what a PR body or commit trailer will cite for these Pages.
      expect(result.anchor).toEqual({ sha: earlier.slice(0, 12), trunk: "main", ref: "origin/main" });
      for (const slug of slugs) {
        expect(splitPage(await pageText(slug))?.frontmatter.generated_at_sha).toBe(
          result.anchor?.sha,
        );
      }
      for (const { result: page } of result.pages) {
        expect(page.status === "updated" && page.anchor).toEqual(result.anchor);
      }
      // Preparation and the Run anchor read HEAD once each, and each group's
      // commit once more (four Pages make groups of three and one): Monotone
      // capture judges the preflight with the Run anchor's own
      // placement, and publication with one placement per group, opened under
      // that group's lock, never one per Page. Publication stamps the carried
      // anchor, never one of its own, so the later HEAD those opens read
      // never reaches a Page.
      expect(headFullSha).toHaveBeenCalledTimes(4);
    },
    60_000,
  );

  it(
    "refuses a Page whose stale citation's file is dirty, before paying its Agent",
    async () => {
      const slugs = await writePages(2);
      await writeFile(join(cwd, "src", "admin.ts"), CHANGED_SOURCE, "utf8");
      const dirtyPage = "admin-flow";
      const dirtySource = pageSource("PAGE_ADMIN", "Admin flow").replaceAll(
        "src/auth.ts",
        "src/admin.ts",
      );
      await writeFile(join(wikiDir, `${dirtyPage}.mdx`), dirtySource, "utf8");
      const all = [...slugs, dirtyPage];
      const agent = scriptedAgent((prompt) => ({
        stdout: answerFor(prompt, all),
        stderr: "",
        code: 0,
      }));

      const result = await refreshPages({
        authority: "human",
        slugs: all,
        agent,
        cwd,
        wikiDir,
        git: cleanGit(cwd, {
          changedFiles: ["src/auth.ts", "src/admin.ts"],
          // A dirty file no stale citation points into refuses nothing.
          dirtyFiles: ["src/admin.ts", "README.md"],
        }),
      });

      const bySlug = new Map(result.pages.map(({ slug, result: page }) => [slug, page]));
      const refused = bySlug.get(dirtyPage);
      expect(refused).toMatchObject({
        status: "needs-clean-source",
        slug: dirtyPage,
        paths: ["src/admin.ts"],
      });
      expect(refused?.status === "needs-clean-source" && refused.message).toMatch(
        /src\/admin\.ts has uncommitted changes.*does not contain/,
      );
      // No Agent call ever mentioned the refused Page, and its bytes are untouched.
      expect(agent.prompts.length).toBeGreaterThan(0);
      for (const prompt of agent.prompts) expect(prompt).not.toContain(dirtyPage);
      expect(await pageText(dirtyPage)).toBe(dirtySource);
      expect(result.metrics.outcomes).toMatchObject({ updated: 2, "needs-clean-source": 1 });

      // Its clean siblings still publish, each stamped with the run's anchor.
      expect(result.anchor).toEqual(RUN_ANCHOR);
      for (const slug of slugs) {
        expect(bySlug.get(slug)).toMatchObject({ status: "updated", anchor: result.anchor });
        expect(splitPage(await pageText(slug))?.frontmatter.generated_at_sha).toBe(
          result.anchor?.sha,
        );
      }

      // A single-Page refresh refuses the same way, with no Agent call at all.
      const single = createFakeAgent({ respond: [] });
      const alone = await refreshPage({
        authority: "human",
        slug: dirtyPage,
        agent: single,
        cwd,
        wikiDir,
        git: cleanGit(cwd, {
          changedFiles: ["src/admin.ts"],
          dirtyFiles: ["src/admin.ts"],
        }),
      });
      expect(alone).toMatchObject({ status: "needs-clean-source", paths: ["src/admin.ts"] });
      expect(single.calls).toHaveLength(0);
      expect(await pageText(dirtyPage)).toBe(dirtySource);
    },
    60_000,
  );

  it(
    "refuses a stale citation into an untracked file, which no commit holds",
    async () => {
      // `git diff HEAD` never lists an untracked file, so a dirty listing
      // alone would call this one clean.
      const [slug] = await writePages(1);
      const before = await pageText(slug);
      const agent = createFakeAgent({ respond: [] });

      const result = await refreshPage({
        authority: "human",
        slug,
        agent,
        cwd,
        wikiDir,
        git: cleanGit(cwd, {
          changedFiles: ["src/auth.ts"],
          files: ["src/admin.ts"],
        }),
      });

      expect(result).toMatchObject({ status: "needs-clean-source", paths: ["src/auth.ts"] });
      expect(result.status === "needs-clean-source" && result.message).toMatch(
        /src\/auth\.ts is not committed at all.*does not contain/,
      );
      expect(agent.calls).toHaveLength(0);
      expect(await pageText(slug)).toBe(before);
    },
    60_000,
  );

  it(
    "refuses stale citations when git cannot say whether their files are clean",
    async () => {
      const slugs = await writePages(2);
      const before = await Promise.all(slugs.map(pageText));
      const agent = createFakeAgent({ respond: [] });
      // Either listing failing (a timeout on a large tree, a corrupt index)
      // leaves cleanliness unproven; neither is needed to resolve the anchor.
      for (const unknown of [{ dirtyFiles: undefined }, { files: undefined }]) {
        const batch = await refreshPages({
          authority: "human",
          slugs,
          agent,
          cwd,
          wikiDir,
          git: cleanGit(cwd, { changedFiles: ["src/auth.ts"], ...unknown }),
        });
        expect(batch.anchor).toEqual(RUN_ANCHOR);
        for (const { result } of batch.pages) {
          expect(result).toMatchObject({ status: "needs-clean-source", paths: ["src/auth.ts"] });
          expect(result.status === "needs-clean-source" && result.message).toContain(
            "Git could not list uncommitted or untracked files",
          );
        }
      }
      expect(agent.calls).toHaveLength(0);
      expect(await Promise.all(slugs.map(pageText))).toEqual(before);
    },
    60_000,
  );

  it(
    "refuses only on stale citations: a fresh citation into a dirty file refreshes",
    async () => {
      const SESSION = `export function session(id: string): string {\n  return id;\n}\n`;
      await writeFile(join(cwd, "src", "session.ts"), SESSION, "utf8");
      const withSession = (hashes?: { body: string; signature: string }) =>
        pageSource()
          .replace(
            "    signature_hash: old-signature\n",
            [
              "    signature_hash: old-signature",
              "  - kind: symbol",
              "    path: src/session.ts",
              "    symbol: session",
              ...(hashes
                ? [`    body_hash: ${hashes.body}`, `    signature_hash: ${hashes.signature}`]
                : []),
              "",
            ].join("\n"),
          )
          .replace(
            '<Citation path="src/auth.ts" symbol="login" />',
            '<Citation path="src/auth.ts" symbol="login" />\n\n' +
              '<Citation path="src/session.ts" symbol="session" />',
          );
      // Capture the session citation's hashes from the bytes on disk, so it is
      // Fresh while src/auth.ts#login keeps its old hashes and stays Stale.
      const captured = splitPage(await captureReferenceHashes(withSession(), cwd));
      const session = captured?.frontmatter.references.find(
        (ref) => ref.path === "src/session.ts",
      );
      if (session?.kind !== "symbol" || !session.body_hash || !session.signature_hash) {
        throw new Error("the session citation was not captured");
      }
      await writeFile(
        join(wikiDir, "mixed.mdx"),
        withSession({ body: session.body_hash, signature: session.signature_hash }),
        "utf8",
      );
      const agent = createFakeAgent({ respond: patch });

      const result = await refreshPage({
        authority: "human",
        slug: "mixed",
        agent,
        cwd,
        wikiDir,
        git: cleanGit(cwd, {
          changedFiles: ["src/auth.ts", "src/session.ts"],
          // Dirty, but only under the Fresh citation: the Agent is shown
          // nothing of it, and its captured hash already vouches for its bytes.
          dirtyFiles: ["src/session.ts"],
        }),
      });

      expect(result).toMatchObject({ status: "updated", anchor: { sha: STAMP } });
      expect(agent.calls).toHaveLength(1);
      expect(agent.calls[0].prompt).not.toContain("export function session");
      expect(await pageText("mixed")).toContain(REFRESHED);
    },
    60_000,
  );

  it(
    "reads git's clean-source listings once, after every Page's snapshot",
    async () => {
      // page-1 cites src/auth.ts and admin-flow cites src/admin.ts; with one
      // preparation at a time, page-1 is fully prepared before admin-flow's
      // snapshot. src/admin.ts is edited the moment git has listed it clean.
      // Listed mid-preparation (after page-1, before admin-flow), that edit
      // would reach admin-flow's snapshot with the listing still calling the
      // file clean, and the Page would publish stamped with a commit that
      // does not hold those bytes. Listed after every snapshot, the edit
      // lands after admin-flow's snapshot and publication sees it.
      const [slug] = await writePages(1);
      await writeFile(join(cwd, "src", "admin.ts"), CHANGED_SOURCE, "utf8");
      await writeFile(
        join(wikiDir, "admin-flow.mdx"),
        pageSource("PAGE_ADMIN", "Admin flow").replaceAll("src/auth.ts", "src/admin.ts"),
        "utf8",
      );
      const git = cleanGit(cwd, {
        changedFiles: ["src/auth.ts", "src/admin.ts"],
      });
      const dirtyFiles = vi.fn<GitPort["dirtyFiles"]>(async () => {
        await writeFile(join(cwd, "src", "admin.ts"), FAST_FORWARDED_SOURCE, "utf8");
        return { ok: true, value: [] };
      });
      const slugs = [slug, "admin-flow"];

      const result = await refreshPages({
        authority: "human",
        slugs,
        agent: createFakeAgent({ respond: (prompt) => answerFor(prompt, slugs) }),
        cwd,
        wikiDir,
        git: { ...git, dirtyFiles },
        prepareConcurrency: 1,
      });

      expect(dirtyFiles).toHaveBeenCalledTimes(1);
      const bySlug = new Map(result.pages.map(({ slug: page, result: r }) => [page, r]));
      expect(bySlug.get(slug)).toMatchObject({ status: "updated" });
      expect(bySlug.get("admin-flow")).toMatchObject({ status: "conflict", target: "source" });
      expect(await pageText("admin-flow")).not.toContain(REFRESHED);
    },
    60_000,
  );

  it("never pays a Refresh Agent for a Page none of whose citations changed", async () => {
    await writeFile(
      join(wikiDir, "fresh.mdx"),
      await captureReferenceHashes(pageSource("PAGE_FRESH", "Fresh flow"), cwd),
      "utf8",
    );
    const before = await pageText("fresh");
    const agent = createFakeAgent({ respond: [] });

    const result = await refreshPage({
      authority: "human",
      slug: "fresh",
      agent,
      cwd,
      wikiDir,
      git: onTrunk(),
    });

    expect(result).toMatchObject({ status: "needs-full-repair", attempts: 0 });
    expect(JSON.stringify(result)).toContain("No cited code changed");
    expect(agent.calls).toHaveLength(0);
    expect(await pageText("fresh")).toBe(before);
  }, 60_000);

  it(
    "resolves the anchor only after preparation has bound every source revision",
    async () => {
      const slugs = await writePages(2);
      const before = await Promise.all(slugs.map(pageText));
      // HEAD fast-forwards onto a commit that changes the cited file just
      // after the anchor is read. A run that read the anchor before preparing
      // would prepare from the newer bytes, pass publication's revision check,
      // and stamp an anchor older than the evidence the Agent saw.
      // HEAD is read once when the run's placement opens for preparation and
      // once more for the Run anchor; the move lands with that second read.
      const headMovesAfterAnchor = (): GitPort => {
        const git = onTrunk();
        let reads = 0;
        return {
          ...git,
          async headFullSha(dir) {
            const head = await git.headFullSha(dir);
            reads += 1;
            if (reads === 2) {
              await writeFile(join(cwd, "src", "auth.ts"), FAST_FORWARDED_SOURCE, "utf8");
            }
            return head;
          },
        };
      };
      const agent = createFakeAgent({ respond: (prompt) => answerFor(prompt, slugs) });

      const batch = await refreshPages({
        authority: "human",
        slugs,
        agent,
        cwd,
        wikiDir,
        git: headMovesAfterAnchor(),
      });
      for (const { result: page } of batch.pages) {
        expect(page).toMatchObject({ status: "conflict", target: "source" });
      }
      expect(await Promise.all(slugs.map(pageText))).toEqual(before);

      await writeFile(join(cwd, "src", "auth.ts"), CHANGED_SOURCE, "utf8");
      const single = await refreshPage({
        authority: "human",
        slug: slugs[0],
        agent,
        cwd,
        wikiDir,
        git: headMovesAfterAnchor(),
      });
      expect(single).toMatchObject({ status: "conflict", target: "source" });
      expect(await pageText(slugs[0])).toBe(before[0]);
    },
    60_000,
  );

  it(
    "overlaps groups without ever exceeding the configured width, publishing each as it lands",
    async () => {
      // Seven Pages are groups of 3, 3 and 1: one more group than the width.
      const slugs = await writePages(7);
      let inFlight = 0;
      let peak = 0;
      const pending: Array<() => void> = [];
      const agent = scriptedAgent(async (prompt) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise<void>((release) => pending.push(release));
        inFlight -= 1;
        return { stdout: answerFor(prompt, slugs), stderr: "", code: 0 };
      });
      const commits: number[] = [];
      const commitBatch: CommitWikiBatch = async (dir, mutations) => {
        commits.push(mutations.length);
        return commitWikiBatch(dir, mutations);
      };

      let done = false;
      const running = refreshPages({
        authority: "human",
        slugs,
        agent,
        cwd,
        wikiDir,
        git: onTrunk(),
        groupConcurrency: 2,
        commitBatch,
      }).finally(() => {
        done = true;
      });

      await until(() => pending.length === 2);
      // Give an over-eager pool every chance to start the third group.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(inFlight).toBe(2);
      expect(agent.prompts).toHaveLength(2);

      while (!done) {
        await until(() => done || pending.length > 0);
        pending.splice(0).forEach((release) => release());
      }
      const result = await running;

      expect(peak).toBe(2);
      expect(agent.prompts).toHaveLength(3);
      expect(result.pages.map(({ result: page }) => page.status)).toEqual(
        slugs.map(() => "updated"),
      );
      // One commit per group, not one for the run.
      expect([...commits].sort()).toEqual([1, 3, 3]);
      for (const slug of slugs) expect(await pageText(slug)).toContain(REFRESHED);
    },
    60_000,
  );

  /**
   * Run a batch whose Agent holds every call until the batch stops starting
   * new ones, and return how many it held at that point. Every Page must still
   * land once the calls are released.
   */
  async function heldWidth(
    slugs: string[],
    expected: number,
    groupConcurrency?: number,
  ): Promise<number> {
    let inFlight = 0;
    const pending: Array<() => void> = [];
    const agent = scriptedAgent(async (prompt) => {
      inFlight += 1;
      await new Promise<void>((release) => pending.push(release));
      inFlight -= 1;
      return { stdout: answerFor(prompt, slugs), stderr: "", code: 0 };
    });
    let done = false;
    const running = refreshPages({
      authority: "human",
      slugs,
      agent,
      cwd,
      wikiDir,
      git: onTrunk(),
      ...(groupConcurrency === undefined ? {} : { groupConcurrency }),
    }).finally(() => {
      done = true;
    });

    await until(() => pending.length >= expected);
    // Give an over-eager pool every chance to start one more group.
    await sleep(50);
    const held = inFlight;
    while (!done) {
      await until(() => done || pending.length > 0);
      pending.splice(0).forEach((release) => release());
    }
    const result = await running;
    expect(result.pages.map(({ result: page }) => page.status)).toEqual(
      slugs.map(() => "updated"),
    );
    return held;
  }

  it(
    "defaults below the shared Agent capacity, leaving slots for the other lanes",
    async () => {
      // Twelve Pages are four groups; the capacity of five would admit them all.
      expect(await heldWidth(await writePages(12), 3)).toBe(3);
    },
    60_000,
  );

  it(
    "clamps a requested width strictly below the Agent capacity",
    async () => {
      vi.stubEnv("CODEWIKI_AGENT_CONCURRENCY", "3");
      expect(await heldWidth(await writePages(9), 2, 10)).toBe(2);
    },
    60_000,
  );

  it(
    "reads CODEWIKI_REFRESH_CONCURRENCY when no width is requested",
    async () => {
      vi.stubEnv("CODEWIKI_REFRESH_CONCURRENCY", "2");
      expect(await heldWidth(await writePages(9), 2)).toBe(2);
    },
    60_000,
  );

  it(
    "prefers a requested width over the environment, and never runs fewer than one group",
    async () => {
      vi.stubEnv("CODEWIKI_REFRESH_CONCURRENCY", "4");
      expect(await heldWidth(await writePages(6), 1, 0)).toBe(1);
    },
    60_000,
  );

  it(
    "takes FIFO turns on a capacity of one instead of stalling",
    async () => {
      vi.stubEnv("CODEWIKI_AGENT_CONCURRENCY", "1");
      expect(await heldWidth(await writePages(6), 1)).toBe(1);
    },
    60_000,
  );

  it(
    "keeps earlier groups published when a later group fails",
    async () => {
      const slugs = await writePages(4);
      let publishedBeforeLaterCall = false;
      const agent = scriptedAgent(async (prompt, call) => {
        if (call === 0) {
          return { stdout: answerFor(prompt, slugs), stderr: "", code: 0 };
        }
        publishedBeforeLaterCall = (await pageText("page-1")).includes(REFRESHED);
        return { stdout: "", stderr: "fatal: the Agent crashed", code: 1 };
      });

      const result = await refreshPages({
        authority: "human",
        slugs,
        agent,
        cwd,
        wikiDir,
        git: onTrunk(),
        groupConcurrency: 1,
        transientRetryDelayMs: 1,
      });

      expect(publishedBeforeLaterCall).toBe(true);
      expect(result.pages.map(({ result: page }) => page.status)).toEqual([
        "updated",
        "updated",
        "updated",
        "needs-full-repair",
      ]);
      expect(result.pages[3].result).toMatchObject({
        errors: ["Refresh Agent exited with code 1: fatal: the Agent crashed"],
      });
      for (const slug of slugs.slice(0, 3)) {
        expect(await pageText(slug)).toContain(REFRESHED);
      }
      expect(await pageText("page-4")).not.toContain(REFRESHED);
      // A crash is not a busy provider: no transient retry was spent on it.
      expect(agent.prompts).toHaveLength(2);
    },
    60_000,
  );

  it(
    "fails only the unsettled members of a group whose Agent throws",
    async () => {
      const slugs = await writePages(4);
      const agent = scriptedAgent((prompt, call) => {
        if (call === 0) return { stdout: answerFor(prompt, slugs), stderr: "", code: 0 };
        throw new Error("Agent output exceeded the runaway cap.");
      });

      const result = await refreshPages({
        authority: "human",
        slugs,
        agent,
        cwd,
        wikiDir,
        git: onTrunk(),
        groupConcurrency: 1,
      });

      expect(result.pages.map(({ result: page }) => page.status)).toEqual([
        "updated",
        "updated",
        "updated",
        "needs-full-repair",
      ]);
      expect(JSON.stringify(result.pages[3].result)).toContain("runaway cap");
      expect(await pageText("page-1")).toContain(REFRESHED);
    },
    60_000,
  );

  it(
    "keeps a group's valid siblings when one member's localized retry throws",
    async () => {
      const slugs = await writePages(3);
      const before = await pageText("page-2");
      const agent = scriptedAgent((_prompt, call) => {
        if (call === 0) {
          return {
            stdout: groupedResponse([
              { slug: "page-1", raw: patch },
              { slug: "page-2", raw: "not-json" },
              { slug: "page-3", raw: patch },
            ]),
            stderr: "",
            code: 0,
          };
        }
        throw new Error("Agent output exceeded the runaway cap.");
      });

      const result = await refreshPages({
        authority: "human",
        slugs,
        agent,
        cwd,
        wikiDir,
        git: onTrunk(),
      });

      expect(result.pages.map(({ result: page }) => page.status)).toEqual([
        "updated",
        "needs-full-repair",
        "updated",
      ]);
      expect(result.pages[1].result).toMatchObject({
        attempts: 2,
        errors: ["Agent output exceeded the runaway cap."],
      });
      expect(agent.prompts).toHaveLength(2);
      expect(await pageText("page-1")).toContain(REFRESHED);
      expect(await pageText("page-2")).toBe(before);
      expect(await pageText("page-3")).toContain(REFRESHED);
      expect(result.metrics.fallbackReasons).toEqual({
        "Agent output exceeded the runaway cap.": 1,
      });
    },
    60_000,
  );

  it(
    "loses only the group whose commit finds the wiki lock busy",
    async () => {
      // Groups of 3, 3 and 1; the middle commit is refused as busy.
      const slugs = await writePages(7);
      const before = await Promise.all(slugs.map(pageText));
      const agent = createFakeAgent({
        respond: (prompt) => answerFor(prompt, slugs),
      });
      let commits = 0;
      const commitBatch: CommitWikiBatch = async (dir, mutations) =>
        ++commits === 2
          ? { ok: false, reason: "busy" }
          : commitWikiBatch(dir, mutations);

      const result = await refreshPages({
        authority: "human",
        slugs,
        agent,
        cwd,
        wikiDir,
        git: onTrunk(),
        groupConcurrency: 1,
        commitBatch,
      });

      expect(result.pages.map(({ result: page }) => page.status)).toEqual([
        "updated",
        "updated",
        "updated",
        "busy",
        "busy",
        "busy",
        "updated",
      ]);
      // The group after the busy one still started and published.
      expect(agent.calls).toHaveLength(3);
      expect(commits).toBe(3);
      for (const index of [0, 1, 2, 6]) {
        expect(await pageText(slugs[index])).toContain(REFRESHED);
      }
      for (const index of [3, 4, 5]) {
        expect(await pageText(slugs[index])).toBe(before[index]);
      }
    },
    60_000,
  );

  it(
    "validates proposals without contending for the lock a sibling group's commit holds",
    async () => {
      // Groups [page-1..3] and [page-4] run side by side.
      const slugs = await writePages(4);
      const warn = vi.spyOn(console, "warn");
      const lockBusy = () =>
        warn.mock.calls.some(([message]) => String(message).includes("lock busy"));
      let firstMemberWritten = false;
      let secondAnswered = false;
      const agent = scriptedAgent(async (prompt) => {
        if (!prompt.includes("## page-1\n")) {
          await until(() => firstMemberWritten);
          secondAnswered = true;
        }
        return { stdout: answerFor(prompt, slugs), stderr: "", code: 0 };
      });
      let commits = 0;
      const commitBatch: CommitWikiBatch = async (dir, mutations) => {
        if (++commits > 1) return commitWikiBatch(dir, mutations);
        const [first, ...rest] = mutations;
        return commitWikiBatch(dir, [
          async () => {
            const written = await first();
            firstMemberWritten = true;
            // Hold the lock, with the Routing map stale behind this write,
            // while the other group validates its proposal — long enough for
            // a validation that tried to persist the map to give up waiting.
            await until(() => secondAnswered);
            const deadline = performance.now() + 1_000;
            await until(() => lockBusy() || performance.now() > deadline);
            return written;
          },
          ...rest,
        ]);
      };

      const result = await refreshPages({
        authority: "human",
        slugs,
        agent,
        cwd,
        wikiDir,
        git: onTrunk(),
        groupConcurrency: 2,
        commitBatch,
      });

      expect(lockBusy()).toBe(false);
      expect(result.pages.map(({ result: page }) => page.status)).toEqual(
        slugs.map(() => "updated"),
      );
      for (const slug of slugs) expect(await pageText(slug)).toContain(REFRESHED);
    },
    60_000,
  );

  it(
    "still publishes an accepted group when the run is cancelled, and starts no other",
    async () => {
      const slugs = await writePages(4);
      const controller = new AbortController();
      const agent = createFakeAgent({
        respond: (prompt) => answerFor(prompt, slugs),
      });
      const commitBatch: CommitWikiBatch = async (dir, mutations) => {
        controller.abort();
        return commitWikiBatch(dir, mutations);
      };

      const result = await refreshPages({
        authority: "human",
        slugs,
        agent,
        cwd,
        wikiDir,
        git: onTrunk(),
        groupConcurrency: 1,
        abortSignal: controller.signal,
        commitBatch,
      });

      expect(agent.calls).toHaveLength(1);
      expect(result.pages.map(({ result: page }) => page.status)).toEqual([
        "updated",
        "updated",
        "updated",
        "cancelled",
      ]);
      expect(await pageText("page-1")).toContain(REFRESHED);
      const [report] = await readRunReports(wikiDir);
      expect(report.status).toBe("cancelled");
    },
    60_000,
  );

  it(
    "publishes members accepted before a cancel that lands mid-group",
    async () => {
      // Groups [page-1..3] and [page-4..6]; page-2's section is malformed.
      const slugs = await writePages(6);
      const before = await Promise.all(slugs.map(pageText));
      const controller = new AbortController();
      const agent = scriptedAgent((_prompt, call) => {
        if (call === 0) {
          return {
            stdout: groupedResponse([
              { slug: "page-1", raw: patch },
              { slug: "page-2", raw: "not-json" },
              { slug: "page-3", raw: patch },
            ]),
            stderr: "",
            code: 0,
          };
        }
        // page-2's localized retry: the user cancels while it runs, before
        // the group has decided whether to publish.
        controller.abort();
        return { stdout: "", stderr: "", code: 143 };
      });

      const result = await refreshPages({
        authority: "human",
        slugs,
        agent,
        cwd,
        wikiDir,
        git: onTrunk(),
        groupConcurrency: 1,
        abortSignal: controller.signal,
      });

      expect(agent.prompts).toHaveLength(2);
      expect(result.pages.map(({ result: page }) => page.status)).toEqual([
        "updated",
        "cancelled",
        "updated",
        "cancelled",
        "cancelled",
        "cancelled",
      ]);
      expect(await pageText("page-1")).toContain(REFRESHED);
      expect(await pageText("page-3")).toContain(REFRESHED);
      for (const index of [1, 3, 4, 5]) {
        expect(await pageText(slugs[index])).toBe(before[index]);
      }
    },
    60_000,
  );

  it(
    "retries a transient grouped failure once with the same prompt, then publishes",
    async () => {
      const slugs = await writePages(2);
      const agent = createFakeAgent({
        respond: (prompt, call) =>
          call === 0
            ? { stdout: "API Error: 529 Overloaded", stderr: "", code: 1 }
            : answerFor(prompt, slugs),
      });

      const result = await refreshPages({
        authority: "human",
        slugs,
        agent,
        cwd,
        wikiDir,
        git: onTrunk(),
        transientRetryDelayMs: 1,
      });

      expect(agent.calls).toHaveLength(2);
      expect(agent.calls[1].prompt).toBe(agent.calls[0].prompt);
      expect(result.pages.map(({ result: page }) => page.status)).toEqual([
        "updated",
        "updated",
      ]);
      expect(result.metrics.agentCalls).toBe(2);
      const [report] = await readRunReports(wikiDir);
      expect(report.transientRetries).toBe(1);
      expect(report.groups[0]).toMatchObject({ agentCalls: 2, transientRetries: 1 });
    },
    60_000,
  );

  it("retries a transient single-Page failure once", async () => {
    const [slug] = await writePages(1);
    const agent = createFakeAgent({
      respond: [{ stderr: "API Error: 429 Too Many Requests", code: 1 }, patch],
    });

    const result = await refreshPage({
      authority: "human",
      slug,
      agent,
      cwd,
      wikiDir,
      git: onTrunk(),
      transientRetryDelayMs: 1,
    });

    expect(result).toMatchObject({ status: "updated", attempts: 1 });
    expect(agent.calls).toHaveLength(2);
  }, 60_000);

  it("does not retry a non-transient grouped failure", async () => {
    const slugs = await writePages(2);
    const agent = createFakeAgent({
      respond: [{ stderr: "Error: invalid model selection", code: 1 }],
    });

    const result = await refreshPages({
      authority: "human",
      slugs,
      agent,
      cwd,
      wikiDir,
      git: onTrunk(),
      transientRetryDelayMs: 1,
    });

    expect(agent.calls).toHaveLength(1);
    for (const { result: page } of result.pages) {
      expect(page).toMatchObject({
        status: "needs-full-repair",
        errors: ["Grouped refresh Agent exited with code 1: Error: invalid model selection"],
      });
    }
  });

  it("retries a transient failure at most once, and only after the pause", async () => {
    const slugs = await writePages(2);
    const calledAt: number[] = [];
    const agent = scriptedAgent(() => {
      calledAt.push(performance.now());
      return { stdout: "API Error: 529 Overloaded", stderr: "", code: 1 };
    });

    const result = await refreshPages({
      authority: "human",
      slugs,
      agent,
      cwd,
      wikiDir,
      git: onTrunk(),
      transientRetryDelayMs: 50,
    });

    expect(agent.prompts).toHaveLength(2);
    expect(calledAt[1] - calledAt[0]).toBeGreaterThanOrEqual(45);
    for (const { result: page } of result.pages) {
      expect(page).toMatchObject({
        status: "needs-full-repair",
        errors: ["Grouped refresh Agent exited with code 1: API Error: 529 Overloaded"],
      });
    }
    const [report] = await readRunReports(wikiDir);
    expect(report.transientRetries).toBe(1);
  }, 60_000);

  it(
    "persists a per-phase run report without Page content",
    async () => {
      // Four Pages for the batch, and a fifth still Stale for the single run.
      const slugs = (await writePages(5)).slice(0, 4);
      // An Agent that takes measurable time, so the agent phase cannot round
      // to zero and pass by accident.
      const agent = scriptedAgent(async (prompt) => {
        await sleep(25);
        return { stdout: answerFor(prompt, slugs), stderr: "", code: 0 };
      });

      await refreshPages({
        authority: "human",
        slugs,
        agent,
        cwd,
        wikiDir,
        git: onTrunk(),
        groupConcurrency: 2,
      });
      await refreshPage({
        authority: "human",
        slug: "page-5",
        agent: createFakeAgent({ respond: patch }),
        cwd,
        wikiDir,
        git: onTrunk(),
      });

      const reports = await readRunReports(wikiDir);
      expect(reports.map(({ kind }) => kind)).toEqual(["batch", "page"]);
      const [batch, page] = reports;
      expect(batch).toMatchObject({
        version: 1,
        status: "completed",
        pages: 4,
        groupConcurrency: 2,
        agentCalls: 2,
        outcomes: { updated: 4 },
      });
      // Each phase is wired to real work: the Agent's own time, the members'
      // preparation (tree-sitter parsing is never free), their validation (an
      // MDX compile), and the commit.
      const [firstGroup] = batch.groups;
      expect(firstGroup.phases.agent).toBeGreaterThanOrEqual(20);
      expect(firstGroup.phases.prepare).toBeGreaterThan(0);
      expect(firstGroup.phases.validate).toBeGreaterThan(0);
      expect(firstGroup.phases.publish).toBeGreaterThan(0);
      expect(batch.phases.agent).toBeGreaterThanOrEqual(40);
      expect(batch.phases.publish).toBeGreaterThan(0);
      expect(batch.groups.map(({ index, slugs: members, outcomes }) => ({
        index,
        members,
        outcomes,
      }))).toEqual([
        { index: 0, members: slugs.slice(0, 3), outcomes: { updated: 3 } },
        { index: 1, members: ["page-4"], outcomes: { updated: 1 } },
      ]);
      expect(page).toMatchObject({
        status: "completed",
        pages: 1,
        agentCalls: 1,
        outcomes: { updated: 1 },
      });
      expect(page.groups[0].slugs).toEqual(["page-5"]);
      const raw = JSON.stringify(reports);
      expect(raw).not.toContain("hand-written nuance");
      expect(raw).not.toContain("user.trim()");
    },
    60_000,
  );

  it(
    "times each group's own commit as publish, and its wait behind an earlier commit apart",
    async () => {
      // Groups [page-1..3] and [page-4]; the second answers once the first
      // group's commit has begun, so its commit queues behind that one.
      const slugs = await writePages(4);
      let commitStarted = false;
      const agent = scriptedAgent(async (prompt) => {
        if (!prompt.includes("## page-1\n")) await until(() => commitStarted);
        return { stdout: answerFor(prompt, slugs), stderr: "", code: 0 };
      });
      const commitBatch: CommitWikiBatch = async (dir, mutations) => {
        if (!commitStarted) {
          commitStarted = true;
          await sleep(1_000);
        }
        return commitWikiBatch(dir, mutations);
      };

      await refreshPages({
        authority: "human",
        slugs,
        agent,
        cwd,
        wikiDir,
        git: onTrunk(),
        groupConcurrency: 2,
        commitBatch,
      });

      const [batch] = await readRunReports(wikiDir);
      const [first, second] = batch.groups;
      expect(first.phases.publish).toBeGreaterThanOrEqual(990);
      expect(second.publishQueueMs).toBeGreaterThan(0);
      expect(batch.publishQueueMs).toBeGreaterThan(0);
      // The run commits one group at a time, so summed commit time is real
      // wall time. Counting the queue as publish would charge the slow commit
      // twice and push the sum past the run's own elapsed time.
      expect(batch.phases.publish).toBeLessThanOrEqual(batch.elapsedMs);
    },
    60_000,
  );
});

describe("explicit Revalidation", () => {
  let cwd: string;
  let wikiDir: string;
  let pagePath: string;

  beforeEach(async () => {
    cwd = await scratchDir("page-revalidate-");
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
      git: stampingGit({ cwd, dirtyFiles: [] }).git,
      now: () => new Date("2026-07-24T04:05:00.000Z"),
    });

    expect(result).toMatchObject({
      status: "revalidated",
      verifiedAtSha: STAMP,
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
    expect(after.frontmatter.verified_at_sha).toBe(STAMP);
    expect(after.frontmatter.verified_by).toBe("human");
    expect(after.frontmatter.verified_source_clean).toBe(true);
    expect(
      after.frontmatter.references[0].kind === "symbol" &&
        after.frontmatter.references[0].body_hash,
    ).toMatch(/^[0-9a-f]{16}$/);
  });

  it("refuses to attest at a commit behind the Page's own anchor (Monotone capture)", async () => {
    // Revalidated at the trunk's tip, then asked again from a checkout one
    // commit behind: the new stamp would move the Freshness anchor backward.
    const tip = stampingGit({ cwd, extraCommits: 1 });
    const attested = pageSource().replace(
      "generated_at_sha: old0000",
      `generated_at_sha: old0000\nverified_at_sha: ${tip.stamp}`,
    );
    await writeFile(pagePath, attested, "utf8");

    const result = await revalidatePage({
      slug: "login-flow",
      authority: "human",
      cwd,
      wikiDir,
      git: stampingGit({ cwd, dirtyFiles: [], extraCommits: 1, behind: 1 }).git,
    });

    expect(result).toEqual({
      status: "needs-checkout-remedy",
      slug: "login-flow",
      code: "checkout-behind",
      remedy: "pull",
      values: [tip.stamp],
      readAt: null,
      message: expect.stringContaining("Nothing was written."),
    });
    expect(await readFile(pagePath, "utf8")).toBe(attested);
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
      git: stampingGit({ cwd, dirtyFiles: [] }).git,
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
      git: stampingGit({ cwd, dirtyFiles: [] }).git,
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
    // The routing map is a rebuildable cache: a missing or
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
      git: stampingGit({ cwd, dirtyFiles: [] }).git,
    });

    expect(result).toMatchObject({ status: "revalidated" });
  });

  it("forbids Revalidation under unattended authority and leaves the Page unchanged", async () => {
    const before = await readFile(pagePath, "utf8");
    const listing = (await readdir(wikiDir)).sort();
    const result = await revalidatePage({
      slug: "login-flow",
      authority: "unattended",
      cwd,
      wikiDir,
      // Inputs a human Revalidation accepts (above): the refusal has to be
      // the authority's, taken before the lock or the Page is touched.
      git: stampingGit({ cwd, dirtyFiles: [] }).git,
    });

    expect(result).toEqual({ status: "forbidden" });
    expect(await readFile(pagePath, "utf8")).toBe(before);
    expect((await readdir(wikiDir)).sort()).toEqual(listing);
  });

  it("rejects a non-authoritative spawned revalidation request", async () => {
    const before = await readFile(pagePath, "utf8");
    const result = await revalidatePage({
      slug: "login-flow",
      authority: "spawned" as "human",
      cwd,
      wikiDir,
      git: stampingGit({ cwd, dirtyFiles: [] }).git,
    });

    expect(result).toMatchObject({ status: "forbidden" });
    expect(await readFile(pagePath, "utf8")).toBe(before);
  });
});

describe("refresh authority", () => {
  // A refresh recaptures every Reference on a Page, so until located refresh
  // ships only an attended caller may run one; any caller of these, not only
  // `codewiki sweep`, is held to it before an Agent is paid or a Page read.
  it.each(["unattended", "spawned"])("refuses a %s caller before any work", async (authority) => {
    const agent = createFakeAgent({ respond: [] });
    const opts = {
      agent,
      cwd: "/no/such/source",
      wikiDir: "/no/such/wiki",
      authority: authority as "unattended",
    };

    await expect(refreshPages({ ...opts, slugs: ["login-flow"] })).rejects.toMatchObject({
      outcome: "forbidden",
      message: REFRESH_FORBIDDEN,
    });
    await expect(refreshPage({ ...opts, slug: "login-flow" })).rejects.toMatchObject({
      outcome: "forbidden",
    });
  });
});
