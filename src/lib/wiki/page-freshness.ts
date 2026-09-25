/**
 * One Page's freshness, composed for a surface other than the reader banner
 * (ADR-0041, amended 2026-09-22).
 *
 * The reader banner and the drift dashboard join Drift, Lag and the policy
 * thresholds into the one `freshnessVerdict`. An Agent reading the wiki through
 * the Live endpoint never saw that verdict, so a Stale or Broken Page read as
 * current to exactly the reader most likely to act on it. This module runs the
 * reader's per-Page composition (a per-Page drift check, then this Page's Lag
 * against the memoized trunk walk, then the thresholds) and shapes it for a
 * machine reader: the verdict, plus the References that moved.
 *
 * It writes **nothing to the wiki** because the Live endpoint may be read-only
 * (CODEWIKI_MCP_READONLY): `resolveTrunk` runs without `persist` and the
 * thresholds never write. (The drift check's `git diff` may refresh git's own
 * index stat cache, as `check_drift` always has; that is git's, not ours.) It is
 * **total** because freshness annotates a read and must never fail one: any
 * failure degrades to state "unknown" with its reason.
 */

import type { GitPort } from "@/lib/git";
import { checkPageDrift, type RefDrift, type RefStatus } from "@/lib/drift";
import type { PageDriftInput } from "@/lib/drift/check";
import { openEvidencePlacement, type EvidencePlacement } from "./evidence-placement";
import {
  freshnessVerdict,
  type FreshnessTone,
  type RepairAction,
} from "./freshness-verdict";
import { formatLag, freshnessAnchor, lagUnknown, type PageLag } from "./lag";
import { computeWikiLag } from "./lag-trunk";
import { resolveFreshnessThresholds } from "./policy";
import { roleOf, type Role } from "./schema";

type FreshnessTarget = { cwd: string; wikiDir: string };

/**
 * This Page's Lag, degrading to Unknown rather than to a false zero. The one
 * Lag composition for a single Page: the reader banner calls it too, so the
 * anchor and file set can never differ between the human and Agent surfaces.
 * It counts from the Freshness anchor, so a Revalidation resets it, on the
 * Trunk basis of the placement the caller's drift check read (ADR-0059).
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

/** A cited Reference, located, with the drift check's reason for flagging it. */
export type FlaggedReference = {
  path: string;
  symbol?: string;
  lines?: [number, number];
  reason: string;
};

/** A cited Reference whose evidence no longer matches the source. */
export type ChangedReference = FlaggedReference & { status: "stale" | "broken" };

export type PageFreshness = {
  /** The Page's rolled-up Drift state; "unknown" when it could not be checked. */
  state: RefStatus;
  tone: FreshnessTone;
  /** The same headline, reason and recommendation the reader banner shows. */
  headline: string;
  reason: string;
  recommended: RepairAction | null;
  /** Lag in words ("5 commits over 3 days"), or why it cannot be measured. */
  lag: string;
  /** Trunk commits behind; null when Lag is unknown. */
  lagCommits: number | null;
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
 * The freshness of one Page, for an Agent-facing read. `key` names the Page in
 * the Lag pass (its slug). The drift check runs against one Evidence
 * placement opened for this read (ADR-0059), or the caller's.
 */
export async function pageFreshness(
  target: FreshnessTarget,
  page: { key: string; frontmatter: PageDriftInput },
  opts: { git?: GitPort; placement?: EvidencePlacement } = {},
): Promise<PageFreshness> {
  const references = page.frontmatter.references.length;
  const role = roleOf(page.frontmatter);
  const git = opts.git ? { git: opts.git } : {};
  try {
    // Drift and Lag both read the one placement; the thresholds overlap its
    // dozen git spawns.
    const placed = opts.placement ? Promise.resolve(opts.placement) : openEvidencePlacement(target, git);
    const [drift, lag, thresholds] = await Promise.all([
      placed.then((placement) => checkPageDrift(page.frontmatter, { cwd: target.cwd, placement }, git)),
      placed.then((placement) => pageLag(placement, page.key, page.frontmatter, git)),
      resolveFreshnessThresholds(target.wikiDir),
    ]);
    const verdict = freshnessVerdict(
      { drift: drift.state, lag, refs: drift.refs },
      thresholds,
    );
    return {
      state: verdict.drift,
      tone: verdict.tone,
      headline: verdict.headline,
      reason: verdict.reason,
      recommended: verdict.recommended,
      lag: lag.kind === "known" ? formatLag(lag) : lag.reason,
      lagCommits: lag.kind === "known" ? lag.commits : null,
      references,
      role,
      changed: changedReferences(drift.refs),
      unchecked: drift.refs.filter((ref) => ref.status === "unknown").map(flaggedReference),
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
      lag: lagUnknown("failed", { basis: null }).reason,
      lagCommits: null,
      references,
      role,
      changed: [],
      unchecked: [],
    };
  }
}
