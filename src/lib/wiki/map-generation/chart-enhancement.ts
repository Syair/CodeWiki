/**
 * The State chart enhancement: add the State chart a Feature is waiting for
 * to a Page the wiki already holds.
 *
 * An explicit operation of its own, started by a person for one Page and one
 * pending chart link. It is never a new-Page proposal: Page Planning is
 * additive and must not rewrite a Page that exists, and a rewrite that only
 * exists to carry a chart would replace prose nobody asked to change.
 *
 * Like the Feature map proposal, the run stops at a review and writes
 * nothing. It holds the Page body as it is and as the Agent proposes it, for
 * a diff. Approving it is a Direct authoring update of that one Page
 * (`savePage`), refused if the Page changed since the proposal was built, so
 * every rule of a Page write applies, the State chart gate among them.
 *
 * CodeWiki chooses the chart id, from the pending link's description
 * (`pendingChartId`), and tells the Agent to use it: the id is what a binding
 * looks for on the published Page.
 *
 * The same run updates a chart the Page already holds when its transitions
 * rest on Stale or Broken evidence. A chart's states and transitions belong
 * to its owner Page, so the update is a change to that Page, reviewed and
 * written like an enhancement: the Agent is told which transitions moved and
 * keeps the chart id, every other chart must come back exactly as it was, and
 * the review names what changed by state and transition id. Once the Page is
 * written, every Feature that links or waits for the chart is bound again.
 */

import type { Agent } from "@/lib/agents/agent";
import { CANCELLED_MESSAGE, isCancellation } from "@/lib/agents/cancellation";
import { agentExitMessage, invokeWithTransientRetry } from "@/lib/agents/failure";
import { meteredAgent } from "@/lib/agents/metered";
import { emptyBucket, recordCall, type TokenBucket } from "@/lib/agents/token-usage";
import type { GitPort } from "@/lib/git";
import { createRunStore, type RunContext } from "@/lib/runs/run-store";
import type { RunSnapshot } from "@/lib/runs/run-model";
import { pendingChartId } from "@/lib/wiki/feature-map/brief";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { findFeature } from "@/lib/wiki/feature-map/outline";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import { componentRulesSection } from "@/lib/wiki/generation/authoring-guide";
import {
  bindPublished,
  pageRevision,
  readBindingExpectation,
  type BindingExpectation,
  type BindingOutcome,
} from "@/lib/wiki/map-integrator/binding";
import { savePage, type SavePageOutcome } from "@/lib/wiki/generation/save-page";
import { extractMdx } from "@/lib/wiki/page/extract";
import { joinPage, splitPage } from "@/lib/wiki/page/frontmatter";
import { CODEWIKI_PAGE_COMPLETE } from "@/lib/wiki/page/page-completeness";
import {
  FEATURE_MAP_FORBIDDEN,
  mayWriteFeatureMap,
  type CallerAuthority,
} from "@/lib/wiki/publication/caller-authority";
import { checkAcceptance } from "@/lib/wiki/publication/publication";
import { loadOrBuildRoutingMapReadOnly } from "@/lib/wiki/store/routing-map";
import { loadWikiPages, type LoadedPage } from "@/lib/wiki/store/wiki-pages";
import { checkPageDrift } from "@/lib/drift/check";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import { diffStateChart, sameStateChart, type StateChartDiff } from "@/lib/wiki/page/state-chart-diff";
import { openEvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { chartEvidence, type ChartEvidence } from "@/lib/wiki/reader/chart-evidence";

export type ChartEnhancementStep = "reading" | "writing" | "review";

/**
 * What an enhancement was asked for: one pending chart link of one Feature,
 * added to one Page, or one chart of a Page, updated where its evidence moved.
 */
export type ChartEnhancementTarget =
  | {
      kind: "add";
      pageId: string;
      featureId: string;
      /** The pending link's description: the task the chart shows. */
      description: string;
      /** The id the chart is written under, chosen by CodeWiki. */
      chartId: string;
    }
  | { kind: "update"; pageId: string; chartId: string };

export type ChartEnhancementProposal = {
  slug: string;
  title: string;
  /** The Page body on disk when the proposal was built. */
  before: string;
  /** The body the Agent proposes: `before` with the State chart added or updated. */
  after: string;
  /** What the proposal changes in the chart, by state and transition id. */
  chart: StateChartDiff;
  /** The revision of the Page the proposal was built from: what an approval names. */
  pageRevision: string;
};

type ChartEnhancementDetail = {
  target: ChartEnhancementTarget;
  step: ChartEnhancementStep;
  failedStep?: ChartEnhancementStep;
  usage: TokenBucket;
  proposal: ChartEnhancementProposal | null;
  /** What the binding that follows an approval expects of the wiki: read when the run started. */
  expectation: Required<BindingExpectation> | null;
};

export type ChartEnhancementSnapshot = RunSnapshot<ChartEnhancementDetail>;

/** What a run is asked: add the chart a pending link waits for, or update a chart the Page holds. */
export type ChartEnhancementAsk = { featureId: string; description: string } | { chartId: string };

export type ChartEnhancementInput = {
  cwd: string;
  wikiDir: string;
  agent: Agent;
  authority: CallerAuthority;
  pageId: string;
  git?: GitPort;
  sleep?: (ms: number) => Promise<void>;
} & ChartEnhancementAsk;

function isUpdate(ask: ChartEnhancementAsk): ask is { chartId: string } {
  return "chartId" in ask;
}

export type ChartEnhancementRefusal = {
  ok: false;
  code: "forbidden" | "not-found" | "conflict";
  message: string;
};

type Resolved = { page: LoadedPage & { id: string }; feature: Feature; chartId: string };

/** A chart to update: its model as the Page holds it, and how its evidence reads now. */
type ResolvedUpdate = {
  page: LoadedPage & { id: string };
  chartId: string;
  model: StateChartModel;
  evidence: ChartEvidence;
};

async function chartsOf(source: string) {
  const { readPageStateCharts } = await import("@/lib/wiki/page/compile-core");
  return readPageStateCharts(source);
}

/**
 * The Page and the pending chart link an enhancement names, read from disk.
 * Checked before a run exists and again inside it.
 */
export async function resolveChartEnhancement(input: {
  wikiDir: string;
  authority: CallerAuthority;
  pageId: string;
  featureId: string;
  description: string;
}): Promise<({ ok: true } & Resolved) | ChartEnhancementRefusal> {
  if (!mayWriteFeatureMap(input.authority)) {
    return { ok: false, code: "forbidden", message: FEATURE_MAP_FORBIDDEN };
  }
  const load = await loadFeatureMap(input.wikiDir);
  if (load.status !== "ok") {
    return { ok: false, code: "conflict", message: "This wiki has no Feature map that can be read." };
  }
  const feature = findFeature(load.map, input.featureId as never);
  if (!feature) {
    return { ok: false, code: "not-found", message: `The Feature map holds no Feature ${input.featureId}.` };
  }
  const waiting =
    feature.stateCharts.applicability === "applicable" &&
    feature.stateCharts.links.some((link) => link.state === "pending" && link.description === input.description);
  if (!waiting) {
    return {
      ok: false,
      code: "conflict",
      message: `"${feature.name}" is not waiting for that State chart. It may have been bound or removed since.`,
    };
  }
  const page = (await loadWikiPages(input.wikiDir)).find((candidate) => candidate.id === input.pageId);
  if (!page || page.id === null || page.frontmatter === null || page.body === null) {
    return { ok: false, code: "not-found", message: `The wiki holds no readable Page with the id ${input.pageId}.` };
  }
  const chartId = pendingChartId(input.description);
  const held = await chartsOf(page.source);
  if (held.ok && held.charts.some((chart) => chart.id === chartId)) {
    return {
      ok: false,
      code: "conflict",
      message: `"${page.frontmatter.title}" already holds a State chart "${chartId}". Bind it instead of writing it again.`,
    };
  }
  return { ok: true, page: page as Resolved["page"], feature, chartId };
}

/**
 * The chart an update names, read from disk with its evidence judged now: an
 * update is offered only while a transition of it rests on Stale or Broken
 * evidence. Checked before a run exists and again inside it.
 */
export async function resolveChartUpdate(input: {
  cwd: string;
  wikiDir: string;
  pageId: string;
  chartId: string;
  git?: GitPort;
}): Promise<({ ok: true } & ResolvedUpdate) | ChartEnhancementRefusal> {
  const page = (await loadWikiPages(input.wikiDir)).find((candidate) => candidate.id === input.pageId);
  if (!page || page.id === null || page.frontmatter === null || page.body === null) {
    return { ok: false, code: "not-found", message: `The wiki holds no readable Page with the id ${input.pageId}.` };
  }
  const held = await chartsOf(page.source);
  const model = held.ok ? held.charts.find((chart) => chart.id === input.chartId) : undefined;
  if (!model) {
    return {
      ok: false,
      code: "not-found",
      message: `"${page.frontmatter.title}" holds no State chart "${input.chartId}" that can be read.`,
    };
  }
  const placement = await openEvidencePlacement(
    { cwd: input.cwd, wikiDir: input.wikiDir },
    input.git ? { git: input.git } : {},
  );
  const evidence = chartEvidence(model, await checkPageDrift(page.frontmatter, { cwd: input.cwd, placement }));
  if (evidence.marked.length === 0) {
    return {
      ok: false,
      code: "conflict",
      message: `No transition of the State chart "${input.chartId}" rests on Stale or Broken evidence, so it needs no update.`,
    };
  }
  return { ok: true, page: page as ResolvedUpdate["page"], chartId: input.chartId, model, evidence };
}

function retrySection(errors: readonly string[]): string {
  return errors.length > 0
    ? `\n## Your previous answer was rejected\n\nFix every problem below and answer again in full:\n\n${errors
        .map((error) => `- ${error}`)
        .join("\n")}\n`
    : "";
}

function updatePrompt(input: { resolved: ResolvedUpdate; errors: readonly string[] }): string {
  const { page, chartId, model, evidence } = input.resolved;
  const moved = evidence.marked
    .map((id) => {
      const transition = evidence.transitions[id]!;
      const keys = transition.keys
        .filter((key) => key.status === "stale" || key.status === "broken")
        .map((key) => `\`${key.key}\` reads ${key.status}${key.reason ? `: ${key.reason}` : ""}`)
        .join("; ");
      return `- \`${id}\` (${transition.status}): ${keys}`;
    })
    .join("\n");
  return `You are updating one State chart of an existing page of a CodeWiki wiki. You are in the codebase directory and may read any file in it.

## Your task

The code behind some transitions of the \`<StateChart>\` with the id \`"${chartId}"\` (${model.task}) changed since the page was written. These transitions rest on evidence that moved:

${moved}

Read the source those keys cite and bring the chart back in line with it.

- Keep the chart's \`id\` exactly \`"${chartId}"\`.
- Change a state or a transition only where the source now says something else. Keep the id of every state and transition that still exists. Remove one only when its behaviour is gone; add one only when the source shows it.
- Every transition needs \`evidenceKeys\` that are keys of \`<Citation>\` tags in the page body. Where a Citation no longer shows its transition, fix the Citation in its sentence of prose.
- Change nothing else. Keep the title, every heading, every sentence that is still true, every component and every other State chart the page has, exactly as they are.
- A transition you cannot verify in the source goes in \`unverified\` as a question.

${componentRulesSection()}
${retrySection(input.errors)}
## The page as it is

\`\`\`\`mdx
${page.source}
\`\`\`\`

## Answer

Respond with only the whole page, frontmatter included and unchanged, in one four-backtick \`mdx\` fence, followed on its own line by the exact marker:

${CODEWIKI_PAGE_COMPLETE}`;
}

function enhancementPrompt(input: {
  resolved: Resolved;
  description: string;
  errors: readonly string[];
}): string {
  const { page, feature, chartId } = input.resolved;
  const retry =
    input.errors.length > 0
      ? `\n## Your previous answer was rejected\n\nFix every problem below and answer again in full:\n\n${input.errors
          .map((error) => `- ${error}`)
          .join("\n")}\n`
      : "";
  return `You are adding one State chart to an existing page of a CodeWiki wiki. You are in the codebase directory and may read any file in it.

## Your task

Add a \`<StateChart>\` to the page below that shows this task as its user sees it:

> ${input.description}

It belongs to the Feature **${feature.name}**: ${feature.userGoal} Boundary: ${feature.boundary}

- The chart's \`id\` must be exactly \`"${chartId}"\`. CodeWiki chose it; do not change it.
- Read the source before you write a state or a transition. Every transition needs \`evidenceKeys\` that are keys of \`<Citation>\` tags in the page body. Use the Citations the page has where they show the transition, and add a Citation, in a sentence of prose, where one is missing.
- Change nothing else. Keep the title, every heading, every sentence, every component and every State chart the page already has, exactly as they are. Put the new chart where a reader of the page would look for it, with one short sentence that introduces it.
- A transition you cannot verify in the source goes in \`unverified\` as a question. Do not invent one to make the chart look complete.

${componentRulesSection()}
${retry}
## The page as it is

\`\`\`\`mdx
${page.source}
\`\`\`\`

## Answer

Respond with only the whole page, frontmatter included and unchanged, in one four-backtick \`mdx\` fence, followed on its own line by the exact marker:

${CODEWIKI_PAGE_COMPLETE}`;
}

async function executeEnhancement(
  input: ChartEnhancementInput,
  ctx: RunContext<ChartEnhancementDetail>,
): Promise<void> {
  const enter = (step: ChartEnhancementStep) => ctx.update((snapshot) => void (snapshot.step = step));
  const resolved = isUpdate(input)
    ? await resolveChartUpdate({ ...input, chartId: input.chartId })
    : await resolveChartEnhancement(input);
  if (!resolved.ok) throw new Error(resolved.message);
  const update = "model" in resolved ? resolved : null;
  const priorCharts = await chartsOf(resolved.page.source);
  const split = splitPage(resolved.page.source);
  if (!split) throw new Error(`"${resolved.page.slug}" has frontmatter that does not parse. Repair its format first.`);
  const expectation = await readBindingExpectation(input.wikiDir);
  ctx.update((snapshot) => void (snapshot.expectation = expectation));
  if (ctx.signal.aborted) return;

  enter("writing");
  const agent = meteredAgent(input.agent, (call) => ctx.update((snapshot) => recordCall(snapshot.usage, call)));
  const routingMap = () => loadOrBuildRoutingMapReadOnly(input.wikiDir);
  let errors: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const prompt = update
      ? updatePrompt({ resolved: update, errors })
      : enhancementPrompt({ resolved: resolved as Resolved, description: (input as { description: string }).description, errors });
    const result = await invokeWithTransientRetry(
      () =>
        agent.invoke(prompt, {
          cwd: input.cwd,
          signal: ctx.signal,
          attribution: { stage: "generation", unit: update ? "state-chart-update" : "state-chart-enhancement" },
        }),
      { signal: ctx.signal, ...(input.sleep ? { sleep: input.sleep } : {}) },
    );
    if (isCancellation(result, ctx.signal)) return;
    if (result.code !== 0) throw new Error(agentExitMessage("State chart enhancement agent", result));

    const extracted = extractMdx(result.stdout);
    const answered = extracted.source === null ? null : (splitPage(extracted.source)?.body ?? extracted.source);
    if (answered === null || !extracted.complete) {
      errors = [
        answered === null
          ? "No MDX page could be read from the answer."
          : `The answer did not end with ${CODEWIKI_PAGE_COMPLETE}.`,
      ];
      continue;
    }
    const body = `${answered.trim()}\n`;
    // The Page's own frontmatter, never the answer's: CodeWiki owns it.
    const candidate = joinPage(split.data, body);
    const accepted = await checkAcceptance("direct-update", candidate, {
      cwd: input.cwd,
      ...(input.git ? { git: input.git } : {}),
      map: routingMap,
      prior: resolved.page.source,
    });
    const charts = await chartsOf(candidate);
    const proposed = charts.ok ? charts.charts.find((chart) => chart.id === resolved.chartId) : undefined;
    errors = [
      ...(accepted.ok ? [] : accepted.errors),
      ...(charts.ok && !proposed
        ? [`The page holds no State chart with the id "${resolved.chartId}". ${update ? "Keep" : "Add"} it under exactly that id.`]
        : []),
      // Every other chart is the Page's as it was: only the one asked for may change.
      ...(charts.ok && priorCharts.ok
        ? priorCharts.charts.flatMap((prior) => {
            if (prior.id === resolved.chartId) return [];
            const now = charts.charts.find((chart) => chart.id === prior.id);
            return now && sameStateChart(prior, now)
              ? []
              : [`The State chart "${prior.id}" changed. Keep every other State chart exactly as it was.`];
          })
        : []),
    ];
    if (errors.length > 0 || !proposed) continue;

    ctx.update((snapshot) => {
      snapshot.step = "review";
      snapshot.proposal = {
        slug: resolved.page.slug,
        title: split.frontmatter.title,
        before: split.body,
        after: body,
        chart: diffStateChart(update?.model ?? null, proposed),
        pageRevision: pageRevision(resolved.page.source),
      };
    });
    return;
  }
  if (ctx.signal.aborted) throw new Error(CANCELLED_MESSAGE);
  throw new Error(`The State chart was not accepted after 2 attempts: ${errors.join("; ")}`);
}

const store = createRunStore<ChartEnhancementDetail, ChartEnhancementInput>({
  kind: "state-chart-enhancement",
  initialDetail: (input) => ({
    target: isUpdate(input)
      ? { kind: "update", pageId: input.pageId, chartId: input.chartId }
      : {
          kind: "add",
          pageId: input.pageId,
          featureId: input.featureId,
          description: input.description,
          chartId: pendingChartId(input.description),
        },
    step: "reading",
    usage: emptyBucket(),
    proposal: null,
    expectation: null,
  }),
  execute: executeEnhancement,
  onTerminal: (snapshot) => {
    if (snapshot.phase === "error") snapshot.failedStep = snapshot.step;
  },
  // A proposal waits for its reviewer, as a Feature map proposal does.
  retention: { ttlMs: 24 * 60 * 60_000 },
});

export function startChartEnhancement(
  input: ChartEnhancementInput,
  deps?: Parameters<typeof store.start>[1],
): { ok: boolean; snapshot: ChartEnhancementSnapshot } {
  return store.start(input, deps);
}

export function getChartEnhancement(projectPath: string): ChartEnhancementSnapshot | null {
  return store.get(projectPath);
}

export function cancelChartEnhancement(projectPath: string, runId?: string): ChartEnhancementSnapshot | null {
  return store.cancel(projectPath, runId);
}

/** Test-only cleanup for the process-global store. */
export function clearChartEnhancements(projectPath?: string): void {
  store.clear(projectPath);
}

export type ChartEnhancementApproval =
  | {
      ok: true;
      page: { id: string; slug: string; title: string; url: string };
      target: ChartEnhancementTarget;
      /**
       * How linking the chart to its Features went: the Feature that waited
       * for an added chart, or every Feature that links or waits for an
       * updated one. The Page is updated either way: a binding that was
       * refused leaves the link pending and can be retried by itself.
       */
      bindings: BindingOutcome[];
    }
  | { ok: false; code: "no-proposal" | "invalid" | "busy" | "forbidden" | "conflict"; message: string; errors?: string[] };

function refusalOf(outcome: Exclude<SavePageOutcome, { status: "updated" }>): ChartEnhancementApproval {
  switch (outcome.status) {
    case "invalid":
      return { ok: false, code: "invalid", message: outcome.errors.join(" "), errors: outcome.errors };
    case "busy":
      return { ok: false, code: "busy", message: "The wiki is busy with another write. The Page was not changed. Try again." };
    case "forbidden":
      return { ok: false, code: "forbidden", message: outcome.message };
    case "needs-checkout-remedy":
      return { ok: false, code: "conflict", message: outcome.message };
    default:
      return { ok: false, code: "conflict", message: `The Page was not updated (${outcome.status}).` };
  }
}

/**
 * Write the reviewed enhancement: a Direct authoring update of the one Page,
 * refused if the Page is no longer the one the proposal was built from. A
 * refused write keeps the run, so the reviewer still sees the proposal.
 *
 * Once the update is published the chart is bound: the Page is read again,
 * and the pending link becomes a real one only if the chart is really there.
 */
export async function approveChartEnhancement(input: {
  cwd: string;
  wikiDir: string;
  authority: CallerAuthority;
  runId: string;
  /** The Page revision the reviewer was shown the diff against. */
  seenRevision?: string;
  git?: GitPort;
  now?: () => Date;
}): Promise<ChartEnhancementApproval> {
  const run = store.get(input.cwd);
  if (!run || run.id !== input.runId || run.phase !== "complete" || !run.proposal) {
    return {
      ok: false,
      code: "no-proposal",
      message: "That State chart proposal is no longer there. Nothing was written. Start the enhancement again.",
    };
  }
  const { proposal } = run;
  return store.decide<ChartEnhancementApproval>(input.cwd, input.runId, async () => {
    const page = (await loadWikiPages(input.wikiDir)).find((candidate) => candidate.id === run.target.pageId);
    const split = page ? splitPage(page.source) : null;
    if (
      !page ||
      !split ||
      pageRevision(page.source) !== proposal.pageRevision ||
      (input.seenRevision !== undefined && input.seenRevision !== proposal.pageRevision)
    ) {
      return {
        ok: false,
        code: "conflict",
        message:
          "The Page changed since this State chart was proposed. Nothing was written: start the enhancement again from the Page as it is now.",
      };
    }
    const outcome = await savePage(
      {
        id: run.target.pageId,
        title: split.frontmatter.title,
        type: split.frontmatter.type,
        body: proposal.after,
        capabilities: split.frontmatter.capabilities.map((capability) => ({
          path: capability.path,
          symbol: capability.symbol,
          purpose: capability.purpose,
          status: capability.status,
        })),
        expectedSource: page.source,
      },
      {
        cwd: input.cwd,
        wikiDir: input.wikiDir,
        authority: input.authority,
        ...(input.git ? { git: input.git } : {}),
        ...(input.now ? { now: input.now } : {}),
      },
    );
    if (outcome.status !== "updated") return refusalOf(outcome);
    const { target, expectation } = run;
    const featureIds = target.kind === "add" ? [target.featureId] : await featuresOfChart(input.wikiDir, target);
    const bound = await bindPublished({
      cwd: input.cwd,
      wikiDir: input.wikiDir,
      authority: input.authority,
      expectation: expectation ?? (await readBindingExpectation(input.wikiDir)),
      targets: featureIds.map((featureId) => ({
        featureId,
        slug: outcome.page.slug,
        pageId: outcome.page.id,
        linkPage: false,
      })),
      ...(input.git ? { git: input.git } : {}),
      ...(input.now ? { now: input.now } : {}),
    });
    return { ok: true, page: outcome.page, target, bindings: bound.outcomes };
  });
}

/**
 * The Features an updated chart is bound for again: each that links it, which
 * the binding finds already bound, and each that waits for a chart of its id.
 */
async function featuresOfChart(wikiDir: string, target: { pageId: string; chartId: string }): Promise<string[]> {
  const load = await loadFeatureMap(wikiDir);
  if (load.status !== "ok") return [];
  return load.map.features
    .filter(
      (feature) =>
        feature.stateCharts.applicability === "applicable" &&
        feature.stateCharts.links.some((link) =>
          link.state === "linked"
            ? link.ownerPageId === target.pageId && link.chartId === target.chartId
            : pendingChartId(link.description) === target.chartId,
        ),
    )
    .map((feature) => feature.featureId);
}

/** Drop the proposal a run rests on. The Page is as it was: nothing had written it. */
export function discardChartEnhancement(projectPath: string, runId: string): boolean {
  return store.release(projectPath, runId);
}
