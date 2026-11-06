import { agentExitMessage, invokeWithTransientRetry } from "@/lib/agents/failure";
import { type Agent } from "@/lib/agents/agent";
import { AgentCancelledError, isCancellation } from "@/lib/agents/cancellation";
import { groupedOutput } from "@/lib/agents/output-contract";
import type { GitPort } from "@/lib/git";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import { resolveAnchor, type ResolvedAnchor } from "@/lib/wiki/publication/publication";
import { extractMdx } from "@/lib/wiki/page/extract";
import type { BatchPageState } from "./outline-state";
import { buildPagePrompt, groupedResponseContract, type ExistingPage } from "@/lib/wiki/generation/prompts";
import { loadOrBuildRoutingMapReadOnly } from "@/lib/wiki/store/routing-map";

import { buildGenerationEvidence, type GenerationEvidence } from "@/lib/wiki/generation/generation-evidence";
import { createGenerationTiming } from "@/lib/wiki/generation/generation-timing";

export const MAX_GROUPED_PAGES = 3;

type GenerationGroup = {
  key: string;
  pages: BatchPageState[];
};

function groupKey(page: BatchPageState): string | null {
  const slices = page.evidence?.sourceSliceIds ?? [];
  if (slices.length !== 1) return null;
  return JSON.stringify({
    slice: slices[0],
    parent: page.parent ?? null,
    planningBrief: page.planningBrief ?? null,
  });
}

/** Group only approved Pages from one source slice and compatible generation scope. */
export function planGenerationGroups(pages: readonly BatchPageState[]): {
  groups: GenerationGroup[];
  singles: BatchPageState[];
} {
  const buckets = new Map<string, BatchPageState[]>();
  const singles: BatchPageState[] = [];
  for (const page of pages) {
    const key = groupKey(page);
    if (!key) {
      singles.push(page);
      continue;
    }
    (buckets.get(key) ?? buckets.set(key, []).get(key)!).push(page);
  }
  const groups: GenerationGroup[] = [];
  for (const [key, bucket] of buckets) {
    for (let index = 0; index < bucket.length; index += MAX_GROUPED_PAGES) {
      const chunk = bucket.slice(index, index + MAX_GROUPED_PAGES);
      if (chunk.length >= 2) groups.push({ key, pages: chunk });
      else singles.push(...chunk);
    }
  }
  return { groups, singles };
}

type GroupedPageOutput = {
  pageId: string;
  source: string | null;
  complete: boolean;
  evidence?: GenerationEvidence;
};

export type GroupedGenerationResult = {
  outputs: GroupedPageOutput[];
  timingId?: string;
  /** The one anchor every Page of this group is stamped with (ADR-0047). */
  anchor: ResolvedAnchor;
};

/** The grouped generation response shape, prompt and parser alike. */
const GROUPED_PAGES = groupedOutput("CODEWIKI_PAGE", "id");

export function extractGroupedPageOutputs(
  stdout: string,
  expectedIds: readonly string[],
): GroupedPageOutput[] {
  const sections = GROUPED_PAGES.parse(stdout, expectedIds);
  return expectedIds.map((pageId) => {
    const section = sections.get(pageId);
    if (section === undefined) return { pageId, source: null, complete: false };
    const extracted = extractMdx(section);
    return { pageId, source: extracted.source, complete: extracted.complete };
  });
}

/** One member of a grouped generation call: its Page id, title, and own prompt. */
type GroupedPagePrompt = {
  id: string;
  title: string;
  prompt: string;
};

/**
 * The grouped generation prompt: the response contract that makes each Page
 * independently extractable, then every member's full single-Page instruction.
 */
export function buildGroupedPagePrompt(
  pagePrompts: readonly GroupedPagePrompt[],
): string {
  return groupedResponseContract({
    lead: `Generate ${pagePrompts.length} complete CodeWiki Pages in one response.`,
    manifest: GROUPED_PAGES.manifest(
      pagePrompts.map((page) => ({ id: page.id, title: page.title })),
    ),
    entryQualifier: ", in manifest order",
    entryShape: `   ${GROUPED_PAGES.open("PAGE_ID")}
   \`\`\`mdx
   ...the complete Page...
   \`\`\`
   CODEWIKI_PAGE_COMPLETE
   ${GROUPED_PAGES.close}`,
    rules: ["Never combine documents or place one Page inside another Page's fence."],
    framing:
      "Each Page has its own full authoring instruction below. Follow every instruction except its single-document response framing; the grouped response contract above replaces that framing.",
    sections: pagePrompts.map(
      (page) => `## ${page.id}: ${page.title}\n\n${page.prompt}`,
    ),
  });
}

export async function generatePageGroup(input: {
  pages: readonly BatchPageState[];
  agent: Agent;
  cwd: string;
  wikiDir: string;
  /** Who the group's anchor is minted for (ADR-0059); each Page's write checks its own too. */
  authority: CallerAuthority;
  /** Git seam for the anchor; tests inject a fake. */
  git?: GitPort;
  signal?: AbortSignal;
  onChunk?: (chunk: string) => void;
  parentTimingId?: string;
  /** Pause before the single transient-failure retry; tests shorten it. */
  transientRetryDelayMs?: number;
}): Promise<GroupedGenerationResult> {
  if (input.pages.length < 2 || input.pages.length > MAX_GROUPED_PAGES) {
    throw new Error(`Grouped generation requires 2-${MAX_GROUPED_PAGES} Pages.`);
  }
  const timing = createGenerationTiming({ wikiDir: input.wikiDir, agent: input.agent, kind: "group", parentId: input.parentTimingId,
    onTiming: (event) => input.onChunk?.(`\n[timing: group ${event.stage} ${event.durationMs}ms]\n`) });
  let completed = false;
  try {
    // One anchor for the whole group (ADR-0047): every Page the Agent writes in
    // this single call describes the same commit, so they must all be stamped
    // with the one it actually read — and the Trunk refusal lands before the
    // group's Agent run rather than on each Page afterwards.
    const resolved = await timing.measure("anchor", () =>
      resolveAnchor({
        cwd: input.cwd,
        wikiDir: input.wikiDir,
        git: input.git,
        authority: input.authority,
      }),
    );
    if (!resolved.ok) throw new Error(resolved.errors.join(" "));
    const anchor = resolved.anchor;
    const map = await loadOrBuildRoutingMapReadOnly(input.wikiDir);
    const existingPages: ExistingPage[] = map.pages.map((page) => ({
      title: page.title,
      type: page.type,
      purpose: page.purpose,
    }));
    const evidence = await timing.measure("source-evidence", () => Promise.all(input.pages.map((page) =>
      buildGenerationEvidence({ cwd: input.cwd, signal: input.signal,
        references: process.env.CODEWIKI_GENERATION_EVIDENCE === "0" ? [] : page.candidate_references,
        targetFiles: process.env.CODEWIKI_GENERATION_EVIDENCE === "0" ? [] : page.evidence?.targetFiles,
      }))));
    timing.evidence({ requested: evidence.reduce((n, row) => n + row.requested, 0),
      included: evidence.reduce((n, row) => n + row.included, 0), omitted: evidence.reduce((n, row) => n + row.omitted, 0) });
    const pagePrompts = input.pages.map((page, index) => ({
      id: page.id,
      title: page.title,
      prompt: buildPagePrompt({
        topic: page.topic,
        type: page.type,
        purpose: page.purpose,
        planningBrief: page.planningBrief,
        sourceEvidence: evidence[index].prompt,
        existingPages,
      }),
    }));
    const prompt = buildGroupedPagePrompt(pagePrompts);

    let attempt = 0;
    const result = await invokeWithTransientRetry(
      () => timing.measure("model", () => input.agent.invoke(prompt, {
        onTiming: timing.record,
        cwd: input.cwd,
        signal: input.signal,
        attribution: { stage: "generation" },
        onChunk: input.onChunk,
      }), ++attempt),
      { signal: input.signal, delayMs: input.transientRetryDelayMs },
    );
    if (isCancellation(result, input.signal)) throw new AgentCancelledError();
    if (result.code !== 0) throw new Error(agentExitMessage("Grouped generation agent", result));
    completed = true;
    return {
      outputs: extractGroupedPageOutputs(result.stdout, input.pages.map((page) => page.id))
        .map((output, index) => ({ ...output, evidence: evidence[index] })),
      anchor,
      timingId: timing.id,
    };
  } finally { await timing.finish(input.signal?.aborted ? "cancelled" : completed ? "completed" : "failed"); }
}
