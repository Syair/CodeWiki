/**
 * One Page's freshness: the composition the reader route and the Agent-facing
 * reads share (ADR-0041, amended 2026-09-22; ADR-0059).
 *
 * The reader banner and the drift dashboard join Drift, Lag and the policy
 * thresholds into the one `freshnessVerdict`. An Agent reading the wiki through
 * the Live endpoint never saw that verdict, so a Stale or Broken Page read as
 * current to exactly the reader most likely to act on it. `readPageFreshness`
 * is the per-Page composition (a per-Page drift check, then this Page's Lag
 * against the memoized trunk walk, then the thresholds, all on one Evidence
 * placement), called by the reader route and by `pageFreshness`, which shapes
 * it for a machine reader: the verdict, plus the References that moved. With
 * one composition the human and Agent surfaces cannot diverge.
 *
 * It writes **nothing to the wiki** because the Live endpoint may be read-only
 * (CODEWIKI_MCP_READONLY): placement resolves the trunk in 'basis' mode, which
 * never persists, and the thresholds never write. (The drift check's `git
 * diff` may refresh git's own index stat cache, as `check_drift` always has;
 * that is git's, not ours.) `pageFreshness` is **total** because freshness
 * annotates a read and must never fail one: any failure degrades to state
 * "unknown" with its reason.
 */

import type { GitPort } from "@/lib/git";
import { checkPageDrift, type RefDrift, type RefStatus } from "@/lib/drift/check";
import type { PageDriftInput, PageDriftReport } from "@/lib/drift/check";
import { openEvidencePlacement, type EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import {
  freshnessVerdict,
  type FreshnessTone,
  type FreshnessVerdict,
  type RepairAction,
} from "./freshness-verdict";
import { describeLag, lagUnknown, type PageLag } from "./lag";
import { basisFacts, computeWikiLag } from "./lag-trunk";
import { freshnessAnchor, remedyNotice, type CheckoutRemedyNotice } from "@/lib/wiki/placement/placement-summary";
import { resolveFreshnessThresholds } from "@/lib/wiki/placement/policy";
import { roleOf, type Role } from "@/lib/wiki/page/schema";

type FreshnessTarget = { cwd: string; wikiDir: string };

/**
 * This Page's Lag, degrading to Unknown rather than to a false zero. The one
 * Lag composition for a single Page, which {@link readPageFreshness} runs for
 * every per-Page surface, so the anchor and file set can never differ between
 * the human and Agent surfaces. It counts from the Freshness anchor, so a
 * Revalidation resets it, on the Trunk basis of the placement the caller's
 * drift check read (ADR-0059). Review (ADR-0072) shows it in expanded detail.
 */
export async function pageLag(
  placement: EvidencePlacement,
  key: string,
  frontmatter: Pick<PageDriftInput, "generated_at_sha" | "verified_at_sha" | "references">,
  opts: { git?: GitPort } = {},
): Promise<PageLag> {
  const lags = await computeWikiLag({
    placement,
    pages: [
      {
        key,
        anchor: freshnessAnchor(frontmatter),
        files: frontmatter.references.map((ref) => ref.path),
      },
    ],
    ...(opts.git ? { git: opts.git } : {}),
  }).catch(() => null);
  return lags?.get(key) ?? lagUnknown("failed", { basis: null });
}

/** One Page's freshness, read on one Evidence placement. */
export type PageFreshnessReading = {
  /** The Page's Drift, with the placement summary of its evidence values. */
  drift: PageDriftReport;
  lag: PageLag;
  verdict: FreshnessVerdict;
  /**
   * The verdict's Checkout remedy with its one wording, naming the trunk the
   * Page's placement read; null when the verdict names none.
   */
  remedy: CheckoutRemedyNotice | null;
  /** The label of the placement's Trunk basis, which Lag counts on (`origin/main@<sha>`); null without one. */
  basis: string | null;
  /** What qualifies that basis, in the strip's words ({@link basisFacts}). */
  basisFacts: string[];
  /** The clone's `code.root` configuration error (ADR-0059:27); null in the right repository. */
  identityError: string | null;
};

/**
 * One Page's freshness, the way every per-Page surface reads it. `key` names
 * the Page in the Lag pass (its slug). One placement, the caller's or one
 * opened here, feeds the drift check, Lag and the verdict, so all three
 * describe the same checkout and the same Trunk basis tip. The thresholds
 * overlap the placement's git spawns. Throws when the drift check does; the
 * reader degrades that to no verdict, and {@link pageFreshness} to Unknown.
 */
export async function readPageFreshness(
  target: FreshnessTarget,
  page: { key: string; frontmatter: PageDriftInput },
  opts: { placement?: EvidencePlacement; git?: GitPort } = {},
): Promise<PageFreshnessReading> {
  const git = opts.git ? { git: opts.git } : {};
  const placed = opts.placement ? Promise.resolve(opts.placement) : openEvidencePlacement(target, git);
  const [placement, drift, lag, thresholds] = await Promise.all([
    placed,
    placed.then((opened) => checkPageDrift(page.frontmatter, { cwd: target.cwd, placement: opened }, git)),
    placed.then((opened) => pageLag(opened, page.key, page.frontmatter, git)),
    resolveFreshnessThresholds(target.wikiDir),
  ]);
  const verdict = freshnessVerdict(
    { drift: drift.state, lag, refs: drift.refs, placement: drift.placement },
    thresholds,
  );
  return {
    drift,
    lag,
    verdict,
    remedy: verdict.remedy ? remedyNotice(verdict.remedy, drift.placement.trunk) : null,
    basis: placement.facts.basis?.label ?? null,
    basisFacts: basisFacts(placement.facts),
    identityError: placement.facts.identityError,
  };
}

/** A cited Reference, located, with the drift check's reason for flagging it. */
export type FlaggedReference = {
  path: string;
  symbol?: string;
  lines?: [number, number];
  reason: string;
};

/** A cited Reference whose evidence no longer matches the source. */
type ChangedReference = FlaggedReference & { status: "stale" | "broken" };

export type PageFreshness = {
  /** The Page's rolled-up Drift state; "unknown" when it could not be checked. */
  state: RefStatus;
  tone: FreshnessTone;
  /** The same headline, reason and recommendation the reader banner shows. */
  headline: string;
  reason: string;
  recommended: RepairAction | null;
  /** Every other action the verdict permits; empty under a Checkout remedy. */
  alternates: RepairAction[];
  /**
   * The stamping actions only a human may take, after a fetch in the code
   * repository's main checkout and a Missing-evidence confirmation (ADR-0059).
   * Set under the `fetch-then-confirm` remedy alone; an Agent maps none of
   * them to a tool and hands {@link missing} to a human instead.
   */
  humanOnly: RepairAction[];
  /**
   * What must happen in the code repository before this checkout can judge
   * the Page (ADR-0059), with its one wording; null when nothing. While it is
   * set the verdict recommends no stamping action.
   */
  remedy: CheckoutRemedyNotice | null;
  /**
   * The Page's evidence values this wiki repository's code clone does not
   * hold, exactly as the Page stores them: what a human's Missing-evidence
   * confirmation would name. Empty where nothing is missing.
   */
  missing: string[];
  /** Lag in words ("5 commits over 3 days"), or why it cannot be measured. */
  lag: string;
  /** Trunk commits behind; null when Lag is unknown. */
  lagCommits: number | null;
  /** The Trunk basis Lag counts on, `<ref>@<sha>`; null when the clone has none. */
  basis: string | null;
  /**
   * What qualifies {@link basis}, one phrase each, exactly as the drift
   * dashboard's strip prints them: `no local main`, and in a Wiki repository
   * `code identity unverifiable (shallow)` or `code identity not recorded`
   * (ADR-0059:27).
   */
  basisFacts: string[];
  /**
   * The one configuration error of a clone that is not the code repository
   * this wiki records (`code.root`, ADR-0059:27), naming `CODEWIKI_TARGET`;
   * null otherwise. While set, every comparison is against the wrong code.
   */
  identityError: string | null;
  /** How many References the Page cites. 0 means nothing on it is drift-tracked. */
  references: number;
  /**
   * The Page's structural Role (ADR-0032). A Category cites nothing by design,
   * and an Area's roll-up is coarse (ADR-0048): it can read "fresh" while some
   * of its References are in `changed`.
   */
  role: Role;
  /** The References whose code changed or is gone, in citation order. */
  changed: ChangedReference[];
  /**
   * The References the drift check could not compare (an ambiguous symbol, an
   * oversized file, no usable baseline), in citation order. Kept apart from
   * `changed` because they are not evidence of change: an Agent that read them
   * as mismatches would rewrite prose that may still be accurate.
   */
  unchecked: FlaggedReference[];
  /**
   * The References not compared at all because their evidence is newer than
   * this checkout (**Checkout behind**, ADR-0059), in citation order. Apart
   * from `unchecked` too: this working tree predates their code, so checking
   * them against it proves nothing either way.
   */
  checkoutBehind: FlaggedReference[];
};

function flaggedReference(drift: RefDrift): FlaggedReference {
  const { ref } = drift;
  return {
    path: ref.path,
    ...(ref.kind === "symbol" ? { symbol: ref.symbol } : {}),
    ...(ref.kind === "lines" ? { lines: ref.lines } : {}),
    reason: drift.reason,
  };
}

function changedReferences(refs: readonly RefDrift[]): ChangedReference[] {
  const changed: ChangedReference[] = [];
  for (const drift of refs) {
    if (drift.status === "stale" || drift.status === "broken") {
      changed.push({ ...flaggedReference(drift), status: drift.status });
    }
  }
  return changed;
}

/**
 * The freshness of one Page, for an Agent-facing read: {@link
 * readPageFreshness}, shaped for a machine reader and never failing.
 */
export async function pageFreshness(
  target: FreshnessTarget,
  page: { key: string; frontmatter: PageDriftInput },
  opts: { git?: GitPort; placement?: EvidencePlacement } = {},
): Promise<PageFreshness> {
  const references = page.frontmatter.references.length;
  const role = roleOf(page.frontmatter);
  try {
    const { drift, lag, verdict, remedy, basis, basisFacts, identityError } =
      await readPageFreshness(target, page, opts);
    return {
      state: verdict.drift,
      tone: verdict.tone,
      headline: verdict.headline,
      reason: verdict.reason,
      recommended: verdict.recommended,
      alternates: verdict.alternates,
      humanOnly: verdict.humanOnly,
      remedy,
      missing: [...drift.placement.missing],
      // Under a remedy no stamping action is offered, so the Lag words never
      // ask for one either: the Agent is told to stop and report the remedy.
      lag: describeLag(lag, { underRemedy: verdict.remedy !== null }),
      lagCommits: lag.kind === "known" ? lag.commits : null,
      basis,
      basisFacts,
      identityError,
      references,
      role,
      changed: changedReferences(drift.refs),
      unchecked: drift.refs
        .filter((ref) => ref.status === "unknown" && !ref.notCompared)
        .map(flaggedReference),
      checkoutBehind: drift.refs.filter((ref) => ref.notCompared).map(flaggedReference),
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      state: "unknown",
      tone: "note",
      headline: "Freshness could not be checked",
      reason:
        `CodeWiki could not compare this Page's citations with the current source (${detail}). ` +
        `Treat its claims as unverified.`,
      recommended: null,
      // Nothing was judged, so no action is offered on the verdict's behalf.
      alternates: [],
      humanOnly: [],
      remedy: null,
      missing: [],
      lag: lagUnknown("failed", { basis: null }).reason,
      lagCommits: null,
      basis: null,
      basisFacts: [],
      identityError: null,
      references,
      role,
      changed: [],
      unchecked: [],
      checkoutBehind: [],
    };
  }
}
