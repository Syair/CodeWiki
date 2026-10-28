/**
 * The Agent's part of a Review (ADR-0070): explain why one candidate may need
 * to change with the diff, and answer a reviewer's follow-up about it.
 *
 * The Agent reads only the session's pinned worktrees, never the person's
 * checkout, and only through read tools:
 * - an API Agent gets the bounded repository tools over the `head` worktree
 *   (ADR-0042), each call traced;
 * - a CLI Agent with an MCP channel gets the Live endpoint's read tools over
 *   the same worktree and the snapshot wiki, by hard allowlist; its rounds
 *   are not visible, so it has no trace;
 * - a CLI Agent with neither runs degraded: CodeWiki's own context only.
 *
 * Nothing it says is taken on trust. Every code location and Page it cites is
 * checked against the snapshot and shown as unverified when it does not hold.
 * "No concrete question yet" is a valid answer, not a failure.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { agentIdentity, type Agent, type AgentToolset, type AgentUsage } from "@/lib/agents/agent";
import { createRepositoryToolExecutor, observeRepositoryToolCall, repositoryToolsFor } from "@/lib/agents/repository-tools";
import { readProjectFile } from "@/lib/drift/read-source";
import { generateValidatedJson, type AgentJsonOutcome } from "@/lib/wiki/agent-json";
import { writeAskMcpConfig } from "@/lib/wiki/ask";
import { extractJson } from "@/lib/wiki/extract";
import { candidateWikiContext, reviewFileDiff, reviewSource, snapshotPages, type ReviewSide } from "./context";
import { describeEvidence } from "./reasons";
import { sessionWork, type ReviewSession } from "./session";
import type { ReviewCandidate } from "./types";

/** One explanation or answer may run this long before it is cancelled. */
export const REVIEW_AGENT_TIMEOUT_MS = 5 * 60_000;
/** Prompt budgets; each cut is said in the prompt. */
const MAX_PROMPT_DIFF_CHARS = 16_000;
const MAX_PROMPT_SOURCE_CHARS = 12_000;
const MAX_PROMPT_PAGE_CHARS = 6_000;
const MAX_FOLLOW_UPS = 6;

const MCP_SERVER_KEY = "codewiki";
/** Live endpoint reads a CLI Agent may call for Review. No writes, no drift or coverage runs. */
const REVIEW_MCP_TOOLS = ["get_source", "get_file_imports", "search_wiki", "get_page", "find_related"] as const;

const SYSTEM_INSTRUCTION =
  "You are CodeWiki's Review agent. A person is reviewing a code change and wants to know whether code the change did not touch should have changed with it. Read the pinned repository only through the provided tools. Never claim a defect you did not read; phrase what you found as a question for the reviewer. Return only the JSON the user prompt specifies.";

/* ------------------------------------------------------------------ */
/* Wire shapes                                                          */
/* ------------------------------------------------------------------ */

const refSchema = z.union([
  z.object({
    path: z.string().min(1),
    side: z.enum(["before", "head"]).default("head"),
    lines: z.tuple([z.number().int(), z.number().int()]),
    note: z.string().min(1),
  }),
  z.object({ page: z.string().min(1), note: z.string().min(1) }),
]);

/** One unknown sent as a bare string is still one unknown (seen in the stage-4 run), not a malformed answer. */
const unknownsSchema = z.union([z.array(z.string()), z.string().transform((one) => [one])]);

const explanationSchema = z.object({
  verdict: z.enum(["concrete-question", "no-question-yet"]),
  question: z.string().nullable(),
  impact: z.string().min(1),
  supporting: z.array(refSchema),
  against: z.array(refSchema),
  unknowns: unknownsSchema,
});

const answerSchema = z.object({
  answer: z.string().min(1),
  evidence: z.array(refSchema),
  unknowns: unknownsSchema,
});

/** A location the Agent cited, after CodeWiki checked it against the snapshot. */
export type ReviewEvidenceRef = (
  | { kind: "code"; side: ReviewSide; path: string; lines: [number, number] }
  | { kind: "page"; slug: string }
) & { note: string; verified: boolean; problem: string | null };

/** Arguments are kept for the reviewer to see, cut here. */
const MAX_TRACE_ARGS_CHARS = 300;

/**
 * One tool call the Agent made, for the reviewer and for evaluation: what it
 * asked, how it ended, whether the answer was complete, and what it read. The
 * revision is the run's (`ReviewAgentRun.revision`): every call reads it.
 */
export type ReviewToolCall = {
  name: string;
  args: string;
  outcome: string;
  /** The tool reported a partial answer: a listing or search past its limit. */
  truncated: boolean;
  items: number | null;
  ms: number;
  read: { path: string; lines: [number, number] }[];
};

export type ReviewAgentRun = {
  agent: { id: string; model: string | null; effort: string | null };
  /** How the Agent reached the repository: see the module comment. */
  channel: "api" | "mcp" | "none";
  /** The commit every tool call read: the snapshot's `head`. */
  revision: string;
  /** Null when the channel cannot observe the Agent's calls. */
  tools: ReviewToolCall[] | null;
  ms: number;
  usage: AgentUsage | null;
};

export type ReviewExplanation = ReviewAgentRun &
  (
    | {
        status: "explained";
        candidate: string;
        verdict: "concrete-question" | "no-question-yet";
        question: string | null;
        impact: string;
        supporting: ReviewEvidenceRef[];
        against: ReviewEvidenceRef[];
        unknowns: string[];
      }
    | { status: "failed"; candidate: string; message: string; cancelled: boolean }
  );

export type ReviewTurn = { question: string; answer: string };

export type ReviewAnswer = ReviewAgentRun &
  (
    | { status: "answered"; candidate: string; question: string; answer: string; evidence: ReviewEvidenceRef[]; unknowns: string[] }
    | { status: "failed"; candidate: string; question: string; message: string; cancelled: boolean }
  );

/* ------------------------------------------------------------------ */
/* Context                                                              */
/* ------------------------------------------------------------------ */

const clip = (text: string, max: number) => (text.length <= max ? { text, cut: false } : { text: text.slice(0, max), cut: true });

/** What CodeWiki itself hands the Agent about one candidate: the same things the workbench shows. */
export async function candidateBrief(session: ReviewSession, candidate: ReviewCandidate): Promise<string> {
  const { snapshot } = session.discovery;
  const out: string[] = [];
  out.push(
    `## Snapshot`,
    `Comparison: ${snapshot.comparison}. before = ${snapshot.before}, head = ${snapshot.head}.`,
    `Wiki: ${snapshot.wiki.kind === "unavailable" ? `unavailable (${snapshot.wiki.reason})` : `${snapshot.wiki.kind} at ${snapshot.wiki.commit}`}. Pages describe the code as it stood then.`,
    "",
    `## Candidate (untouched by the diff)`,
    `\`${candidate.unit.key}\``,
    "Listed because:",
    ...candidate.evidence.map((e) => `- ${describeEvidence(e)}`),
    "",
  );

  const files = [...new Set(candidate.triggers.map((t) => t.split("#")[0]))];
  let budget = MAX_PROMPT_DIFF_CHARS;
  out.push(`## Diff of the changed files that reached it`);
  for (const path of files) {
    const diff = await reviewFileDiff(session, path);
    if (!diff || budget <= 0) {
      out.push(`(${path}: ${diff ? "not shown, prompt budget spent" : "not in the change list"})`);
      continue;
    }
    const { text, cut } = clip(diff.diff, budget);
    budget -= text.length;
    out.push("```diff", text, "```", ...(cut || diff.truncated ? [`(diff of ${path} cut; read the rest with the tools)`] : []));
  }

  const source = await reviewSource(session, "head", {
    path: candidate.unit.path,
    ...(candidate.unit.symbol ? { symbol: candidate.unit.symbol } : {}),
    ...(candidate.unit.lines ? { lines: candidate.unit.lines } : {}),
  });
  out.push("", `## Candidate source at head`);
  if (source.ok) {
    const { text, cut } = clip(source.window.body, MAX_PROMPT_SOURCE_CHARS);
    out.push(`${source.window.path} lines ${source.window.startLine}-${source.window.endLine} of ${source.window.totalLines}:`, "```", text, "```", ...(cut ? ["(source cut)"] : []));
  } else {
    out.push(`(could not read: ${source.message})`);
  }

  const pages = await candidateWikiContext(session, candidate);
  if (pages.length) {
    out.push("", `## Wiki passages (at the snapshot wiki; the code may have moved since)`);
    let pageBudget = MAX_PROMPT_PAGE_CHARS;
    for (const page of pages) {
      if (pageBudget <= 0) break;
      const changed = page.references.filter((r) => r.status.changedByChange).map((r) => r.key);
      const { text } = clip(page.passages.join("\n\n") || page.purpose || "", pageBudget);
      pageBudget -= text.length;
      out.push(`### ${page.title} (\`${page.slug}\`)`, ...(changed.length ? [`Cited code this change changed: ${changed.join(", ")}`] : []), text);
    }
  }
  return out.join("\n");
}

const REF_RULES = [
  'A code reference is {"path": repo-relative, "side": "head" or "before", "lines": [start, end] 1-based inclusive, "note": what those lines show}.',
  'A wiki reference is {"page": slug, "note": what the Page says}. Cite only what you read; CodeWiki checks every reference against the snapshot.',
];

function explainPrompt(brief: string, errors: string[]): string {
  return [
    brief,
    "",
    "## Task",
    "Decide whether the candidate needs to change, or be checked, because of the diff. Read whatever you need with the tools.",
    "Return JSON only, with these keys:",
    '- "verdict": "concrete-question" when you can name one specific thing the reviewer should check, otherwise "no-question-yet". No question yet is a valid answer.',
    '- "question": that one question for the reviewer, or null.',
    '- "impact": how the change could reach this code, in two sentences at most.',
    '- "supporting": references that make a problem likely.',
    '- "against": references that make it unlikely (a guard, an adapter, a test that pins the new contract).',
    '- "unknowns": what you could not establish.',
    ...REF_RULES,
    ...(errors.length ? ["", "Your previous answer was rejected:", ...errors.map((e) => `- ${e}`)] : []),
  ].join("\n");
}

function askPrompt(brief: string, transcript: readonly ReviewTurn[], question: string, errors: string[]): string {
  return [
    brief,
    "",
    ...(transcript.length ? ["## Earlier in this conversation", ...transcript.flatMap((t) => [`Q: ${t.question}`, `A: ${t.answer}`]), ""] : []),
    "## Reviewer's question",
    question,
    "",
    'Answer from what you read. Return JSON only: {"answer": string, "evidence": references, "unknowns": strings}. Say plainly when the code does not settle it.',
    ...REF_RULES,
    ...(errors.length ? ["", "Your previous answer was rejected:", ...errors.map((e) => `- ${e}`)] : []),
  ].join("\n");
}

/* ------------------------------------------------------------------ */
/* Tool channel                                                         */
/* ------------------------------------------------------------------ */

type Channel = { channel: ReviewAgentRun["channel"]; toolset?: AgentToolset; tools: ReviewToolCall[] | null; cleanup(): Promise<void> };

async function openChannel(session: ReviewSession, agent: Agent): Promise<Channel> {
  const { headRoot, wikiDir } = session.open;
  const tools: ReviewToolCall[] = [];
  const executor = createRepositoryToolExecutor(headRoot, undefined, undefined, "symbols");
  const toolset: AgentToolset = {
    definitions: repositoryToolsFor("symbols"),
    systemInstruction: SYSTEM_INSTRUCTION,
    async execute(name, rawArguments) {
      const t = Date.now();
      const content = await executor.execute(name, rawArguments);
      const seen = observeRepositoryToolCall(name, content);
      tools.push({
        name,
        args: rawArguments.slice(0, MAX_TRACE_ARGS_CHARS),
        outcome: seen.outcome,
        truncated: seen.truncated === true,
        items: seen.items ?? null,
        ms: Date.now() - t,
        read: seen.read ?? [],
      });
      return content;
    },
    observe: (name, _raw, content) => observeRepositoryToolCall(name, content),
  };
  if (agent.toolChannel === "api") return { channel: "api", toolset, tools, cleanup: async () => {} };
  if (agent.toolChannel === "mcp") {
    // No snapshot wiki: point the endpoint at an empty directory rather than at today's wiki.
    const empty = wikiDir ? null : await mkdtemp(join(tmpdir(), "codewiki-review-nowiki-"));
    const config = await writeAskMcpConfig({ cwd: headRoot, wikiDir: wikiDir ?? empty! });
    return {
      channel: "mcp",
      toolset: { ...toolset, cli: { mcpConfigPath: config.configPath, allowedTools: REVIEW_MCP_TOOLS.map((n) => `mcp__${MCP_SERVER_KEY}__${n}`) } },
      tools: null,
      cleanup: async () => {
        await config.cleanup();
        if (empty) await rm(empty, { recursive: true, force: true });
      },
    };
  }
  return { channel: "none", tools: null, cleanup: async () => {} };
}

/* ------------------------------------------------------------------ */
/* Verification                                                         */
/* ------------------------------------------------------------------ */

type RawRef = z.infer<typeof refSchema>;

/** References and unknowns shown per list. A longer list is cut and the cut said, not sent back: a thorough answer is not an invalid one. */
const MAX_LISTED = 6;

function capped<T>(items: readonly T[], what: string, notes: string[]): T[] {
  if (items.length > MAX_LISTED) notes.push(`${items.length - MAX_LISTED} more ${what} not shown`);
  return items.slice(0, MAX_LISTED);
}

/** Check each cited location against the snapshot; a failed check is shown, never dropped. */
export async function verifyRefs(session: ReviewSession, refs: readonly RawRef[]): Promise<ReviewEvidenceRef[]> {
  const slugs = new Set((await snapshotPages(session)).map((p) => p.slug));
  return Promise.all(
    refs.map(async (ref): Promise<ReviewEvidenceRef> => {
      if ("page" in ref) {
        const ok = slugs.has(ref.page);
        return { kind: "page", slug: ref.page, note: ref.note, verified: ok, problem: ok ? null : "No such Page at the snapshot wiki" };
      }
      const [start, end] = ref.lines;
      const base = { kind: "code" as const, side: ref.side, path: ref.path, lines: [start, end] as [number, number], note: ref.note };
      const file = await readProjectFile(ref.side === "head" ? session.open.headRoot : session.open.beforeRoot, ref.path);
      if (file.kind !== "ok") return { ...base, verified: false, problem: `No readable file at ${ref.side}` };
      const total = file.text.split(/\r?\n/).length;
      if (start < 1 || end < start || end > total) return { ...base, verified: false, problem: `Lines outside the file (1-${total})` };
      return { ...base, verified: true, problem: null };
    }),
  );
}

/* ------------------------------------------------------------------ */
/* Runs                                                                 */
/* ------------------------------------------------------------------ */

type RunInput = { session: ReviewSession; agent: Agent; candidate: ReviewCandidate; signal?: AbortSignal };

const identity = (agent: Agent) => ({ id: agent.id, model: agent.model, effort: agent.effort });

async function runAgent<S extends object>(
  input: RunInput,
  label: string,
  schema: z.ZodType<S>,
  requiredKey: string,
  prompt: (brief: string, errors: string[]) => string,
  check: (data: S) => string[],
): Promise<{ outcome: AgentJsonOutcome<S>; run: ReviewAgentRun }> {
  const started = Date.now();
  const brief = await candidateBrief(input.session, input.candidate);
  const channel = await openChannel(input.session, input.agent);
  let usage: AgentUsage | null = null;
  try {
    const outcome = await generateValidatedJson<S, S>({
      agent: {
        ...agentIdentity(input.agent),
        // Keep the provider's usage for the cost report; the loop only returns the value.
        invoke: async (p, opts) => {
          const result = await input.agent.invoke(p, opts);
          if (result.usage) usage = result.usage;
          return result;
        },
      },
      label,
      buildPrompt: (errors) => prompt(brief, errors),
      extract: (stdout) => extractJson(stdout, { requiredKey }),
      schema,
      transform: (data) => {
        const errors = check(data);
        return errors.length ? { errors } : { value: data };
      },
      cwd: input.session.open.headRoot,
      repositoryAccess: channel.channel === "none" ? { mode: "none" } : { mode: "full" },
      ...(channel.toolset ? { toolset: channel.toolset } : {}),
      attribution: { stage: "review" },
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const run: ReviewAgentRun = {
      agent: identity(input.agent),
      channel: channel.channel,
      revision: input.session.discovery.snapshot.head,
      tools: channel.tools,
      ms: Date.now() - started,
      usage,
    };
    return { outcome, run };
  } finally {
    await channel.cleanup();
  }
}

/** Explain one candidate. Never throws for an Agent failure; the failure is the result. */
export async function explainCandidate(input: RunInput): Promise<ReviewExplanation> {
  const { outcome, run } = await runAgent(input, "Review", explanationSchema, "verdict", explainPrompt, (data) =>
    data.verdict === "concrete-question" && !data.question?.trim() ? ['"question" must be set when "verdict" is "concrete-question"'] : [],
  );
  if (!outcome.ok) return { ...run, status: "failed", candidate: input.candidate.id, message: outcome.error, cancelled: outcome.cause === "cancelled" };
  const data = outcome.value;
  const notes: string[] = [];
  const supporting = capped(data.supporting, "supporting references", notes);
  const against = capped(data.against, "references against", notes);
  return {
    ...run,
    status: "explained",
    candidate: input.candidate.id,
    verdict: data.verdict,
    question: data.verdict === "concrete-question" ? data.question : null,
    impact: data.impact,
    supporting: await verifyRefs(input.session, supporting),
    against: await verifyRefs(input.session, against),
    unknowns: [...capped(data.unknowns, "unknowns", notes), ...notes],
  };
}

/** Answer a reviewer's follow-up about one candidate, with the earlier turns as context. */
export async function askAboutCandidate(input: RunInput & { question: string; transcript?: readonly ReviewTurn[] }): Promise<ReviewAnswer> {
  const transcript = (input.transcript ?? []).slice(-MAX_FOLLOW_UPS);
  const { outcome, run } = await runAgent(input, "Review follow-up", answerSchema, "answer", (brief, errors) => askPrompt(brief, transcript, input.question, errors), () => []);
  if (!outcome.ok) {
    return { ...run, status: "failed", candidate: input.candidate.id, question: input.question, message: outcome.error, cancelled: outcome.cause === "cancelled" };
  }
  const notes: string[] = [];
  return {
    ...run,
    status: "answered",
    candidate: input.candidate.id,
    question: input.question,
    answer: outcome.value.answer,
    evidence: await verifyRefs(input.session, capped(outcome.value.evidence, "references", notes)),
    unknowns: [...capped(outcome.value.unknowns, "unknowns", notes), ...notes],
  };
}

/* ------------------------------------------------------------------ */
/* Within a session                                                     */
/* ------------------------------------------------------------------ */

type HeldExplanation = { promise: Promise<ReviewExplanation>; controller: AbortController };

const explanationKey = (agent: Agent, candidateId: string) => `explain:${agent.id}/${agent.model ?? ""}/${agent.effort ?? ""}:${candidateId}`;

/**
 * One explanation per (Agent configuration, candidate) per session: a second
 * request joins the first instead of paying again. It runs on the session's
 * own signal, not a request's, so a reader switching candidates does not
 * cancel it; {@link cancelExplanation} and closing the session do. A failed
 * or cancelled run is not kept, so asking again runs again.
 */
export function explainInSession(session: ReviewSession, agent: Agent, candidate: ReviewCandidate): Promise<ReviewExplanation> {
  const key = explanationKey(agent, candidate.id);
  const held = session.memo.get(key) as HeldExplanation | undefined;
  if (held) return held.promise;
  const work = sessionWork(session);
  const controller = new AbortController();
  const signal = AbortSignal.any([work.signal, controller.signal, AbortSignal.timeout(REVIEW_AGENT_TIMEOUT_MS)]);
  const promise = explainCandidate({ session, agent, candidate, signal })
    .then((result) => {
      if (result.status === "failed") session.memo.delete(key);
      return result;
    })
    .finally(work.done);
  session.memo.set(key, { promise, controller });
  return promise;
}

/** Cancel every explanation of one candidate still running in the session. */
export function cancelExplanation(session: ReviewSession, candidateId: string): number {
  let cancelled = 0;
  for (const [key, value] of session.memo) {
    if (!key.startsWith("explain:") || !key.endsWith(`:${candidateId}`)) continue;
    const held = value as HeldExplanation;
    if (!held.controller.signal.aborted) {
      held.controller.abort();
      cancelled++;
    }
  }
  return cancelled;
}
