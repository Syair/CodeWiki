import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";

import { afterEach, describe, expect, it } from "vitest";

import { createFakeAgent } from "@/test/agents";
import { contentHash } from "@/lib/code/hash";
import { candidateWikiContext, citationStatus, reviewFileDiff, reviewSource } from "./context";
import { askAboutCandidate, candidateBrief, explainCandidate } from "./explain";
import { _closeAllReviewSessions, closeReviewSession, createReviewSession, getReviewSession, MAX_REVIEW_SESSIONS, sessionWork, type ReviewSession } from "./session";
import { commits, removeRepos, sessionRepo, SLOW, target } from "./test-repo";

afterEach(async () => {
  await _closeAllReviewSessions();
  await removeRepos();
});

const exists = (path: string) => stat(path).then(() => true, () => false);

async function open(): Promise<ReviewSession> {
  const r = await sessionRepo();
  return createReviewSession(target(r.root), commits(r.before, r.head));
}

const candidate = (session: ReviewSession, key: string) => {
  const found = session.discovery.candidates.find((c) => c.unit.key === key);
  if (!found) throw new Error(`no candidate ${key}`);
  return found;
};

describe("Review sessions", () => {
  it(
    "hold a snapshot until closed, then abort its work and release its worktrees",
    async () => {
      const session = await open();
      expect(await getReviewSession(session.id)).toBe(session);
      const work = sessionWork(session);
      const head = session.open.headRoot;
      expect(await exists(head)).toBe(true);

      expect(await closeReviewSession(session.id)).toBe(true);
      expect(work.signal.aborted).toBe(true);
      expect(await getReviewSession(session.id)).toBeNull();
      expect(await exists(head)).toBe(false);
      expect(await closeReviewSession(session.id)).toBe(false);
    },
    SLOW,
  );

  it(
    "close the least recently used session past the limit",
    async () => {
      const r = await sessionRepo();
      const opened: ReviewSession[] = [];
      for (let i = 0; i <= MAX_REVIEW_SESSIONS; i++) opened.push(await createReviewSession(target(r.root), commits(r.before, r.head)));
      expect(await getReviewSession(opened[0].id)).toBeNull();
      expect(await getReviewSession(opened[MAX_REVIEW_SESSIONS].id)).not.toBeNull();
    },
    SLOW * 2,
  );
});

describe("Review context", () => {
  it(
    "reads source at either side and one file's diff, from the snapshot only",
    async () => {
      const session = await open();
      const at = async (side: "before" | "head") => {
        const read = await reviewSource(session, side, { path: "src/session.ts", symbol: "createSession" });
        return read.ok ? read.window.body : null;
      };
      expect(await at("before")).toContain("expiresAt: 30");
      expect(await at("head")).toContain("expiresAt: 15");

      const diff = await reviewFileDiff(session, "src/session.ts");
      expect(diff?.diff).toMatch(/-\s+return \{ user, expiresAt: 30 \};/);
      expect(diff?.truncated).toBe(false);
      expect(await reviewFileDiff(session, "src/renewal.ts")).toBeNull();
    },
    SLOW,
  );

  it(
    "gives each citation status separately, and says when it cannot",
    async () => {
      const session = await open();
      const before = await reviewSource(session, "before", { path: "src/session.ts", symbol: "createSession" });
      if (!before.ok) throw new Error(before.message);
      const ref = { kind: "symbol" as const, path: "src/session.ts", symbol: "createSession" };

      // Stored at `before`: only this change moved it.
      const current = await citationStatus(session, { ...ref, body_hash: contentHash(before.window.body) });
      expect(current).toEqual({ changedBeforeComparison: false, changedByChange: true, unknown: null });
      // Stored at some older text: both hold at once.
      const behind = await citationStatus(session, { ...ref, body_hash: contentHash("older") });
      expect(behind).toMatchObject({ changedBeforeComparison: true, changedByChange: true });
      // No hash, and an unchanged unit: the change part is still answered.
      const unhashed = await citationStatus(session, { kind: "symbol", path: "src/renewal.ts", symbol: "INTERVAL" });
      expect(unhashed.changedByChange).toBe(false);
      expect(unhashed.unknown).toMatch(/stores no hash/);
      const missing = await citationStatus(session, { kind: "symbol", path: "src/gone.ts", symbol: "x" });
      expect(missing.unknown).toMatch(/does not resolve at before/);
    },
    SLOW,
  );

  it(
    "shows the Page that listed a candidate, with the passage and each Reference's role",
    async () => {
      const session = await open();
      const pages = await candidateWikiContext(session, candidate(session, "src/renewal.ts#INTERVAL"));
      expect(pages.map((p) => [p.slug, p.why])).toEqual([["session-lifecycle", "shared-page"]]);
      const [page] = pages;
      expect(page.passages.join("\n")).toContain("Session lifecycle.");
      const roles = Object.fromEntries(page.references.map((r) => [r.key, [r.role, r.status.changedByChange]]));
      expect(roles["src/renewal.ts#INTERVAL"]).toEqual(["candidate", false]);
      expect(roles["src/session.ts#createSession"]).toEqual(["trigger", true]);
      // Lag is the Page's, on the person's clone; this fixture has no trunk, so it says why it is unknown.
      expect(page.lag.text).toMatch(/\S/);
    },
    SLOW,
  );
});

const explanation = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    verdict: "concrete-question",
    question: "Should the renewal interval shrink with the shorter session?",
    impact: "Sessions now expire at 15, but renewal still waits 25.",
    supporting: [
      { path: "src/renewal.ts", side: "head", lines: [1, 1], note: "INTERVAL is still 25" },
      { page: "session-lifecycle", note: "describes both together" },
    ],
    against: [
      { path: "src/renewal.ts", side: "head", lines: [40, 41], note: "invented" },
      { page: "no-such-page", note: "invented" },
    ],
    unknowns: ["whether 25 was chosen against 30"],
    ...over,
  });

describe("Review explanations", () => {
  it(
    "brief the Agent with the reason, the diff, the source and the Page, then check every reference",
    async () => {
      const session = await open();
      const agent = createFakeAgent({ respond: explanation() });
      const interval = candidate(session, "src/renewal.ts#INTERVAL");
      const result = await explainCandidate({ session, agent, candidate: interval });

      const [{ prompt, opts }] = agent.calls;
      expect(prompt).toContain("`src/renewal.ts#INTERVAL`");
      expect(prompt).toContain('Page "Session lifecycle" describes it together with `src/session.ts#createSession`');
      expect(prompt).toContain("expiresAt: 15");
      expect(prompt).toContain("export const INTERVAL = 25;");
      expect(opts?.cwd).toBe(session.open.headRoot);
      expect(opts?.toolset?.definitions.length).toBeGreaterThan(0);

      if (result.status !== "explained") throw new Error(result.message);
      expect(result.channel).toBe("api");
      expect(result.verdict).toBe("concrete-question");
      expect(result.supporting.map((r) => r.verified)).toEqual([true, true]);
      expect(result.against.map((r) => [r.verified, r.problem])).toEqual([
        [false, "Lines outside the file (1-5)"],
        [false, "No such Page at the snapshot wiki"],
      ]);

      // The toolset reads the pinned head worktree, and the run's trace records the read.
      await opts!.toolset!.execute("read_file", JSON.stringify({ path: "src/renewal.ts" }));
      expect(result.tools).toEqual([expect.objectContaining({ name: "read_file", outcome: "ok", read: [{ path: "src/renewal.ts", lines: [1, 5] }] })]);
    },
    SLOW,
  );

  it(
    "accept no question yet, and send a question-less concrete verdict back once",
    async () => {
      const session = await open();
      const agent = createFakeAgent({ respond: [explanation({ question: null }), explanation({ verdict: "no-question-yet", question: "dropped" })] });
      const result = await explainCandidate({ session, agent, candidate: candidate(session, "src/renewal.ts#INTERVAL") });
      expect(agent.calls[1].prompt).toContain('"question" must be set');
      expect(result).toMatchObject({ status: "explained", verdict: "no-question-yet", question: null });
    },
    SLOW,
  );

  it(
    "cut a long reference list and take a lone unknown, instead of rejecting either answer",
    async () => {
      const session = await open();
      const many = Array.from({ length: 8 }, (_, i) => ({ path: "src/renewal.ts", side: "head", lines: [1, 1], note: `ref ${i}` }));
      const agent = createFakeAgent({ respond: explanation({ against: many }) });
      const result = await explainCandidate({ session, agent, candidate: candidate(session, "src/renewal.ts#INTERVAL") });
      expect(agent.calls).toHaveLength(1);
      if (result.status !== "explained") throw new Error(result.message);
      expect(result.against).toHaveLength(6);
      expect(result.unknowns).toContain("2 more references against not shown");

      const single = createFakeAgent({ respond: explanation({ unknowns: "whether 25 was chosen against 30" }) });
      const one = await explainCandidate({ session, agent: single, candidate: candidate(session, "src/renewal.ts#INTERVAL") });
      expect(one).toMatchObject({ status: "explained", unknowns: ["whether 25 was chosen against 30"] });
    },
    SLOW,
  );

  it("attaches Review to its pinned read-only MCP endpoint without Ask's tool policy", async () => {
    const session = await open();
    let config: unknown = null;
    const agent = createFakeAgent({ toolChannel: "mcp", respond: () => {
      config = JSON.parse(readFileSync(agent.calls[0].opts.toolset!.cli!.mcpConfigPath, "utf8"));
      return explanation();
    } });
    const result = await explainCandidate({ session, agent, candidate: candidate(session, "src/renewal.ts#INTERVAL") });
    expect(result).toMatchObject({ status: "explained", channel: "mcp", tools: null });
    expect(config).toMatchObject({ mcpServers: { codewiki: { env: {
      CODEWIKI_TARGET: session.open.headRoot,
      CODEWIKI_WIKI_DIR: session.open.wikiDir,
      CODEWIKI_MCP_READONLY: "1",
      CODEWIKI_MCP_AUTHORITY: "unattended",
    } } } });
    const cli = agent.calls[0].opts.toolset!.cli!;
    expect(cli.allowedTools).toEqual([
      "mcp__codewiki__get_source", "mcp__codewiki__get_file_imports",
      "mcp__codewiki__search_wiki", "mcp__codewiki__get_page", "mcp__codewiki__find_related",
    ]);
    expect(() => readFileSync(cli.mcpConfigPath)).toThrow(/ENOENT/);
  }, SLOW);

  it(
    "run degraded with no tools when the Agent has no tool channel, and report a cancel as a cancel",
    async () => {
      const session = await open();
      const agent = createFakeAgent({ respond: explanation(), toolChannel: null });
      const controller = new AbortController();
      controller.abort();
      const result = await explainCandidate({ session, agent, candidate: candidate(session, "src/renewal.ts#INTERVAL"), signal: controller.signal });
      expect(result).toMatchObject({ status: "failed", cancelled: true, channel: "none", tools: null });
      expect(agent.calls[0]?.opts?.toolset).toBeUndefined();
      expect(agent.calls[0]?.opts?.repositoryAccess).toEqual({ mode: "none" });
    },
    SLOW,
  );

  it(
    "answer a follow-up with the earlier turns in the prompt",
    async () => {
      const session = await open();
      const agent = createFakeAgent({
        respond: JSON.stringify({ answer: "Renewal runs every 25.", evidence: [{ path: "src/renewal.ts", lines: [1, 1], note: "the constant" }], unknowns: [] }),
      });
      const interval = candidate(session, "src/renewal.ts#INTERVAL");
      const result = await askAboutCandidate({
        session,
        agent,
        candidate: interval,
        question: "How often does renewal run?",
        transcript: [{ question: "Is it related?", answer: "A Page describes both." }],
      });
      expect(agent.calls[0].prompt).toContain("A: A Page describes both.");
      expect(result).toMatchObject({ status: "answered", answer: "Renewal runs every 25.", evidence: [{ kind: "code", side: "head", verified: true }] });
      expect(await candidateBrief(session, interval)).not.toContain("Earlier in this conversation");
    },
    SLOW,
  );
});
