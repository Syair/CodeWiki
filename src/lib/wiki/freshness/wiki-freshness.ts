import { sweepDrift } from "./sweep";
import type { GitPort } from "@/lib/git";
import { driftDashboardPages, type DriftDashboardRow } from "./drift-payload";
import type { EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { LABEL_SHA_LENGTH } from "@/lib/wiki/placement/placement-summary";
import {
  summarizeWikiFreshness,
  type TrunkBasisReading,
  type WikiFreshnessSummary,
} from "./freshness-summary";
import type { PageLag } from "./lag";
import { measureWikiLag, readTrunkBasis } from "./lag-trunk";
import { freshnessAnchor } from "@/lib/wiki/placement/placement-summary";
import { resolveFreshnessThresholds } from "@/lib/wiki/placement/policy";
import type { WikiTarget } from "@/lib/wiki/store/target";
import type { LoadedPage } from "@/lib/wiki/store/wiki-pages";

/**
 * The whole wiki's freshness as one reading: every Page's row with its
 * verdict, the Page-centric summary derived from those same rows, and the
 * Trunk basis the Lag figures were counted on. `/wiki/drift` and
 * `codewiki status` both read it here, so the dashboard and the CLI cannot
 * count one wiki two ways.
 */
export type WikiFreshnessReading = {
  rows: DriftDashboardRow[];
  summary: WikiFreshnessSummary;
  /**
   * The one Evidence placement the sweep opened (ADR-0059); HEAD, Lag and the
   * basis label all read its facts. Null when the sweep refused (no git), and
   * then there is no Trunk order and no HEAD to name. A live object, never
   * data: callers pick the fields they serialize.
   */
  placement: EvidencePlacement | null;
  /** The sweep's refusal, worded for a reader; null when it ran. */
  sweepFailure: string | null;
  headSha: string | null;
  trunk: TrunkBasisReading | null;
  /**
   * Without a basis, why not, in Lag's own words: a stale
   * CODEWIKI_TRUNK_REMOTE, an old git, a treeless clone. A clone of another
   * repository says that first, whatever else failed.
   */
  basisFailure: string | null;
  /** The clone's `code.root` configuration error (ADR-0059:27), with or without a basis. */
  identityError: string | null;
};

export async function readWikiFreshness(
  target: WikiTarget,
  opts: {
    /** A corpus the caller already read (COD-47), shared with its other checks. */
    pages?: LoadedPage[];
    /** Serve the process-level sweep cache; only a long-lived reader gains from it. */
    cached?: boolean;
    git?: GitPort;
  } = {},
): Promise<WikiFreshnessReading> {
  const [sweep, thresholds] = await Promise.all([
    sweepDrift({
      target,
      selection: { kind: "all" },
      ...(opts.pages ? { pages: opts.pages } : {}),
      ...(opts.cached ? { cached: true } : {}),
      ...(opts.git ? { git: opts.git } : {}),
    }),
    resolveFreshnessThresholds(target.wikiDir),
  ]);
  const swept = sweep.ok ? sweep.pages : [];
  const placement = sweep.ok ? sweep.placement : null;
  // One git pass for the whole wiki, never one per row (ADR-0041). Lag is a
  // different question from Drift, asked of committed trunk history rather
  // than current file content, so it is measured here on the sweep's own
  // placement, and the order comes back with it so the summary names the
  // exact tip these numbers were counted at.
  const { order, lag, failure } = placement
    ? await measureWikiLag({
        placement,
        pages: swept.map((page) => ({
          key: page.slug,
          anchor: freshnessAnchor(page),
          files: page.refs.map((ref) => ref.ref.path),
        })),
        ...(opts.git ? { git: opts.git } : {}),
      })
    : { order: null, lag: new Map<string, PageLag>(), failure: null };
  // The clone's Tracking ref as its last fetch left it: read, never fetched (ADR-0040).
  const trunk = !placement
    ? null
    : opts.git
      ? await readTrunkBasis(placement, order, { git: opts.git })
      : await readTrunkBasis(placement, order);
  const rows = driftDashboardPages(swept, { lag, thresholds });
  const identityError = placement?.facts.identityError ?? null;
  return {
    rows,
    summary: summarizeWikiFreshness(rows, { tipAt: trunk?.tipAt ?? null }),
    placement,
    sweepFailure: sweep.ok ? null : sweep.message,
    headSha: placement?.facts.head?.slice(0, LABEL_SHA_LENGTH) ?? null,
    trunk,
    basisFailure: trunk ? null : (identityError ?? failure?.reason ?? null),
    identityError,
  };
}
