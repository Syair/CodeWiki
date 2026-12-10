import { z } from "zod";
import type { Agent } from "@/lib/agents/agent";
import { generateValidatedJson } from "@/lib/agents/agent-json";
import { AGENTS } from "@/lib/agents/catalog";
import { detect } from "@/lib/agents/detect";
import { resolveAgent, type ResolveAgentInput } from "@/lib/agents/resolve";
import { createRequestLedger, RequestBudgetError } from "@/lib/agents/runtime/request-budget";
import { OperationError } from "@/lib/outcome";
import { MAX_WORKSPACE_MEMBERS } from "@/lib/projects/workspaces";
import { hasMintedIdFormat } from "@/lib/wiki/page/id-format";
import { proseSections } from "@/lib/wiki/search/body-search";
import { askPage, captureCanonicalPageProof, readMemberCorpora, type MemberCorpus } from "./workspace-corpus";
import type {
  WorkspaceAskContext, WorkspaceAskCoverage, WorkspaceAskFailureReason, WorkspaceAskLimits,
  WorkspaceAskPage, WorkspaceAskResponse, WorkspaceAskScope,
} from "./workspace-contract";
import { foldAskWhitespace, workspaceRetrieval } from "./workspace-retrieval";
import { AskScopeChangedError, askPublicText, readAskMembers, readAskScope, sameAskWiki } from "./workspace-scope";

export const DEFAULT_WORKSPACE_ASK_LIMITS: Readonly<WorkspaceAskLimits> = Object.freeze({
  timeoutMs: 90_000,
  scanEntries: 4096,
  scanFiles: 128,
  scanBytes: 8 * 1024 * 1024,
  pageBytes: 64 * 1024,
  toolCalls: 8,
  evidenceChars: 24_000,
  requests: 8,
  inputTokens: 12_000,
  outputTokens: 2048,
});

export const MAX_ASK_QUESTION_CHARS = 2000;
const MAX_REFERENCES = 8;
const MAX_QUOTE_CHARS = 500;
const MAX_TRANSCRIPT_TURNS = 6;

const idSchema = z.string().refine(hasMintedIdFormat);
export const WorkspaceAskScopeSchema = z.strictObject({
  kind: z.literal("workspace"),
  workspaceId: z.string().min(1).max(80),
  projectIds: z.array(idSchema).min(1).max(MAX_WORKSPACE_MEMBERS)
    .transform((ids) => [...new Set(ids)].sort()).optional(),
  authority: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export const WorkspaceAskContextSchema = z.strictObject({
  projectId: idSchema,
  featureId: idSchema.optional(),
  label: z.string().trim().max(160).optional(),
});

const RefSchema = z.strictObject({ projectId: idSchema, pageId: idSchema });
const TranscriptRefSchema = z.object(RefSchema.shape);
const AnswerSchema = z.strictObject({
  answer: z.string().trim().min(1).max(8000),
  pages: z.array(RefSchema).max(MAX_REFERENCES),
  quotes: z.array(RefSchema.extend({ quote: z.string().min(1).max(MAX_QUOTE_CHARS) })).max(MAX_REFERENCES).optional(),
});

const FailureMessages: Record<WorkspaceAskFailureReason, string> = {
  "unsupported-agent": "Workspace Ask requires an API Agent. CLI Agents cannot enforce the Workspace read boundary.",
  "agent-unavailable": "No matching API Agent is configured for Workspace Ask.",
  "agent-failed": "The Agent did not return a usable Workspace answer.",
  cancelled: "Workspace Ask was cancelled.",
  timeout: "Workspace Ask reached its time limit.",
  "budget-exhausted": "Workspace Ask reached its retrieval or Agent request limit.",
  "scope-changed": "Workspace membership or the wiki evidence changed during this turn.",
  "scope-unavailable": "Workspace membership or canonical project links could not be checked.",
  ungrounded: "The answer has no citation whose canonical Page could be verified.",
};

type WorkspaceAskInput = {
  scope: WorkspaceAskScope;
  question: string;
  transcript?: unknown;
  context?: WorkspaceAskContext;
  selection?: Pick<ResolveAgentInput, "agentId" | "model" | "effort">;
  agent?: Agent;
  signal?: AbortSignal;
  /** Server-side tuning and deterministic testing. Clients cannot raise budgets. */
  limits?: Partial<WorkspaceAskLimits>;
};

function transcriptContext(transcript: unknown, corpora: ReturnType<typeof workspaceRetrieval>["byProject"]) {
  if (!Array.isArray(transcript)) return [];
  return transcript.slice(-MAX_TRANSCRIPT_TURNS).flatMap((turn: unknown) => {
    if (!turn || typeof turn !== "object" || !("question" in turn) || typeof turn.question !== "string") return [];
    const refs = "pages" in turn && Array.isArray(turn.pages) ? turn.pages.slice(0, MAX_REFERENCES) : [];
    const pages = refs.flatMap((ref: unknown) => {
      const parsed = TranscriptRefSchema.safeParse(ref);
      if (!parsed.success) return [];
      const { projectId, pageId } = parsed.data;
      return corpora.get(projectId)?.pages.has(pageId) ? [parsed.data] : [];
    });
    // Previous answers can contain prose from a project since removed from the scope.
    return [{ question: askPublicText(turn.question.slice(0, 800), 800), pages }];
  });
}

async function selectAgent(input: WorkspaceAskInput, signal: AbortSignal) {
  const selection = input.selection;
  const detected = await detect("api");
  signal.throwIfAborted();
  const resolved = await resolveAgent({
    ...selection,
    detected,
    policy: { capacityKey: "workspace-ask" },
  });
  signal.throwIfAborted();
  if (resolved.ok) return resolved.agent;
  if (resolved.reason === "unknown-model" || resolved.reason === "unknown-effort") {
    throw new OperationError("bad-request", "The selected model or effort is unavailable for this API Agent.");
  }
  return null;
}

function bindAnswer(
  value: z.infer<typeof AnswerSchema>,
  retrieval: ReturnType<typeof workspaceRetrieval>,
  coverage: WorkspaceAskCoverage,
) {
  const pages: WorkspaceAskPage[] = [];
  const cited = new Map<MemberCorpus, Set<string>>();
  for (const ref of value.pages) {
    const corpus = retrieval.byProject.get(ref.projectId);
    const passages = corpus && retrieval.exposed.get(corpus)?.get(ref.pageId);
    if (!corpus || !passages) {
      coverage.discardedReferences++;
      continue;
    }
    const ids = cited.get(corpus) ?? new Set();
    if (!ids.has(ref.pageId)) pages.push(askPage(corpus, ref.pageId)!);
    ids.add(ref.pageId);
    cited.set(corpus, ids);
  }
  const quotes = (value.quotes ?? []).flatMap(({ projectId, pageId, quote: raw }) => {
    const page = pages.find((page) => page.projectId === projectId && page.pageId === pageId);
    if (!page) {
      coverage.discardedReferences++;
      return [];
    }
    const corpus = retrieval.byProject.get(projectId)!;
    const doc = corpus.pages.get(pageId)!.document;
    const folded = foldAskWhitespace(raw);
    const quote = askPublicText(folded, MAX_QUOTE_CHARS);
    const verified = quote.length > 0 && folded === quote &&
      retrieval.exposed.get(corpus)!.get(pageId)!.some((text) => foldAskWhitespace(text).includes(quote)) &&
      proseSections(doc.blocks).some(({ blocks }) =>
        foldAskWhitespace(blocks.map((block) => block.text).join(" ")).includes(quote),
      );
    return [{ page, quote, verified }];
  });
  return { pages, quotes };
}

function untilAbort<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void run().then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function runWorkspaceAskTurn(input: WorkspaceAskInput): Promise<WorkspaceAskResponse> {
  const scope: WorkspaceAskScope = WorkspaceAskScopeSchema.parse(input.scope);
  const context = input.context && WorkspaceAskContextSchema.parse(input.context);
  const limits = { ...DEFAULT_WORKSPACE_ASK_LIMITS, ...input.limits };
  if (Object.values(limits).some((value) => !Number.isSafeInteger(value) || value < 1)) {
    throw new Error("Workspace Ask limits must be positive integers.");
  }
  const deadline = AbortSignal.timeout(limits.timeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
  const ledger = createRequestLedger(limits);
  const coverage: WorkspaceAskCoverage = {
    members: [], limits, filesAttempted: 0, scanBytesCharged: 0, toolCalls: 0, evidenceChars: 0, requests: 0,
    discardedReferences: 0, partial: false,
  };
  let agent: Agent | null = input.agent ?? null;
  let authority: string | null = null;
  const base = () => {
    coverage.requests = ledger.usage().requests;
    coverage.partial ||= coverage.discardedReferences > 0 || coverage.members.some(
      ({ search, gaps, truncated }) => search === "unavailable" || search === "not-searched" || gaps.length > 0 || truncated,
    );
    return {
      scope,
      authority,
      coverage: structuredClone(coverage),
      agent: agent && { id: agent.id, model: agent.model, effort: agent.effort },
    };
  };
  const fail = (reason: WorkspaceAskFailureReason): WorkspaceAskResponse => {
    coverage.partial = true;
    return { ...base(), status: "failed", reason, message: FailureMessages[reason] };
  };
  const progress: { stage: "scope" | "agent" | "recheck" } = { stage: "scope" };
  try {
    return await untilAbort(signal, async () => {
      const read = await readAskScope(scope, signal);
      const members = read.members;
      coverage.members = members.map(({ info }) => info);
      authority = read.authority;
      // Asked under other members or checkouts than the caller froze, on a
      // first turn as on a follow-up: neither its transcript nor an Agent is
      // used with the scope as it is now.
      if (scope.authority !== undefined && scope.authority !== authority) return fail("scope-changed");
      if ((agent && agent.toolChannel !== "api") ||
          AGENTS.some(({ id, transport }) => id === input.selection?.agentId && transport === "cli")) {
        return fail("unsupported-agent");
      }
      if (!members.some(({ wiki }) => wiki) &&
          members.some(({ info }) => info.gaps.includes("canonical-checkout-unverified"))) {
        return fail("scope-unavailable");
      }
      const corpora = await readMemberCorpora(members, coverage, signal);
      const retrieval = workspaceRetrieval(corpora, coverage, signal);
      const question = askPublicText(input.question.trim().slice(0, MAX_ASK_QUESTION_CHARS), MAX_ASK_QUESTION_CHARS);
      const initial = retrieval.preload(question);
      if (retrieval.exposed.size === 0) {
        if (coverage.members.some(({ matches }) => matches > 0)) return fail("budget-exhausted");
        return { ...base(), status: "insufficient-evidence", message: "The bounded wiki search found no usable passages." };
      }

      progress.stage = "agent";
      agent ??= await selectAgent(input, signal);
      if (agent?.toolChannel !== "api") return fail(agent ? "unsupported-agent" : "agent-unavailable");
      signal.throwIfAborted();
      const prior = transcriptContext(input.transcript, retrieval.byProject);
      const focus = context && {
        projectId: context.projectId, featureId: context.featureId,
        label: context.label && askPublicText(context.label, 160),
      };
      const prompt = [
        "Answer a reader's question from the Workspace wiki passages and tools. Use Page evidence only.",
        "Explain gaps in the evidence. If the evidence does not answer, say so. Never invent links or references.",
        "Return JSON with answer (Markdown), pages (array of {projectId,pageId}), and optional quotes (array of {projectId,pageId,quote}).",
        "Cite only Pages whose text you received. Copy quotes exactly. Return no more than eight references and eight quotes.",
        "Navigation focus and prior questions are context only. Focus does not restrict the selected members.",
        `Navigation focus: ${JSON.stringify(focus ?? null)}`,
        `Prior questions and currently resolvable references: ${JSON.stringify(prior)}`,
        `Member coverage: ${JSON.stringify(coverage.members.map(({ projectId, name, search, gaps, truncated }) =>
          ({ projectId, name, search, gaps, truncated })))}`,
        `Initial wiki evidence: ${initial}`,
        `Question: ${question}`,
      ].join("\n");
      const outcome = await generateValidatedJson({
        agent, label: "Workspace Ask", buildPrompt: (errors) =>
          errors.length ? prompt + "\nReturn JSON matching the response contract." : prompt,
        requiredKey: "answer", schema: AnswerSchema, transform: (value) => ({ value }),
        // The API toolset owns access and never receives a member checkout as its cwd.
        cwd: process.cwd(), repositoryAccess: { mode: "none" }, toolset: retrieval.toolset,
        requestLedger: ledger, signal, attribution: { stage: "ask" },
      });
      signal.throwIfAborted();
      if (!outcome.ok) return fail(outcome.budgetStop ? "budget-exhausted" : "agent-failed");

      const grounded = bindAnswer(outcome.value, retrieval, coverage);
      if (!grounded.pages.length) return fail("ungrounded");
      progress.stage = "recheck";
      const canonical = await captureCanonicalPageProof(retrieval.byProject, grounded.pages, limits, MAX_REFERENCES, signal);
      let changed = canonical.changed;
      // Even an uncited passage may have contributed to the answer. A removed
      // or repointed evidence owner invalidates the whole synthesis.
      const current = new Map(
        (await readAskMembers({ kind: "workspace", workspaceId: scope.workspaceId }, signal, { recheck: true }))
          .map((member) => [member.info.memberId, member]),
      );
      signal.throwIfAborted();
      for (const member of members) {
        const now = current.get(member.info.memberId);
        if (!now || (member.wiki && (!now.wiki || !sameAskWiki(member.wiki, now.wiki)))) {
          member.info.search = "unavailable";
          const reason = now ? "changed" : "removed";
          if (!member.info.gaps.includes(reason)) member.info.gaps.push(reason);
          const corpus = member.wiki && retrieval.byProject.get(member.wiki.projectId);
          if (corpus && retrieval.exposed.has(corpus)) changed = true;
        }
      }
      if (changed) return fail("scope-changed");
      const accepted = await canonical.revalidate();
      signal.throwIfAborted();
      const pages = grounded.pages.filter((page) => accepted.has(page));
      const quotes = grounded.quotes.filter(({ page }) => accepted.has(page));
      coverage.discardedReferences += grounded.pages.length - pages.length + grounded.quotes.length - quotes.length;
      if (!pages.length) return fail("ungrounded");
      const answer = askPublicText(outcome.value.answer, 8000).trim();
      if (!answer) return fail("agent-failed");
      return { ...base(), status: "answered", answer, pages, quotes };
    });
  } catch (error) {
    if (signal.aborted) return fail(deadline.aborted && signal.reason === deadline.reason ? "timeout" : "cancelled");
    if (error instanceof RequestBudgetError) return fail("budget-exhausted");
    if (error instanceof AskScopeChangedError) return fail("scope-changed");
    if (progress.stage === "recheck") return fail("scope-changed");
    if (error instanceof OperationError && (error.outcome === "bad-request" || error.outcome === "not-found")) {
      throw new OperationError(error.outcome, askPublicText(error.message, 240));
    }
    return fail(progress.stage === "scope" ? "scope-unavailable" : "agent-failed");
  }
}
