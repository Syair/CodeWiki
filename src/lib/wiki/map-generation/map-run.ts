/**
 * The Feature map generation run: collect evidence, have an Agent propose,
 * check the proposal, and stop at a review. Nothing here writes the map. The
 * write is a separate step a person takes on the reviewed proposal
 * ({@link approveMapProposal}), through the Map integrator.
 *
 * Two paths start it and share everything below the start:
 *
 * - `bootstrap`: a wiki with no Pages, whether or not it has a map. A map
 *   does not make a wiki an established one.
 * - `discovery`: a wiki that has Pages, started by its user from Discovery.
 *
 * Each refuses the other's wiki, so neither path runs where the other
 * belongs. This Module sits below Planning and cannot call Page Discovery,
 * which refuses a wiki with no Pages, and it creates no Page.
 *
 * A cancelled run changes no map, since no step of it writes one. A failed
 * run names the step that failed (`failedStep`) and is started again from
 * the top: the evidence is cheap to collect and must be current anyway.
 */

import type { Agent } from "@/lib/agents/agent";
import { generateValidatedJson } from "@/lib/agents/agent-json";
import { meteredAgent } from "@/lib/agents/metered";
import { emptyBucket, recordCall, type TokenBucket } from "@/lib/agents/token-usage";
import { hashAnchor } from "@/lib/drift/capture";
import { systemGit, type GitPort } from "@/lib/git";
import { resolveRepositorySourcePath } from "@/lib/repository-path";
import { withoutItems } from "@/lib/wiki/map-integrator/diff";
import { createRunStore, type RunContext } from "@/lib/runs/run-store";
import type { RunSnapshot } from "@/lib/runs/run-model";
import { retainedMatches, type MapReviewChoices } from "./review-choices";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import { NO_FEATURE_MAP, type FeatureMapRevision } from "@/lib/wiki/feature-map/revision";
import {
  integrateFeatureMap,
  previewFeatureMapWrite,
  type CrossMemberHandOverStore,
  type ForeignFeatureCheck,
  type MapWriteResult,
} from "@/lib/wiki/map-integrator/integrate";
import {
  FEATURE_MAP_FORBIDDEN,
  mayWriteFeatureMap,
  type CallerAuthority,
} from "@/lib/wiki/publication/caller-authority";
import { listSlugs } from "@/lib/wiki/store/read";
import { loadWikiPages } from "@/lib/wiki/store/wiki-pages";
import {
  chartKey,
  MapProposalSchema,
  proposalErrors,
  reviewProposal,
  type MapProposal,
  type MapProposalReview,
  type ProposalContext,
} from "./proposal";
import {
  buildMapProposalPrompt,
  type BriefPage,
  type MapBrief,
  type MapRunTrigger,
} from "./prompt";
import type { WorkspaceBrief } from "./workspace-brief";
import { collectMapSourceEvidence } from "./source-evidence";

/** Where a run is. `review` is where it rests: the proposal waits for a person. */
export type MapRunStep = "collecting" | "proposing" | "checking" | "review";

type MapRunDetail = {
  /** What started the run. */
  trigger: MapRunTrigger;
  /** The Workspace whose run started this one; null when it was started on its own. */
  workspace?: string | null;
  /**
   * That Workspace's id: an approval stores the cross-member Hand-overs the
   * proposal adds there, when it holds both projects. Null when started on its own.
   */
  workspaceId?: string | null;
  step: MapRunStep;
  /** The step a failed run stopped in. */
  failedStep?: MapRunStep;
  /** Agent calls and tokens the run spent, validation retry included. */
  usage: TokenBucket;
  /** The revision of the map the proposal was built from. The write names it. */
  baseRevision: FeatureMapRevision | null;
  /** What CodeWiki examined to build the prompt, and the limits of that. */
  collected: { checked: string[]; limits: string[] } | null;
  /** The checked proposal, once the run rests at `review`. */
  proposal: MapProposalReview | null;
};

export type MapRunSnapshot = RunSnapshot<MapRunDetail>;

export type MapRunInput = {
  cwd: string;
  wikiDir: string;
  agent: Agent;
  /** Who the run acts for. The route passes its person's. */
  authority: CallerAuthority;
  trigger: MapRunTrigger;
  /** The other members of the Workspace this run is one member of, as context for the Agent. */
  workspace?: WorkspaceBrief;
  /** The id of that Workspace, where an approval stores the cross-member Hand-overs the proposal adds. */
  workspaceId?: string;
  git?: GitPort;
  /** Injected so a test does not sit out a transient-failure pause. */
  sleep?: (ms: number) => Promise<void>;
};

export type MapRunRefusal = {
  ok: false;
  code: "forbidden" | "wrong-path" | "map-unavailable";
  message: string;
};

/** Why a map that is there cannot be generated over. Never read as "no map". */
function unavailableMessage(read: Awaited<ReturnType<typeof readFeatureMap>>): string | null {
  const { load } = read;
  if (load.status === "ok" || load.status === "missing") return null;
  const why =
    load.status === "corrupt"
      ? "is corrupt"
      : load.status === "unsupported-version"
        ? `is of schema version ${load.found}, and this CodeWiki reads up to ${load.supported}`
        : "could not be read";
  return `${load.path} ${why}. A generation never writes over a Feature map it cannot read: repair or remove the file first.`;
}

/**
 * Whether `trigger` may start on this wiki, checked before a run exists and
 * again inside it. Reads only.
 */
export async function checkMapRunStart(input: {
  wikiDir: string;
  authority: CallerAuthority;
  trigger: MapRunTrigger;
}): Promise<{ ok: true } | MapRunRefusal> {
  if (!mayWriteFeatureMap(input.authority)) {
    return { ok: false, code: "forbidden", message: FEATURE_MAP_FORBIDDEN };
  }
  const pages = (await listSlugs(input.wikiDir)).length;
  if (input.trigger === "bootstrap" && pages > 0) {
    return {
      ok: false,
      code: "wrong-path",
      message:
        "This wiki has Pages, so its Feature map is generated and extended from Discovery, where the Pages are evidence.",
    };
  }
  if (input.trigger === "discovery" && pages === 0) {
    return {
      ok: false,
      code: "wrong-path",
      message:
        "This wiki has no Pages, so its Feature map is generated by the bootstrap step. Discovery runs once the wiki has Pages.",
    };
  }
  const unavailable = unavailableMessage(await readFeatureMap(input.wikiDir));
  return unavailable === null ? { ok: true } : { ok: false, code: "map-unavailable", message: unavailable };
}

/** The Pages of the wiki as the brief carries them, with the charts each holds. */
async function briefPages(wikiDir: string): Promise<BriefPage[]> {
  const pages = await loadWikiPages(wikiDir);
  const out: BriefPage[] = [];
  for (const page of pages) {
    if (page.id === null || page.frontmatter === null) continue;
    let charts: string[] = [];
    if (page.source.includes("StateChart")) {
      const { readPageStateCharts } = await import("@/lib/wiki/page/compile-core");
      const read = await readPageStateCharts(page.source);
      if (read.ok) charts = read.charts.map((chart) => chart.id);
    }
    out.push({
      id: page.id,
      title: page.frontmatter.title,
      type: page.frontmatter.type,
      purpose: page.frontmatter.purpose ?? null,
      files: [...new Set(page.frontmatter.references.map((reference) => reference.path))],
      charts,
    });
  }
  return out;
}

function contextOf(brief: MapBrief): ProposalContext {
  return {
    map: brief.map,
    pageIds: new Set(brief.pages.map((page) => page.id)),
    chartKeys: new Set(brief.pages.flatMap((page) => page.charts.map((chart) => chartKey(page.id, chart)))),
    ...(brief.workspace ? { workspace: brief.workspace } : {}),
  };
}

async function executeMapRun(input: MapRunInput, ctx: RunContext<MapRunDetail>): Promise<void> {
  const git = input.git ?? systemGit;
  const enter = (step: MapRunStep) => ctx.update((snapshot) => void (snapshot.step = step));
  const stopped = () => ctx.signal.aborted;

  // The wiki may have changed between the start request and this point.
  const allowed = await checkMapRunStart(input);
  if (!allowed.ok) throw new Error(allowed.message);

  const collected = await collectMapSourceEvidence({ cwd: input.cwd, git });
  if (!collected.ok) throw new Error(collected.message);
  const read = await readFeatureMap(input.wikiDir);
  const map = read.load.status === "ok" ? read.load.map : null;
  const baseRevision = read.revision ?? NO_FEATURE_MAP;
  const brief: MapBrief = {
    map,
    pages: await briefPages(input.wikiDir),
    ...(input.workspace ? { workspace: input.workspace } : {}),
  };
  const context = contextOf(brief);
  const { checked, limits } = collected.evidence;
  ctx.update((snapshot) => {
    snapshot.baseRevision = baseRevision;
    snapshot.collected = { checked, limits };
  });
  if (stopped()) return;

  enter("proposing");
  const agent = meteredAgent(input.agent, (call) =>
    ctx.update((snapshot) => recordCall(snapshot.usage, call)),
  );
  const outcome = await generateValidatedJson<MapProposal, MapProposal>({
    agent,
    label: "Feature map proposal",
    cwd: input.cwd,
    signal: ctx.signal,
    // No stage owns the map yet; the unit keeps it apart in a cost breakdown.
    attribution: { stage: "other", unit: "feature-map" },
    maxAttempts: 2,
    ...(input.sleep ? { sleep: input.sleep } : {}),
    buildPrompt: (validationErrors) =>
      buildMapProposalPrompt({
        trigger: input.trigger,
        evidence: collected.evidence.text,
        brief,
        validationErrors,
      }),
    requiredKey: "features",
    schema: MapProposalSchema,
    transform: (proposal) => {
      const errors = proposalErrors(proposal, context);
      return errors.length > 0 ? { errors } : { value: proposal };
    },
  });
  if (stopped()) return;
  if (!outcome.ok) throw new Error(outcome.error);

  enter("checking");
  const proposal = await reviewProposal({
    proposal: outcome.value,
    context,
    collected: { checked, limits },
    resolve: async (reference) => {
      try {
        const hashed = await hashAnchor(input.cwd, reference);
        return hashed.kind === "hashed" ? { ok: true } : { ok: false, reason: hashed.error };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
    resolveTransition: async (reference) => {
      try {
        const source = await resolveRepositorySourcePath(input.cwd, reference.path);
        if (!source.ok) return { ok: false, reason: source.error };
        const { path } = source;
        const expectedFingerprint = input.workspace?.sourceFingerprints.get(path);
        if (expectedFingerprint === undefined) {
          return { ok: false, reason: "The transition Reference needs a local file covered by the Workspace scan." };
        }
        const resolved = await hashAnchor(input.cwd, { ...reference, path }, { expectedFingerprint, requireCanonicalPath: true });
        if (resolved.kind !== "hashed") return { ok: false, reason: resolved.error };
        if (!resolved.lineRange) return { ok: false, reason: "The transition Reference needs a local source range." };
        const [start, end] = resolved.lineRange;
        const requests = input.workspace?.requestRanges.get(path);
        if (requests?.some(([first, last]) => start <= last && first <= end)) {
          return { ok: false, reason: "The transition Reference includes an HTTP request. Cite the user-visible transition separately." };
        }
        return { ok: true, path };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
  });
  if (stopped()) return;

  // The write's own checks, run now without writing: a proposal the
  // integrator would refuse is a failed run, not a review that cannot be approved.
  const preview = await previewFeatureMapWrite({
    cwd: input.cwd,
    wikiDir: input.wikiDir,
    authority: input.authority,
    baseRevision,
    draft: proposal.draft,
    // Which Workspace stores a cross-member Hand-over is the approval's to
    // find, against the Workspaces as they are then: a proposal is not failed
    // for it, and the reviewer can still leave out the Feature it is on.
    crossMember: { check: async () => [], write: async () => {} },
    git,
  });
  if (!preview.ok) throw new Error(`The proposal cannot be written. ${preview.message}`);
  if (stopped()) return;

  ctx.update((snapshot) => {
    snapshot.step = "review";
    snapshot.proposal = proposal;
  });
}

/** A proposal waits for its reviewer longer than a finished run waits to be read. */
const PROPOSAL_RETENTION_MS = 24 * 60 * 60_000;

const store = createRunStore<MapRunDetail, MapRunInput>({
  kind: "feature-map-generation",
  initialDetail: (input) => ({
    trigger: input.trigger,
    workspace: input.workspace?.name ?? null,
    workspaceId: input.workspaceId ?? null,
    step: "collecting",
    usage: emptyBucket(),
    baseRevision: null,
    collected: null,
    proposal: null,
  }),
  execute: executeMapRun,
  onTerminal: (snapshot) => {
    if (snapshot.phase === "error") snapshot.failedStep = snapshot.step;
  },
  retention: { ttlMs: PROPOSAL_RETENTION_MS },
});

export function startMapRun(
  input: MapRunInput,
  deps?: Parameters<typeof store.start>[1],
): { ok: boolean; snapshot: MapRunSnapshot } {
  return store.start(input, deps);
}

export function getMapRun(projectPath: string): MapRunSnapshot | null {
  return store.get(projectPath);
}

export function cancelMapRun(projectPath: string, runId?: string): MapRunSnapshot | null {
  return store.cancel(projectPath, runId);
}

/** Test-only cleanup for the process-global store. */
export function clearMapRuns(projectPath?: string): void {
  store.clear(projectPath);
}

export type MapApprovalRefusal = {
  ok: false;
  code: "no-proposal";
  message: string;
};

/**
 * Write the proposal a run rests on, through the Map integrator, against the
 * revision the proposal was built from. `excluded` names the items of the
 * diff the reviewer declined (`withoutItems`): what is written is exactly the
 * rest. `seenRevision` is the map revision the reviewer was shown; an
 * approval of anything else is refused before the integrator is asked.
 *
 * `runId` names the run the reviewer saw, so an approval never lands on a
 * proposal that replaced it. A refused write keeps the run, so the reviewer
 * still sees what was refused; a write that lands releases it.
 */
export async function approveMapProposal(input: Partial<MapReviewChoices> & {
  cwd: string;
  wikiDir: string;
  authority: CallerAuthority;
  runId: string;
  seenRevision?: string;
  /** Checks a hand-over to another project's Feature; the app has one, see `MapWriteInput`. */
  foreignFeatures?: ForeignFeatureCheck;
  /**
   * Where the Hand-overs the proposal adds to other projects' Features are
   * stored, given the Workspace the run was started from (null for none).
   */
  crossMember?: (workspaceId: string | null) => CrossMemberHandOverStore;
  git?: GitPort;
  now?: () => Date;
}): Promise<MapWriteResult | MapApprovalRefusal> {
  const run = store.get(input.cwd);
  if (!run || run.id !== input.runId || run.phase !== "complete" || !run.proposal || !run.baseRevision) {
    return {
      ok: false,
      code: "no-proposal",
      message: "That Feature map proposal is no longer there. Nothing was written. Generate a new one.",
    };
  }
  const stale = (found: string): MapWriteResult => ({
    ok: false,
    code: "revision-conflict",
    expected: run.baseRevision!,
    found,
    message:
      "The Feature map is not the one this proposal was reviewed against. Nothing was written, and " +
      "nothing was merged: generate the proposal again from the map as it is now.",
  });
  if (input.seenRevision !== undefined && input.seenRevision !== run.baseRevision) {
    return stale(input.seenRevision);
  }
  const { baseRevision, proposal } = run;
  return store.decide<MapWriteResult>(input.cwd, input.runId, async () => {
    // Declining an item is judged against the map the draft was built on. A
    // map that moved since is refused here, as the integrator would refuse it.
    const read = await readFeatureMap(input.wikiDir);
    if (read.revision !== baseRevision) return stale(read.revision ?? "unreadable");
    const excluded = new Set(input.excluded);
    if (!input.reviewedSimilar && retainedMatches(proposal.similar, excluded).length > 0) {
      const message = "Review similar Features and confirm which ones to keep before approving.";
      return { ok: false, code: "invalid", message, problems: [message] };
    }
    return integrateFeatureMap({
      cwd: input.cwd,
      wikiDir: input.wikiDir,
      authority: input.authority,
      baseRevision,
      unknownReviews: input.unknownReviews,
      draft: withoutItems(
        proposal.draft,
        read.load.status === "ok" ? read.load.map : null,
        excluded,
      ),
      ...(input.foreignFeatures ? { foreignFeatures: input.foreignFeatures } : {}),
      ...(input.crossMember ? { crossMember: input.crossMember(run.workspaceId ?? null) } : {}),
      ...(input.git ? { git: input.git } : {}),
      ...(input.now ? { now: input.now } : {}),
    });
  });
}

/** Drop the proposal a run rests on. The map is as it was: nothing had written it. */
export function discardMapProposal(projectPath: string, runId: string): boolean {
  return store.release(projectPath, runId);
}
