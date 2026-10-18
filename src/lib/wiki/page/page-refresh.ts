/**
 * Incremental Page refresh and explicit Revalidation (ADR-0039).
 *
 * This is the one deep write seam shared by reader and agent-facing adapters:
 * prepare exact Page/source revisions, let a spawned Agent propose private
 * anchored edits, materialize and validate the complete Page, then re-check
 * both revisions under the global wiki write lock before publishing.
 *
 * That sequence — and the locking and revision binding that make it safe — is all
 * this file holds. Three concerns it used to carry inline now live next door
 * (AUD-013), each pure and testable on its own:
 *
 *   - {@link ./refresh-evidence} — the revisions a refresh is bound to, and the
 *     bounded source evidence the Agent is shown;
 *   - {@link ./refresh-prompt} — what the Agent is asked, single and grouped;
 *   - {@link ./refresh-proposal} — parsing what it answered, and applying it.
 *
 * Where the time goes is recorded per phase by {@link ./refresh-timing}.
 */

import { agentFailureDetail, isTransientAgentFailure, sleepUnlessAborted, TRANSIENT_RETRY_DELAY_MS } from "@/lib/agents/failure";
import { meteredAgent } from "@/lib/agents/metered";
import { type Agent, type AgentInvokeOptions, type AgentResult } from "@/lib/agents/agent";
import { configuredAgentCapacity } from "@/lib/agents/capacity";
import { systemGit, type GitPort } from "@/lib/git";
import { checkPageDrift } from "@/lib/drift/check";
import type { PageDriftReport } from "@/lib/drift/check";
import { splitPage, joinPage, type SplitPage } from "@/lib/drift/frontmatter";
import { openEvidencePlacement, type EvidencePlacement } from "@/lib/wiki/citations/evidence-placement";
import { checkoutRemedy, remedyInstruction } from "@/lib/wiki/citations/placement-summary";
import type { CheckoutRemedyRefusal, MissingEvidenceConfirmation } from "@/lib/wiki/publish/checkout-refusal";
import { checkMonotoneCapture } from "@/lib/wiki/freshness/monotone-capture";
import { readPage } from "./read";
import { withExpandLock } from "@/lib/wiki/runtime/expand-lock";
import { mayRevalidate, type CallerAuthority } from "@/lib/wiki/publish/caller-authority";
import {
  readSourceCleanliness,
  subject,
  uncleanSource,
  type SourceCleanliness,
} from "@/lib/wiki/publish/source-cleanliness";
import {
  prepare,
  preparedAttestation,
  publish as publishPrepared,
  resolveAnchor,
  type AnchorResult,
  type ResolvedAnchor,
} from "@/lib/wiki/publish/publication";
import { scannableBody } from "@/lib/wiki/render/validate";
import { validatePageCompleteness } from "@/lib/wiki/render/page-completeness";
import { checkPageRenderability } from "@/lib/wiki/render/renderability";
import {
  loadOrBuildRoutingMap,
  loadOrBuildRoutingMapReadOnly,
} from "./routing-map";
import {
  commitWikiBatch,
  type CommitWikiBatch,
  type WikiBatchMutation,
} from "@/lib/wiki/publish/batch-commit";
import { validateCrossLinkTargets } from "@/lib/wiki/links/crosslinks";
import { pageUrl } from "./page-url";
import {
  emptyBucket,
  estimateTokens,
  recordCall,
  type TokenBucket,
} from "@/lib/wiki/runtime/token-usage";
import {
  evidenceFor,
  createRefreshEvidenceContext,
  revision,
  sourceSnapshot,
  type RefreshEvidenceContext,
  type PreparedRefresh,
} from "@/lib/wiki/freshness/refresh-evidence";
import {
  buildRefreshPrompt,
  buildRetryPrompt,
  groupedRefreshPrompt,
  refLabel,
  MAX_GROUPED_REFRESH_PAGES,
  type PreparedBatchPage,
} from "@/lib/wiki/freshness/refresh-prompt";
import {
  applyAnchoredEdits,
  extractGroupedRefreshProposals,
  parseProposal,
  type AnchoredEdit,
} from "@/lib/wiki/freshness/refresh-proposal";
import {
  createRefreshTiming,
  type RefreshGroupClock,
  type RefreshRunStatus,
  type RefreshTiming,
} from "@/lib/wiki/freshness/refresh-timing";

// Re-exported: these are part of this seam's published surface, and callers
// (route handlers, the MCP adapter, tests) should not have to know which
// collaborator holds them.
export type { AnchoredEdit } from "@/lib/wiki/freshness/refresh-proposal";
export { extractGroupedRefreshProposals } from "@/lib/wiki/freshness/refresh-proposal";
export { MAX_GROUPED_REFRESH_PAGES } from "@/lib/wiki/freshness/refresh-prompt";

/**
 * The **Run anchor**: the one Trunk commit a refresh run resolved before its
 * first Agent call and stamped on every Page it published (ADR-0047). Carried
 * on the results so a PR body or a commit trailer can name the code commit the
 * wiki change describes without re-reading any Page.
 */
export type RunAnchor = {
  /** The stamp itself, exactly as written to each Page's `generated_at_sha`. */
  sha: string;
  /** The Trunk it was verified on. */
  trunk: string;
  /**
   * The line it was verified on (I2, ADR-0059): the Tracking ref
   * (`origin/main`) when the clone has one, else the local trunk (`main`).
   */
  ref: string;
};

export type RefreshPageResult =
  | {
      status: "updated";
      slug: string;
      url: string;
      attempts: number;
      editsApplied: number;
      summary?: string;
      /** The Run anchor this Page was stamped with. */
      anchor: RunAnchor;
    }
  | {
      status: "revalidation-required";
      slug: string;
      attempts: number;
      summary?: string;
    }
  | {
      status: "needs-full-repair";
      slug: string;
      attempts: number;
      errors: string[];
    }
  | ({
      /**
       * The checkout has to move before this Page can be refreshed (ADR-0059).
       * Refused before any Agent call, in one of two ways: the Page is
       * **Checkout behind**, so its citations were not compared and a refresh
       * could only describe older code (`readAt` null); or Monotone capture
       * (I6) would not let the Run anchor move the Page's evidence backward,
       * judged once the anchor is minted. Publication judges I6 again under
       * its lock, so a clone that changed while the Agent worked is refused
       * there with the same shape.
       */
      status: "needs-checkout-remedy";
      slug: string;
    } & CheckoutRemedyRefusal)
  | {
      /**
       * Refused before any Agent call: a stale Reference's file is not
       * committed and clean at HEAD (dirty, untracked, or git could not say),
       * so no evidence read from it could describe the anchor commit.
       */
      status: "needs-clean-source";
      slug: string;
      /**
       * The stale References' paths that are dirty or untracked; every stale
       * path when git could not list either.
       */
      paths: string[];
      message: string;
    }
  | { status: "conflict"; target: "page" | "source"; message: string }
  | { status: "not-found"; slug: string }
  | { status: "invalid"; errors: string[] }
  | { status: "busy" }
  | { status: "cancelled" };

export type RevalidatePageResult =
  | {
      status: "revalidated";
      slug: string;
      url: string;
      verifiedAtSha: string;
      sourceClean: boolean;
    }
  | { status: "forbidden" }
  /**
   * Monotone capture (I6, ADR-0059) would not let this attestation's stamp
   * move the Page's evidence backward; the checkout has to move first.
   */
  | ({ status: "needs-checkout-remedy"; slug: string } & CheckoutRemedyRefusal)
  | { status: "not-found"; slug: string }
  | { status: "invalid"; errors: string[] }
  | { status: "conflict"; target: "source"; message: string }
  | { status: "busy" };

export type RefreshPageOptions = {
  slug: string;
  agent: Agent;
  cwd: string;
  wikiDir: string;
  /**
   * Who the refresh acts for (ADR-0059). Required, so a new entry point
   * cannot inherit a privileged authority by omission.
   */
  authority: CallerAuthority;
  /**
   * A human's Missing-evidence confirmation (ADR-0059), answering an
   * `evidence-missing` refusal of this Page. Single refresh only: a batch
   * takes none ({@link RefreshPagesOptions}), since no batch surface can
   * send one per Page yet. Judged in the preflight, before the Agent is
   * paid, and again at publication.
   */
  confirmation?: MissingEvidenceConfirmation;
  git?: GitPort;
  now?: () => Date;
  abortSignal?: AbortSignal;
  onAgentChunk?: (chunk: string) => void;
  /** Pause before the single transient-failure retry; tests shorten it. */
  transientRetryDelayMs?: number;
  /**
   * The run's Evidence placement, already opened on the target: a test seam.
   * Production opens one per run, before the first preparation.
   */
  placement?: EvidencePlacement;
  /**
   * A proposal already paid for by a grouped invocation. The revisions bind it
   * to the exact Page and source snapshot the grouped Agent inspected.
   */
  seededProposal?: {
    raw: string;
    pageRevision: string;
    sourceRevision: string;
  };
};

export type RefreshRunMetrics = {
  agentCalls: number;
  inputTokens: number;
  outputTokens: number;
  elapsedMs: number;
  avoidedFullRegenerations: number;
  avoidedFullPageOutputTokens: number;
  outcomes: Record<string, number>;
  fallbackReasons: Record<string, number>;
};

export type RefreshPagesResult = {
  pages: Array<{ slug: string; result: RefreshPageResult }>;
  metrics: RefreshRunMetrics;
  /**
   * The Run anchor every Page this run published was stamped with; null when
   * the anchor was refused and no Page was attempted.
   */
  anchor: RunAnchor | null;
};

export type RefreshPageProgress =
  | { slug: string; status: "queued" | "running" }
  | { slug: string; status: "done"; result: RefreshPageResult };

export type RefreshPagesOptions = Omit<
  RefreshPageOptions,
  "slug" | "seededProposal" | "confirmation"
> & {
  slugs: readonly string[];
  onProgress?: (progress: RefreshPageProgress) => void;
  /** Two-phase Wiki publication seam; injected by operation-count tests. */
  commitBatch?: CommitWikiBatch;
  /** Maximum number of Page snapshots prepared concurrently (clamped 1..32). */
  prepareConcurrency?: number;
  /**
   * Refresh groups adjudicated at once. Clamped to at most one less than the
   * shared Agent capacity when that is at least two; at a capacity of one the
   * lane takes FIFO turns instead — see {@link refreshGroupConcurrency}.
   */
  groupConcurrency?: number;
};

const DEFAULT_PREPARE_CONCURRENCY = 8;
const MAX_PREPARE_CONCURRENCY = 32;

/** Exit code the CLI adapter reports for our own SIGTERM (128 + 15). */
const CANCELLED_EXIT_CODE = 143;

function prepareConcurrency(value: number | undefined, work: number): number {
  if (work === 0) return 0;
  const requested = Number.isFinite(value)
    ? Math.floor(value as number)
    : DEFAULT_PREPARE_CONCURRENCY;
  return Math.min(
    MAX_PREPARE_CONCURRENCY,
    work,
    Math.max(1, requested),
  );
}

/**
 * Refresh groups in flight by default. With the default Agent capacity of 5
 * this leaves two slots — one for foreground generation, one for Scout-ahead —
 * however long a bulk refresh runs.
 */
export const DEFAULT_REFRESH_GROUP_CONCURRENCY = 3;

/**
 * How many refresh groups a batch adjudicates at once: `requested`, else
 * `CODEWIKI_REFRESH_CONCURRENCY`, else {@link DEFAULT_REFRESH_GROUP_CONCURRENCY}.
 *
 * Bulk refresh draws on the same FIFO Agent capacity pool as foreground
 * generation and Scout-ahead (ADR-0036), and a 500-Page run is 167 grouped
 * calls. A lane as wide as the cap would hold every slot for the whole run,
 * so whatever is configured is clamped strictly below the cap and at least one
 * slot always stays with the other lanes. A cap of 1 has nothing below it;
 * the lane then shares the single slot in FIFO turns, because each refresh
 * worker re-queues behind every earlier waiter after each call.
 *
 * A group holds at most one Agent call at a time — its members' localized
 * retries run in turn — so this bounds refresh's in-flight calls, not only its
 * groups.
 */
export function refreshGroupConcurrency(
  requested?: number,
  capacity: number = configuredAgentCapacity(),
): number {
  const configured = Number.parseInt(
    process.env.CODEWIKI_REFRESH_CONCURRENCY ?? "",
    10,
  );
  const wanted =
    requested !== undefined && Number.isFinite(requested)
      ? Math.floor(requested)
      : Number.isFinite(configured) && configured > 0
        ? configured
        : DEFAULT_REFRESH_GROUP_CONCURRENCY;
  return Math.min(Math.max(1, capacity - 1), Math.max(1, wanted));
}

/** Apply an async operation with bounded workers while retaining input order. */
export async function mapBoundedOrdered<T, R>(
  items: readonly T[],
  concurrency: number,
  operation: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const requested = Number.isFinite(concurrency)
    ? Math.floor(concurrency)
    : 1;
  const limit = Math.min(32, items.length, Math.max(1, requested));
  const results = new Array<R>(items.length);
  const errors: Array<{ index: number; error: unknown }> = [];
  let next = 0;
  const workers = Array.from({ length: limit }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await operation(items[index], index);
      } catch (error) {
        errors.push({ index, error });
      }
    }
  });
  await Promise.all(workers);
  const first = errors.sort((left, right) => left.index - right.index)[0];
  if (first) throw first.error;
  return results;
}

export type RevalidatePageOptions = {
  slug: string;
  /** Only human or direct authority may Revalidate (ADR-0039, ADR-0059). */
  authority: CallerAuthority;
  /**
   * A human's Missing-evidence confirmation (ADR-0059), answering an
   * `evidence-missing` refusal of this Revalidation. Publication checks it;
   * only human authority may give one.
   */
  confirmation?: MissingEvidenceConfirmation;
  cwd: string;
  wikiDir: string;
  git?: GitPort;
  now?: () => Date;
};

/**
 * Refuse a Page whose stale References point into a file that is not
 * committed and clean at HEAD ({@link uncleanSource}), before its Agent is
 * paid. Refresh stamps the Run anchor, a commit, and captures hashes from the
 * working tree; the Agent would describe bytes that commit does not hold, and
 * the stamp would vouch for them. ADR-0039 accepts a sha as a stand-in for
 * source evidence only when that source was committed and clean.
 *
 * Only the stale paths matter: a fresh Reference's cited code matches its
 * captured hash, dirty file or not, and the Agent is shown nothing of it.
 * When git cannot list either view, cleanliness cannot be shown and the Page
 * is refused as well: failing open would stamp HEAD on evidence nobody
 * checked, and nothing else in the run reads these listings (the Run anchor
 * needs only HEAD and the Trunk).
 */
function refuseUncleanStaleSource(
  slug: string,
  prepared: PreparedRefresh,
  clean: SourceCleanliness,
): RefreshPageResult | null {
  const unclean = uncleanSource(
    prepared.stale.map((ref) => ref.ref.path),
    clean,
  );
  if (!unclean) return null;
  const outcome = "No Agent was called and nothing was written.";
  if (unclean.kind === "unknown") {
    return {
      status: "needs-clean-source",
      slug,
      paths: unclean.paths,
      message:
        `Git could not list uncommitted or untracked files, so CodeWiki cannot confirm that ` +
        `${subject(unclean.paths, "is", "are")} committed and clean. A refresh stamped with the anchor ` +
        `commit could then describe code that commit does not contain (ADR-0039). ${outcome}`,
    };
  }
  return {
    status: "needs-clean-source",
    slug,
    paths: unclean.paths,
    message:
      `${unclean.why} under a stale citation, so a refresh would describe code the anchor commit ` +
      `does not contain (ADR-0039). Land the change on the Trunk (or stash it), then ` +
      `refresh again. ${outcome}`,
  };
}

/**
 * Apply {@link refuseUncleanStaleSource} to a run's preparations, reading git
 * once and only after every preparation has taken its source snapshot.
 *
 * The order is the guarantee. Read before a snapshot, the listing could call
 * a file clean that was edited before that snapshot read it: the snapshot and
 * the drift check would see the dirty bytes, publication's re-snapshot would
 * still match them, and the Page would be stamped with HEAD. Read after every
 * snapshot, an edit that landed before a snapshot shows up here and is
 * refused, and one that lands after it changes the working tree away from the
 * prepared revision, which publication reports as a conflict.
 */
async function refuseUncleanStaleSources(
  slugs: readonly string[],
  preparations: readonly (PreparedRefresh | RefreshPageResult)[],
  git: GitPort,
  cwd: string,
): Promise<Array<PreparedRefresh | RefreshPageResult>> {
  const needsCheck = preparations.some(
    (prepared) => "rawSource" in prepared && prepared.stale.length > 0,
  );
  if (!needsCheck) return [...preparations];
  const clean = await readSourceCleanliness(git, cwd);
  return preparations.map((prepared, index) =>
    "rawSource" in prepared
      ? (refuseUncleanStaleSource(slugs[index], prepared, clean) ?? prepared)
      : prepared,
  );
}

/**
 * The run's placement: the seam's, else one opened on the target. Opened once
 * per run, before the first preparation, and shared by every Page in it.
 */
function openRunPlacement(
  opts: Pick<RefreshPageOptions, "cwd" | "wikiDir" | "git" | "placement">,
): Promise<EvidencePlacement> {
  if (opts.placement) return Promise.resolve(opts.placement);
  return openEvidencePlacement(
    { cwd: opts.cwd, wikiDir: opts.wikiDir },
    opts.git ? { git: opts.git } : {},
  );
}

/**
 * Refuse a Checkout-behind Page before its Agent is paid (ADR-0059): some
 * Reference was not compared because the Page's evidence is newer than HEAD,
 * so the Agent could only be shown code older than what the Page describes,
 * and the stamp would then claim that older commit for it.
 *
 * The cheap, drift-level refusal: it reads the drift report preparation
 * already paid for, against HEAD as the run's placement saw it before any
 * anchor existed. {@link refuseMonotoneCapture} is the definitive one, judging
 * the stamp the Page would actually take; both refuse with the same
 * {@link CheckoutRemedyRefusal} shape.
 */
function refuseCheckoutBehind(slug: string, report: PageDriftReport): RefreshPageResult | null {
  const held = report.refs.filter((ref) => ref.notCompared?.cause === "checkout-behind").length;
  if (held === 0) return null;
  const remedy = checkoutRemedy(report.placement) ?? "pull";
  const values = [...report.placement.newer];
  // Counted rather than "its citations": a newer Location commit holds back
  // only its own Reference, and the others were compared.
  const total = report.refs.length;
  return {
    status: "needs-checkout-remedy",
    slug,
    remedy,
    code: "checkout-behind",
    values,
    // Only a Missing-evidence confirmation answers a read time, and a newer
    // value is never one to confirm.
    readAt: null,
    message:
      `This Page holds evidence newer than this checkout (${values.join(", ")}), so ` +
      `${held} of its ${total} citation${total === 1 ? "" : "s"} cannot be compared, and a ` +
      `refresh could only describe older code. ` +
      `${remedyInstruction(remedy, report.placement.trunk)} No Agent was called and nothing ` +
      `was written.`,
  };
}

/**
 * Judge a prepared Page against the Run anchor before its Agent is paid
 * (ADR-0059: the batch runs Monotone capture per Page in its preflight, after
 * minting the Run anchor and before that Page's Agent call).
 *
 * {@link refuseCheckoutBehind} compared the Page's evidence with HEAD as the
 * run's placement saw it before preparation. The anchor is minted after, and
 * judging its stamp needs the anchor's own write placement: a HEAD that moved
 * back while the run prepared, or a value absent from a wiki repository's
 * code clone (which the drift report compares rather than holds back), shows
 * up only here. Publication judges the same prior under its lock again; this
 * spends no Agent on a Page that judgement would refuse.
 *
 * A single refresh's Missing-evidence confirmation is judged here too, so a
 * confirmation that would not hold is refused before the Agent is paid.
 *
 * A git that could not place a value, a Page on disk with no readable
 * frontmatter, or a confirmation this caller may not give or that does not
 * apply, is `invalid`, as the run's anchor refusals are.
 */
async function refuseMonotoneCapture(
  slug: string,
  prepared: PreparedRefresh,
  anchored: { anchor: ResolvedAnchor; placement: EvidencePlacement },
  opts: Pick<RefreshPageOptions, "authority" | "now" | "git" | "confirmation">,
): Promise<RefreshPageResult | null> {
  const now = opts.now;
  const monotone = await checkMonotoneCapture({
    prior: prepared.rawSource,
    stamp: anchored.anchor.full,
    placement: anchored.placement,
    authority: opts.authority,
    ...(opts.git ? { git: opts.git } : {}),
    ...(opts.confirmation ? { confirmation: opts.confirmation } : {}),
    ...(now ? { now: () => now().getTime() } : {}),
  });
  if (monotone.ok) return null;
  const { refusal } = monotone;
  if (
    refusal.code === "invalid" ||
    refusal.code === "anchor-unavailable" ||
    refusal.code === "forbidden"
  ) {
    return { status: "invalid", errors: [refusal.message] };
  }
  return { status: "needs-checkout-remedy", slug, ...refusal };
}

async function prepareRefresh(
  opts: Pick<RefreshPageOptions, "slug" | "cwd" | "wikiDir" | "git"> & {
    placement: EvidencePlacement;
  },
  context?: RefreshEvidenceContext,
): Promise<PreparedRefresh | RefreshPageResult> {
  const raw = await readPage(opts.slug, opts.wikiDir);
  if (!raw) return { status: "not-found", slug: opts.slug };
  const page = splitPage(raw.source);
  if (!page) {
    return {
      status: "invalid",
      errors: [`Page "${opts.slug}" has invalid frontmatter.`],
    };
  }
  const source = await sourceSnapshot(page.frontmatter, opts.cwd, context);
  // Reads `report.refs`, never `report.state` — refresh decides per citation,
  // so the Role-derived coarse policy (COD-167) does not reach this path.
  const report = await checkPageDrift(
    page.frontmatter,
    { cwd: opts.cwd, placement: opts.placement },
    {
      git: opts.git,
      files: context?.files,
      resolver: context?.resolver,
    },
  );
  // Ahead of the snapshot's own refusal as well: a file the newer commit added
  // is simply missing from this checkout, and "needs full repair" would send
  // the reader to regenerate a Page that only needs a pull.
  const behind = refuseCheckoutBehind(opts.slug, report);
  if (behind) return behind;
  if ("errors" in source) {
    return {
      status: "needs-full-repair",
      slug: opts.slug,
      attempts: 0,
      errors: source.errors,
    };
  }
  const stale = report.refs.filter((ref) => ref.status !== "fresh");
  if (stale.some((ref) => ref.status === "broken" || ref.status === "unknown")) {
    return {
      status: "needs-full-repair",
      slug: opts.slug,
      attempts: 0,
      errors: stale.map(
        (ref) => `${refLabel(ref.ref)}${ref.reason}`,
      ),
    };
  }
  if (stale.length === 0) {
    // A Refresh Agent is shown only the citations whose code changed, and
    // none did: it would be paid to read no evidence and could only answer
    // "unchanged" (ADR-0041's Fresh, high-Lag row).
    return {
      status: "needs-full-repair",
      slug: opts.slug,
      attempts: 0,
      errors: [
        "No cited code changed since this Page's anchor, so a Refresh has no changed " +
          "evidence to edit from. Revalidate the Page if it is still complete, or " +
          "regenerate it to pick up material a Refresh cannot see.",
      ],
    };
  }
  return {
    rawSource: raw.source,
    page,
    pageRevision: revision(raw.source),
    source,
    stale,
    evidence: await evidenceFor(stale, source, context?.resolver),
  };
}

function componentContract(body: string, name: "Citation" | "CrossLink"): string[] {
  const pattern = new RegExp(`<${name}\\b[\\s\\S]*?\\/>`, "g");
  return [...scannableBody(body).matchAll(pattern)].map(
    (match) => match[0],
  );
}

async function validateCandidate(
  original: SplitPage,
  body: string,
  wikiDir: string,
  opts: { persistMap?: boolean } = {},
): Promise<{ source: string } | { errors: string[] }> {
  const errors: string[] = [];
  if (
    JSON.stringify(componentContract(original.body, "Citation")) !==
    JSON.stringify(componentContract(body, "Citation"))
  ) {
    errors.push(
      "Localized refresh changed the Page Citation contract; use explicit full repair.",
    );
  }
  if (
    JSON.stringify(componentContract(original.body, "CrossLink")) !==
    JSON.stringify(componentContract(body, "CrossLink"))
  ) {
    errors.push(
      "Localized refresh changed the Page CrossLink contract; use explicit full repair.",
    );
  }
  const source = joinPage(original.data, body);
  const renderability = await checkPageRenderability(source);
  if (!renderability.ok) errors.push(...renderability.errors);
  const completeness = validatePageCompleteness(source);
  if (!completeness.ok) errors.push(...completeness.errors);
  // Load-or-build (COD-47): a missing or version-stale `index.json` is a cold
  // cache, not an empty wiki. Reading it as nullable here would fail every
  // authored CrossLink on a Page this seam never touched.
  //
  // Only a caller already holding the wiki write lock may persist the rebuild.
  // Adjudication runs outside it, while a sibling group's commit can be midway
  // through its members — the map is stale by design until that commit's own
  // rebuild — so persisting from there would wait out the lock and then write
  // `index.json` unlocked. An in-memory build answers the same question.
  const map =
    opts.persistMap === false
      ? await loadOrBuildRoutingMapReadOnly(wikiDir)
      : await loadOrBuildRoutingMap(wikiDir);
  errors.push(
    ...validateCrossLinkTargets(source, map, [original.frontmatter.title]),
  );
  return errors.length > 0 ? { errors } : { source };
}

/**
 * One Agent call under generation's transient rule (ADR-0007): a failure whose
 * own text names a busy provider or a broken transport gets exactly one more
 * attempt after a pause; anything else is final, so a crashed Agent still ends
 * in needs-full-repair. An abort while the call was still queued for capacity
 * reads as the cancel exit code, so a cancelled run maps the same way whether
 * or not its call had started.
 */
async function invokeWithTransientRetry(
  agent: Agent,
  prompt: string,
  options: AgentInvokeOptions,
  retry: { delayMs?: number; clock: RefreshGroupClock },
): Promise<AgentResult> {
  const cancelled: AgentResult = { stdout: "", stderr: "", code: CANCELLED_EXIT_CODE };
  const invokeOnce = async (): Promise<AgentResult> => {
    try {
      return await agent.invoke(prompt, options);
    } catch (error) {
      if (options.signal?.aborted) return cancelled;
      throw error;
    }
  };
  const first = await invokeOnce();
  if (options.signal?.aborted || !isTransientAgentFailure(first)) return first;
  retry.clock.transientRetry();
  await retry.clock.measure("agent", () =>
    sleepUnlessAborted(retry.delayMs ?? TRANSIENT_RETRY_DELAY_MS, options.signal),
  );
  if (options.signal?.aborted) return cancelled;
  return invokeOnce();
}

/** The reason a non-zero exit is reported, from whichever stream carried it. */
function agentExitReason(label: string, result: AgentResult): string {
  return (
    agentFailureDetail(result) ??
    `${label} exited with non-zero code ${String(result.code)}.`
  );
}

async function invokeProposal(
  opts: RefreshPageOptions,
  prompt: string,
  attempt: number,
  clock: RefreshGroupClock,
): Promise<string | RefreshPageResult> {
  const result = await invokeWithTransientRetry(
    opts.agent,
    prompt,
    {
      cwd: opts.cwd,
      signal: opts.abortSignal,
      attribution: { stage: "generation", unit: opts.slug },
      onChunk: opts.onAgentChunk,
    },
    { delayMs: opts.transientRetryDelayMs, clock },
  );
  if (opts.abortSignal?.aborted || result.code === CANCELLED_EXIT_CODE) {
    return { status: "cancelled" };
  }
  if (result.code !== 0) {
    return {
      status: "needs-full-repair",
      slug: opts.slug,
      attempts: attempt,
      errors: [agentExitReason("Refresh Agent", result)],
    };
  }
  return result.stdout;
}

type RefreshCandidate = {
  source: string;
  body: string;
  edits: AnchoredEdit[];
  summary?: string;
};

type ProposalAssessment =
  | { kind: "unchanged"; summary?: string }
  | { kind: "candidate"; candidate: RefreshCandidate }
  | { kind: "rejected"; errors: string[] };

/**
 * Parse, apply and validate one proposal against the prepared Page. Runs
 * outside the wiki write lock, so it only reads the Routing map; the locked
 * publication tail validates again against the persisted one.
 */
async function assessProposal(
  prepared: PreparedRefresh,
  raw: string,
  wikiDir: string,
): Promise<ProposalAssessment> {
  const proposal = parseProposal(raw);
  if ("errors" in proposal) return { kind: "rejected", errors: proposal.errors };
  const summary = proposal.summary ? { summary: proposal.summary } : {};
  if (proposal.disposition === "unchanged") return { kind: "unchanged", ...summary };
  const applied = applyAnchoredEdits(prepared.page.body, proposal.edits);
  if ("errors" in applied) return { kind: "rejected", errors: applied.errors };
  const validated = await validateCandidate(prepared.page, applied.body, wikiDir, {
    persistMap: false,
  });
  if ("errors" in validated) return { kind: "rejected", errors: validated.errors };
  return {
    kind: "candidate",
    candidate: {
      source: validated.source,
      body: applied.body,
      edits: proposal.edits,
      ...summary,
    },
  };
}

/**
 * Settle a first response into a validated candidate, with the one localized
 * repair retry (ADR-0007/0039), or into the result that ends this Page's run.
 */
async function adjudicate(
  opts: RefreshPageOptions,
  prepared: PreparedRefresh,
  firstResponse: string,
  clock: RefreshGroupClock,
): Promise<RefreshPageResult | { candidate: RefreshCandidate; attempts: number }> {
  let rawResponse = firstResponse;
  for (let attempts = 1; ; attempts += 1) {
    const assessed = await clock.measure("validate", () =>
      assessProposal(prepared, rawResponse, opts.wikiDir),
    );
    if (assessed.kind === "candidate") {
      return { candidate: assessed.candidate, attempts };
    }
    if (assessed.kind === "unchanged") {
      return {
        status: "revalidation-required",
        slug: opts.slug,
        attempts,
        ...(assessed.summary ? { summary: assessed.summary } : {}),
      };
    }
    if (attempts >= 2) {
      return {
        status: "needs-full-repair",
        slug: opts.slug,
        attempts,
        errors: assessed.errors,
      };
    }
    const retry = await invokeProposal(
      opts,
      buildRetryPrompt(prepared, assessed.errors, rawResponse),
      attempts + 1,
      clock,
    );
    if (typeof retry !== "string") return retry;
    rawResponse = retry;
  }
}

/**
 * The write placement publication judges Monotone capture with (ADR-0059,
 * I6): opened on first use, inside the wiki lock the publication holds, and
 * shared by every Page that one lock hold publishes.
 *
 * Never the Run anchor's. A placement reads the clone's facts (HEAD, the
 * Tracking and local tips, the shallow boundary) and walks the trunk's lines
 * once, when it opens; a write placement walks only the reachable set again
 * per call. Held across an Agent run, it would judge the Page against the
 * lines as they stood when the anchor was minted, so a fetch that moved
 * origin/main onto the Page's evidence meanwhile would go unseen, and the
 * stamp would move that evidence backward.
 */
type PublicationPlacement = () => Promise<EvidencePlacement>;

function publicationPlacement(
  opts: Pick<RefreshPageOptions, "cwd" | "wikiDir" | "git">,
): PublicationPlacement {
  let opened: Promise<EvidencePlacement> | null = null;
  return () =>
    (opened ??= openEvidencePlacement(
      { cwd: opts.cwd, wikiDir: opts.wikiDir },
      { git: opts.git ?? systemGit, mode: "write" },
    ));
}

type DeferredRefreshPublication = {
  kind: "deferred";
  /**
   * The Page's locked write, for the batch's group commit to run with the
   * one {@link PublicationPlacement} that commit's lock hold opens.
   */
  publish: (placement: PublicationPlacement) => ReturnType<WikiBatchMutation<RefreshPageResult>>;
};

function isDeferred(
  outcome: RefreshPageResult | DeferredRefreshPublication,
): outcome is DeferredRefreshPublication {
  return "kind" in outcome && outcome.kind === "deferred";
}

type RefreshRunContext = {
  /**
   * The Freshness anchor the whole run stamps, resolved before any Agent call.
   * Publication never re-derives a supplied one (ADR-0047).
   */
  anchor: ResolvedAnchor;
  clock: RefreshGroupClock;
  /** Leave the locked write to the caller's batch commit. */
  deferPublish: boolean;
};

async function runRefreshPage(
  opts: RefreshPageOptions,
  prepared: PreparedRefresh,
  context: RefreshRunContext,
): Promise<RefreshPageResult | DeferredRefreshPublication> {
  const { clock } = context;
  if (
    opts.seededProposal &&
    opts.seededProposal.pageRevision !== prepared.pageRevision
  ) {
    return {
      status: "conflict",
      target: "page",
      message:
        "The Page changed after the grouped refresh Agent inspected it. Nothing was written.",
    };
  }
  if (
    opts.seededProposal &&
    opts.seededProposal.sourceRevision !== prepared.source.revision
  ) {
    return {
      status: "conflict",
      target: "source",
      message:
        "Referenced source changed after the grouped refresh Agent inspected it. Nothing was written.",
    };
  }

  let firstResponse: string;
  if (opts.seededProposal) {
    firstResponse = opts.seededProposal.raw;
  } else {
    const invoked = await invokeProposal(
      opts,
      buildRefreshPrompt(prepared),
      1,
      clock,
    );
    if (typeof invoked !== "string") return invoked;
    firstResponse = invoked;
  }
  const adjudicated = await adjudicate(opts, prepared, firstResponse, clock);
  if ("status" in adjudicated) return adjudicated;
  const { candidate, attempts } = adjudicated;

  const publish = async (
    rebuildRoutingMap: boolean,
    placement: PublicationPlacement,
  ): Promise<RefreshPageResult> => {
      const current = await readPage(opts.slug, opts.wikiDir);
      if (!current || revision(current.source) !== prepared.pageRevision) {
        return {
          status: "conflict",
          target: "page",
          message:
            "The Page changed after the refresh Agent inspected it. Nothing was written.",
        };
      }
      const currentPage = splitPage(current.source);
      if (!currentPage) {
        return {
          status: "invalid",
          errors: ["The current Page no longer has valid frontmatter."],
        };
      }
      const currentSource = await sourceSnapshot(
        currentPage.frontmatter,
        opts.cwd,
      );
      if (
        "errors" in currentSource ||
        currentSource.revision !== prepared.source.revision
      ) {
        return {
          status: "conflict",
          target: "source",
          message:
            "Referenced source changed after the refresh Agent inspected it. Nothing was written.",
        };
      }
      // Capture is strict here and the body is unchanged by it, so validating
      // the candidate body before Publication is equivalent to validating it
      // after — and keeps this Page-shaped check out of the write path.
      const finalValidation = await validateCandidate(
        currentPage,
        candidate.body,
        opts.wikiDir,
      );
      if ("errors" in finalValidation) {
        return {
          status: "needs-full-repair",
          slug: opts.slug,
          attempts,
          errors: finalValidation.errors,
        };
      }

      // Publication owns the stamps, strict recapture, Monotone capture and
      // the gate (ADR-0047, ADR-0059). The anchor is the run's, resolved
      // before the Agent was paid, and the preflight already judged it
      // against this prior, so the only refusals left here are ones this
      // Page cannot fix by trying the same localized edits again. The prior
      // is the prepared Page, which the revision check above just found on
      // disk under this lock. Monotone capture judges it again with a
      // placement opened under this lock ({@link PublicationPlacement}):
      // the clone may have fetched while the Agent worked.
      const accepted = await prepare({
        intent: {
          kind: "refresh",
          generatedBy: { agent_id: opts.agent.id, version: opts.agent.version },
        },
        source: candidate.source,
        prior: prepared.rawSource,
        cwd: opts.cwd,
        wikiDir: opts.wikiDir,
        slug: opts.slug,
        anchor: context.anchor,
        placement: await placement(),
        authority: opts.authority,
        ...(opts.confirmation ? { confirmation: opts.confirmation } : {}),
        git: opts.git,
        now: opts.now,
      });
      if (!accepted.ok) {
        // The checkout, or the source, has to change before this Page can
        // take a stamp: the same outcomes the preflight reports, never a
        // content error to repair.
        if (accepted.refusal) {
          return { status: "needs-checkout-remedy", slug: opts.slug, ...accepted.refusal };
        }
        if (accepted.code === "unclean-source") {
          return {
            status: "needs-clean-source",
            slug: opts.slug,
            paths: accepted.paths ?? [],
            message: accepted.errors.join(" "),
          };
        }
        return accepted.code === "invalid"
          ? {
              status: "needs-full-repair",
              slug: opts.slug,
              attempts,
              errors: accepted.errors,
            }
          : { status: "invalid", errors: accepted.errors };
      }

      await publishPrepared(accepted.page, {
        wikiDir: opts.wikiDir,
        rebuildRoutingMap,
        context: "page refresh update",
      });
      return {
        status: "updated",
        slug: opts.slug,
        url: pageUrl({
          id: currentPage.frontmatter.id,
          title: currentPage.frontmatter.title,
          slug: opts.slug,
        }),
        attempts,
        editsApplied: candidate.edits.length,
        ...(candidate.summary ? { summary: candidate.summary } : {}),
        anchor: runAnchorOf(context.anchor),
      };
  };

  if (context.deferPublish) {
    return {
      kind: "deferred",
      publish: async (placement) => {
        const value = await publish(false, placement);
        return { changed: value.status === "updated", value };
      },
    };
  }

  const locked = await clock.measure("publish", () =>
    withExpandLock<RefreshPageResult>(opts.wikiDir, () =>
      publish(true, publicationPlacement(opts)),
    ),
  );
  return locked.ok ? locked.value : { status: "busy" };
}

/**
 * Resolve the Freshness anchor before any Agent call (ADR-0040/0047). A HEAD
 * that Publication would refuse — off the Trunk, or no usable git — is refused
 * here, with Publication's own caller-facing error, so the Agent is never paid
 * for a proposal that could not be published.
 *
 * Callers resolve it *after* preparation has bound every proposal's source
 * revision, never before. Resolved first, a fast-forward landing between the
 * anchor and preparation would let a Page be prepared from bytes newer than
 * its anchor: publication re-checks only the working tree against the prepared
 * revision, which would match, and the Page would be stamped with a commit its
 * evidence does not describe — Lag above zero the moment it was refreshed.
 * Resolved after, any such move changes the working tree away from the
 * prepared revision, which publication reports as a conflict. Preparation
 * calls no Agent, so failing fast loses nothing by waiting for it.
 *
 * For the same reason the anchor opens a write-mode placement of its own
 * rather than reusing the run's: that one read the clone before preparation,
 * and its HEAD may no longer be the one the Pages are stamped with. The result
 * keeps the anchor's placement, so the run can place more values against the
 * clone exactly as it was stamped.
 */
function resolveRunAnchor(
  opts: Pick<RefreshPageOptions, "cwd" | "wikiDir" | "git" | "now" | "authority">,
  timing: RefreshTiming,
): Promise<AnchorResult> {
  return timing.measure("prepare", () =>
    resolveAnchor({
      cwd: opts.cwd,
      wikiDir: opts.wikiDir,
      git: opts.git,
      now: opts.now,
      authority: opts.authority,
    }),
  );
}

/**
 * A refused Run anchor as a Page's result: `invalid` with Publication's own
 * words, except a shallow Wiki repository clone that cannot verify
 * `code.root` (ADR-0059:27), which is the clone's Checkout remedy (fetch full
 * history) and reads `needs-checkout-remedy` as I6's refusals do. Either way
 * no Agent was called.
 */
function anchorRefusalResult(
  slug: string,
  refused: Extract<AnchorResult, { ok: false }>,
): RefreshPageResult {
  if (refused.code === "shallow-history") {
    return { status: "needs-checkout-remedy", slug, ...refused.refusal };
  }
  return { status: "invalid", errors: refused.errors };
}

/** The Run anchor as results carry it: the stamp, without Publication's brand. */
function runAnchorOf(anchor: ResolvedAnchor): RunAnchor {
  return { sha: anchor.sha, trunk: anchor.trunk, ref: anchor.ref };
}

function runStatus(
  refused: boolean,
  signal: AbortSignal | undefined,
): Exclude<RefreshRunStatus, "running"> {
  if (refused) return "refused";
  return signal?.aborted ? "cancelled" : "completed";
}

/**
 * Refresh one Stale Page: preparation, then the anchor (see
 * {@link resolveRunAnchor} for why in that order), then Monotone capture
 * against that anchor ({@link refuseMonotoneCapture}), then the Agent, and
 * publication under the wiki lock. The run leaves a timing report beside the
 * batch ones.
 */
export async function refreshPage(
  opts: RefreshPageOptions,
): Promise<RefreshPageResult> {
  const timing = createRefreshTiming({
    wikiDir: opts.wikiDir,
    agent: opts.agent,
    kind: "page",
    pages: 1,
    groupConcurrency: 1,
  });
  let refused = false;
  let result: RefreshPageResult;
  try {
    const clock = timing.group(0, [opts.slug]);
    const [prepared] = await timing.measure("prepare", () =>
      clock.measure("prepare", async () =>
        refuseUncleanStaleSources(
          [opts.slug],
          [await prepareRefresh({ ...opts, placement: await openRunPlacement(opts) })],
          opts.git ?? systemGit,
          opts.cwd,
        ),
      ),
    );
    const anchored = await resolveRunAnchor(opts, timing);
    if (!anchored.ok) {
      refused = true;
      result = anchorRefusalResult(opts.slug, anchored);
    } else if (!("rawSource" in prepared)) {
      result = prepared;
    } else {
      result =
        (await timing.measure("prepare", () =>
          clock.measure("prepare", () =>
            refuseMonotoneCapture(opts.slug, prepared, anchored, opts),
          ),
        )) ??
        ((await runRefreshPage({ ...opts, agent: clock.timeAgent(opts.agent) }, prepared, {
          anchor: anchored.anchor,
          clock,
          deferPublish: false,
        })) as RefreshPageResult);
    }
    clock.finish([result.status]);
  } catch (error) {
    await timing.finish(opts.abortSignal?.aborted ? "cancelled" : "failed", []);
    throw error;
  }
  await timing.finish(runStatus(refused, opts.abortSignal), [result.status]);
  return result;
}

function count(
  target: Record<string, number>,
  key: string,
  amount = 1,
): void {
  target[key] = (target[key] ?? 0) + amount;
}

function metricsFor(
  bucket: TokenBucket,
  startedAt: number,
  pages: readonly { slug: string; result: RefreshPageResult }[],
  preparedBySlug: ReadonlyMap<string, PreparedRefresh>,
): RefreshRunMetrics {
  const outcomes: Record<string, number> = {};
  const fallbackReasons: Record<string, number> = {};
  let avoidedFullRegenerations = 0;
  let avoidedFullPageOutputTokens = 0;
  for (const page of pages) {
    count(outcomes, page.result.status);
    if (
      page.result.status === "updated" ||
      page.result.status === "revalidation-required"
    ) {
      avoidedFullRegenerations += 1;
      const prepared = preparedBySlug.get(page.slug);
      if (prepared) {
        avoidedFullPageOutputTokens += estimateTokens(prepared.rawSource);
      }
    }
    if (page.result.status === "needs-full-repair") {
      for (const reason of page.result.errors) count(fallbackReasons, reason);
    }
  }
  return {
    agentCalls: bucket.calls,
    inputTokens: bucket.promptTokens,
    outputTokens: bucket.outputTokens,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    avoidedFullRegenerations,
    avoidedFullPageOutputTokens,
    outcomes,
    fallbackReasons,
  };
}

/**
 * Refresh a dashboard batch.
 *
 * **One anchor, resolved before any Agent call.** A HEAD off the Trunk refuses
 * the whole run before any Agent call (ADR-0040), instead of paying for grouped
 * calls that Publication would then refuse one by one. The anchor is resolved
 * once, after every proposal's source revision is bound and before any group
 * starts, and every Page is stamped with it — the commit the Agents read, not
 * wherever HEAD drifted during a long run (ADR-0047). That is safe because a
 * proposal is bound to the source revision captured when the run prepared it,
 * over every cited file, and publication re-checks that revision: a cited file
 * that changed after preparation — before the anchor was read or after — is a
 * conflict, never a Page stamped with an anchor its evidence does not describe.
 * The same reasoning refuses, once every Page is prepared, a Page whose stale
 * References point into files that are dirty against HEAD or untracked
 * (`needs-clean-source`): those bytes are in no commit, so no anchor could
 * describe them. Once the anchor is minted, each prepared Page is judged
 * against it by Monotone capture (ADR-0059), with the anchor's own placement,
 * and a Page the stamp would move backward is refused `needs-checkout-remedy`
 * before any group is paid; its siblings go on. The anchor comes back on the
 * result, so a PR body or commit trailer can name it.
 *
 * **Groups run concurrently.** Groups of at most three Pages (ADR-0039) are
 * adjudicated by a bounded pool that leaves the other lanes a share of the
 * shared Agent capacity ({@link refreshGroupConcurrency}), each call with one
 * transient retry.
 *
 * **Each group publishes as it lands** — one strict lock and one Routing-map
 * rebuild per group — so Pages turn Fresh progressively, lock holds stay short,
 * and a crash or a busy lock later in the run loses only unfinished groups.
 * Every Page keeps independent revision binding, validation, strict hash
 * capture and conflict reporting; a malformed or missing grouped member gets
 * its own one-shot localized retry without affecting siblings. Cancelling stops
 * groups that have not started, and proposals already accepted still publish.
 */
export async function refreshPages(
  opts: RefreshPagesOptions,
): Promise<RefreshPagesResult> {
  const startedAt = Date.now();
  const bucket = emptyBucket();
  const agent = meteredAgent(opts.agent, (call) => recordCall(bucket, call));
  const slugs = [...new Set(opts.slugs)];
  const width = refreshGroupConcurrency(opts.groupConcurrency);
  const timing = createRefreshTiming({
    wikiDir: opts.wikiDir,
    agent: opts.agent,
    kind: "batch",
    pages: slugs.length,
    groupConcurrency: width,
  });
  const results = new Map<string, RefreshPageResult>();
  const preparedBySlug = new Map<string, PreparedRefresh>();
  const recordResult = (slug: string, result: RefreshPageResult): void => {
    results.set(slug, result);
    opts.onProgress?.({ slug, status: "done", result });
  };

  for (const slug of slugs) opts.onProgress?.({ slug, status: "queued" });

  let anchor: RunAnchor | null;
  try {
    anchor = await runRefreshBatch({
      opts,
      agent,
      slugs,
      width,
      timing,
      results,
      preparedBySlug,
      recordResult,
    });
  } catch (error) {
    await timing.finish(
      opts.abortSignal?.aborted ? "cancelled" : "failed",
      [...results.values()].map((result) => result.status),
    );
    throw error;
  }

  const pages = slugs.map((slug) => ({
    slug,
    result:
      results.get(slug) ??
      ({
        status: "needs-full-repair",
        slug,
        attempts: 0,
        errors: ["Refresh batch produced no result for this Page."],
      } satisfies RefreshPageResult),
  }));
  await timing.finish(
    runStatus(anchor === null, opts.abortSignal),
    pages.map(({ result }) => result.status),
  );
  return {
    pages,
    metrics: metricsFor(bucket, startedAt, pages, preparedBySlug),
    anchor,
  };
}

/** The run's anchor; null when it was refused and no Page was attempted. */
async function runRefreshBatch(run: {
  opts: RefreshPagesOptions;
  agent: Agent;
  slugs: readonly string[];
  width: number;
  timing: RefreshTiming;
  results: ReadonlyMap<string, RefreshPageResult>;
  preparedBySlug: Map<string, PreparedRefresh>;
  recordResult: (slug: string, result: RefreshPageResult) => void;
}): Promise<RunAnchor | null> {
  const { opts, agent, slugs, timing, results, preparedBySlug, recordResult } = run;

  // Preparation overlaps Page reads, source snapshots, drift probes, and
  // evidence assembly while the shared context deduplicates each source read
  // and symbol index. The helper keeps the concurrency bounded, preserves
  // input order, and settles every preparation before surfacing the earliest
  // infrastructure error. Git's clean-source listings are read once, after
  // every snapshot is taken ({@link refuseUncleanStaleSources} says why).
  const prepareMs = new Map<string, number>();
  const preparationResults = await timing.measure("prepare", async () => {
    // One placement for the batch, opened before the first preparation.
    const preparationContext = createRefreshEvidenceContext(await openRunPlacement(opts));
    return refuseUncleanStaleSources(
      slugs,
      await mapBoundedOrdered(
        slugs,
        prepareConcurrency(opts.prepareConcurrency, slugs.length),
        async (slug) => {
          const start = performance.now();
          try {
            return await prepareRefresh(
              {
                slug,
                cwd: opts.cwd,
                wikiDir: opts.wikiDir,
                git: opts.git,
                placement: preparationContext.placement,
              },
              preparationContext,
            );
          } finally {
            prepareMs.set(slug, performance.now() - start);
          }
        },
      ),
      opts.git ?? systemGit,
      opts.cwd,
    );
  });

  // Every source revision is bound now, so the anchor cannot predate the
  // evidence any proposal will be checked against ({@link resolveRunAnchor}).
  // A refusal replaces every preparation result, so each Page reports done once.
  const anchored = await resolveRunAnchor(opts, timing);
  if (!anchored.ok) {
    for (const slug of slugs) recordResult(slug, anchorRefusalResult(slug, anchored));
    return null;
  }
  const { anchor } = anchored;

  // Monotone capture against the Run anchor, per prepared Page, before any
  // group is paid ({@link refuseMonotoneCapture}), with the placement the
  // anchor was just verified on; each group's publication judges again with
  // one of its own. Judged with the bounded pool preparation used, since a
  // write placement re-walks what the clone reaches for each Page whose
  // values sit off the trunk's line.
  // Named field by field: a batch takes no Missing-evidence confirmation, and
  // one an untyped caller slipped into the options must not reach a Page.
  const judgedBy = { authority: opts.authority, now: opts.now, git: opts.git };
  const judged = await timing.measure("prepare", () =>
    mapBoundedOrdered(
      preparationResults,
      prepareConcurrency(opts.prepareConcurrency, slugs.length),
      async (prepared, index) =>
        "rawSource" in prepared
          ? ((await refuseMonotoneCapture(slugs[index], prepared, anchored, judgedBy)) ??
            prepared)
          : prepared,
    ),
  );

  // Flush preparation results in input order so a fast worker cannot reorder
  // the externally visible completion stream. A refused Page stays out of
  // every group, and the run's metrics count its outcome.
  for (let index = 0; index < slugs.length; index += 1) {
    const slug = slugs[index];
    const prepared = judged[index];
    if ("rawSource" in prepared) {
      preparedBySlug.set(slug, prepared);
    } else {
      recordResult(slug, prepared);
    }
  }

  const preparedPages = slugs
    .map((slug) => {
      const prepared = preparedBySlug.get(slug);
      return prepared ? { slug, prepared } : null;
    })
    .filter((page): page is PreparedBatchPage => page !== null);
  const groups: PreparedBatchPage[][] = [];
  for (
    let index = 0;
    index < preparedPages.length;
    index += MAX_GROUPED_REFRESH_PAGES
  ) {
    groups.push(preparedPages.slice(index, index + MAX_GROUPED_REFRESH_PAGES));
  }

  type DeferredMember = { slug: string; publication: DeferredRefreshPublication };
  const commit = opts.commitBatch ?? commitWikiBatch;
  const commitGroup = async (deferred: readonly DeferredMember[]) => {
    // One publication placement per commit, opened under its lock by the
    // first member to reach Monotone capture: this group judges the clone as
    // it is when the group lands, not as it was when the anchor was minted.
    const placement = publicationPlacement(opts);
    const committed = await commit(
      opts.wikiDir,
      deferred.map(({ publication }) => () => publication.publish(placement)),
    );
    if (!committed.ok) {
      for (const { slug } of deferred) recordResult(slug, { status: "busy" });
      return;
    }
    deferred.forEach(({ slug }, index) => {
      const result = committed.results[index];
      recordResult(
        slug,
        result.ok
          ? result.value
          : {
              status: "needs-full-repair",
              slug,
              attempts: 0,
              errors: [
                result.error instanceof Error
                  ? result.error.message
                  : String(result.error),
              ],
            },
      );
    });
  };
  // This run's own group commits queue here rather than poll one another for
  // the wiki lock: the lock's bounded wait exists for *other* writers, and a
  // group that lost a race to its sibling would be reported busy for nothing.
  //
  // `publish` is timed inside the turn, so it is this group's commit alone;
  // the wait behind earlier groups' commits is reported apart as
  // `publishQueueMs`. Timed around the turn, one slow commit would be charged
  // again to every group queued behind it.
  let publications: Promise<void> = Promise.resolve();
  const publishInTurn = (
    deferred: readonly DeferredMember[],
    clock: RefreshGroupClock,
  ): Promise<void> => {
    const queuedAt = performance.now();
    const turn = publications.then(() => {
      clock.publishQueue(performance.now() - queuedAt);
      return clock.measure("publish", () => commitGroup(deferred));
    });
    publications = turn.catch(() => {});
    return turn;
  };

  const runGroup = async (group: PreparedBatchPage[], index: number) => {
    const clock = timing.group(
      index,
      group.map(({ slug }) => slug),
    );
    for (const { slug } of group) clock.add("prepare", prepareMs.get(slug) ?? 0);
    const deferred: DeferredMember[] = [];
    const settled = new Set<string>();
    const settle = (
      slug: string,
      outcome: RefreshPageResult | DeferredRefreshPublication,
    ): void => {
      settled.add(slug);
      if (isDeferred(outcome)) deferred.push({ slug, publication: outcome });
      else recordResult(slug, outcome);
    };

    try {
      if (opts.abortSignal?.aborted) {
        for (const { slug } of group) settle(slug, { status: "cancelled" });
        return;
      }
      for (const { slug } of group) opts.onProgress?.({ slug, status: "running" });

      const groupAgent = clock.timeAgent(agent);
      const context: RefreshRunContext = { anchor, clock, deferPublish: true };
      const member = (
        slug: string,
        seededProposal?: RefreshPageOptions["seededProposal"],
      ): RefreshPageOptions => ({
        slug,
        agent: groupAgent,
        cwd: opts.cwd,
        wikiDir: opts.wikiDir,
        authority: opts.authority,
        git: opts.git,
        now: opts.now,
        abortSignal: opts.abortSignal,
        onAgentChunk: opts.onAgentChunk,
        transientRetryDelayMs: opts.transientRetryDelayMs,
        ...(seededProposal ? { seededProposal } : {}),
      });
      const failed = (slug: string, error: unknown, attempts: number): RefreshPageResult =>
        opts.abortSignal?.aborted
          ? { status: "cancelled" }
          : {
              status: "needs-full-repair",
              slug,
              attempts,
              errors: [error instanceof Error ? error.message : String(error)],
            };
      // Each member settles on its own, throw included (an Agent output cap, a
      // failed spawn, a local I/O fault): members are independent Pages, and a
      // throw during one member's localized retry must not discard a valid
      // sibling that is already paid for (ADR-0039). A seeded member calls the
      // Agent only for that retry, so its throw is counted as a second attempt.
      const runMember = async (
        slug: string,
        prepared: PreparedRefresh,
        seededProposal?: RefreshPageOptions["seededProposal"],
      ): Promise<void> => {
        let outcome: RefreshPageResult | DeferredRefreshPublication;
        try {
          outcome = await runRefreshPage(
            member(slug, seededProposal),
            prepared,
            context,
          );
        } catch (error) {
          outcome = failed(slug, error, seededProposal ? 2 : 1);
        }
        settle(slug, outcome);
      };

      try {
        if (group.length === 1) {
          await runMember(group[0].slug, group[0].prepared);
        } else {
          const response = await invokeWithTransientRetry(
            groupAgent,
            groupedRefreshPrompt(group),
            {
              cwd: opts.cwd,
              signal: opts.abortSignal,
              attribution: { stage: "generation" },
              onChunk: opts.onAgentChunk,
            },
            { delayMs: opts.transientRetryDelayMs, clock },
          );
          if (opts.abortSignal?.aborted || response.code === CANCELLED_EXIT_CODE) {
            for (const { slug } of group) settle(slug, { status: "cancelled" });
          } else if (response.code !== 0) {
            const reason = agentExitReason("Grouped refresh Agent", response);
            for (const { slug } of group) {
              settle(slug, {
                status: "needs-full-repair",
                slug,
                attempts: 1,
                errors: [reason],
              });
            }
          } else {
            const proposals = extractGroupedRefreshProposals(
              response.stdout,
              group.map(({ slug }) => slug),
            );
            for (const { slug, prepared } of group) {
              await runMember(slug, prepared, {
                raw:
                  proposals.get(slug) ??
                  "Grouped response omitted this Page's independently extractable proposal.",
                pageRevision: prepared.pageRevision,
                sourceRevision: prepared.source.revision,
              });
            }
          }
        }
      } catch (error) {
        // Members catch their own throws, so what is left to land here is the
        // grouped call itself or splitting its response: the members still
        // unsettled share that one failed attempt. Sibling groups never see it.
        for (const { slug } of group) {
          if (!settled.has(slug)) settle(slug, failed(slug, error, 1));
        }
      }

      // Published even after a cancel: an accepted proposal is finished work.
      if (deferred.length > 0) await publishInTurn(deferred, clock);
    } finally {
      clock.finish(
        group.map(({ slug }) => results.get(slug)?.status ?? "unsettled"),
      );
    }
  };

  await mapBoundedOrdered(groups, run.width, runGroup);
  return runAnchorOf(anchor);
}

export async function revalidatePage(
  opts: RevalidatePageOptions,
): Promise<RevalidatePageResult> {
  // ADR-0059: an Unattended run never Revalidates. The refusal precedes the
  // lock and the read, and it fails closed: an authority mayRevalidate does
  // not name (an untyped caller's "spawned", say) is refused the same way.
  const authority = opts.authority;
  if (!mayRevalidate(authority)) return { status: "forbidden" };
  const locked = await withExpandLock<RevalidatePageResult>(
    opts.wikiDir,
    async () => {
      const current = await readPage(opts.slug, opts.wikiDir);
      if (!current) return { status: "not-found", slug: opts.slug };
      const page = splitPage(current.source);
      if (!page) {
        return {
          status: "invalid",
          errors: [`Page "${opts.slug}" has invalid frontmatter.`],
        };
      }
      const before = await sourceSnapshot(page.frontmatter, opts.cwd);
      if ("errors" in before) return { status: "invalid", errors: before.errors };

      // Publication stamps the attestation itself — including the Trunk check
      // that makes the new Freshness anchor locatable (ADR-0040) and the
      // Monotone capture that keeps it from moving the Page's evidence
      // backward (ADR-0059) — and recaptures evidence strictly, because this
      // asserts the Page is Fresh. The prior is the Page read above, under
      // this lock.
      const accepted = await prepare({
        intent: { kind: "revalidate", authority },
        source: joinPage(page.data, page.body),
        prior: current.source,
        cwd: opts.cwd,
        wikiDir: opts.wikiDir,
        slug: opts.slug,
        authority,
        ...(opts.confirmation ? { confirmation: opts.confirmation } : {}),
        git: opts.git,
        now: opts.now,
      });
      if (!accepted.ok) {
        if (accepted.refusal) {
          return { status: "needs-checkout-remedy", slug: opts.slug, ...accepted.refusal };
        }
        if (accepted.code === "forbidden") return { status: "forbidden" };
        return { status: "invalid", errors: accepted.errors };
      }

      const validation = await validateCandidate(page, page.body, opts.wikiDir);
      if ("errors" in validation) {
        return { status: "invalid", errors: validation.errors };
      }
      const after = await sourceSnapshot(page.frontmatter, opts.cwd);
      if ("errors" in after || after.revision !== before.revision) {
        return {
          status: "conflict",
          target: "source",
          message:
            "Referenced source changed during Revalidation. Nothing was written.",
        };
      }

      await publishPrepared(accepted.page, {
        wikiDir: opts.wikiDir,
        context: "page refresh revalidation",
      });
      const attestation = preparedAttestation(accepted.page)!;
      return {
        status: "revalidated",
        slug: opts.slug,
        url: pageUrl({
          id: page.frontmatter.id,
          title: page.frontmatter.title,
          slug: opts.slug,
        }),
        verifiedAtSha: attestation.verifiedAtSha,
        sourceClean: attestation.sourceClean,
      };
    },
  );
  return locked.ok ? locked.value : { status: "busy" };
}
