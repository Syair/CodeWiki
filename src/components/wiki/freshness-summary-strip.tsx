import type { RefStatus } from "@/lib/drift/classify";
import {
  REPAIR_ACTIONS,
  abbreviateTip,
  describeTrackingComparison,
  type FreshnessFigures,
  type TrunkBasisReading,
  type WikiFreshnessSummary,
} from "@/lib/wiki/freshness-summary";
import { formatLag, formatSpan } from "@/lib/wiki/lag";

/** Loudest first, matching the dashboard chips beneath the strip. */
const DRIFT_ORDER: readonly RefStatus[] = ["broken", "stale", "unknown", "fresh"];

const TERM = "text-[10px] font-semibold uppercase tracking-wider";
const FIGURE = "font-medium tabular-nums text-foreground";

/**
 * The drift dashboard's wiki-wide freshness summary (ADR-0041, amended
 * 2026-09-23): how many citing content Pages need attention, their Lag
 * distribution with its span, the Area Pages' own figures beside them, and the
 * trunk tip the numbers were measured at.
 *
 * Renders only what `summarizeWikiFreshness` decided; the rules that keep it
 * honest (Pages citing nothing left out, Unknown never 0, percentiles not
 * sums, Areas measured apart) live there. A definition list rather than one
 * run-on sentence, so a screen reader hears each figure under its own label
 * and each row wraps on its own at phone width. The Areas row renders even
 * when no Area cites code, so the headline rows always read as content Pages.
 *
 * The last row is labelled "Lag counted at", not a generic "Measured at": the
 * Attention row above it is Drift, read from the working tree at HEAD, and on
 * a feature branch HEAD is not the trunk tip. The dashboard header names both.
 */
export function FreshnessSummaryStrip({
  summary,
  trunk,
  headSha,
}: {
  summary: WikiFreshnessSummary;
  trunk: TrunkBasisReading | null;
  /** HEAD, abbreviated as the basis label is; the tip is printed at the same length. */
  headSha: string | null;
}) {
  return (
    <section
      aria-label="Wiki freshness summary"
      className="mt-6 rounded-lg border border-border bg-muted/30 px-4 py-3"
    >
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
        <dt className={TERM}>Attention</dt>
        <dd>
          <AttentionLine summary={summary} />
        </dd>
        <dt className={TERM}>Lag</dt>
        <dd>
          <LagLine summary={summary} trunk={trunk} />
        </dd>
        <dt className={TERM}>Areas</dt>
        <dd>
          <AreasLine areas={summary.areas} />
        </dd>
        <dt className={TERM}>Lag counted at</dt>
        <dd>
          <CountedAtLine trunk={trunk} headSha={headSha} />
        </dd>
      </dl>
    </section>
  );
}

/** "147 of 201 citing content Pages need attention — 55 broken; suggested …" */
function attentionFigures(figures: FreshnessFigures, noun: string) {
  const drift = DRIFT_ORDER.filter((state) => figures.byDrift[state] > 0).map(
    (state) => `${figures.byDrift[state]} ${state}`,
  );
  const actions = REPAIR_ACTIONS.filter((action) => figures.byAction[action] > 0).map(
    (action) => `${figures.byAction[action]} ${action}`,
  );
  return (
    <>
      <span className={FIGURE}>
        {figures.needAttention} of {figures.citingPages}
      </span>
      {` citing ${noun}${figures.citingPages === 1 ? "" : "s"} `}
      {figures.needAttention === 1 ? "needs" : "need"} attention
      {drift.length > 0 && ` — ${drift.join(" · ")}`}
      {actions.length > 0 && `; suggested ${actions.join(" · ")}`}
    </>
  );
}

function AttentionLine({ summary }: { summary: WikiFreshnessSummary }) {
  const leftOut =
    summary.citingNothing > 0
      ? `${summary.citingNothing} Page${summary.citingNothing === 1 ? "" : "s"} citing ` +
        `nothing ${summary.citingNothing === 1 ? "is" : "are"} left out.`
      : null;
  if (summary.citingPages === 0) {
    return (
      <>
        No content Page cites code yet, so there is nothing to measure.
        {leftOut && ` ${leftOut}`}
      </>
    );
  }
  // Unreadable Pages are inside the figures above (their citations are
  // unknown, not zero), so they are named as a subset, never as left out.
  const unreadable =
    summary.unreadable > 0 ? `${summary.unreadable} of these could not be checked.` : null;
  const notes = [unreadable, leftOut].filter((note): note is string => note !== null);
  return (
    <>
      {attentionFigures(summary, "content Page")}
      {notes.length > 0 && `. ${notes.join(" ")}`}
    </>
  );
}

function LagLine({
  summary,
  trunk,
}: {
  summary: WikiFreshnessSummary;
  trunk: TrunkBasisReading | null;
}) {
  const { lag, oldestAnchor } = summary;
  if (summary.citingPages === 0) return <>Nothing to measure.</>;
  const unknown = (
    <>
      <span className={FIGURE}>{lag.unknown}</span> Unknown
    </>
  );
  if (lag.max === null) {
    // Without Trunk history every Page is Unknown for that reason alone, and
    // blaming the anchors would send a reader to fix Pages that are fine.
    return trunk === null ? (
      <>{unknown}: no Trunk history to count against, so no figure can be claimed.</>
    ) : (
      <>
        {unknown}: no citing Page has a Freshness anchor CodeWiki could place on the
        Trunk, so no figure can be claimed.
      </>
    );
  }
  return (
    <>
      {lag.max.commits === 0 ? (
        <>
          <span className={FIGURE}>0</span> on every measured Page
        </>
      ) : (
        <>
          p50 <span className={FIGURE}>{lag.p50}</span>
          {" · p90 "}
          <span className={FIGURE}>{lag.p90}</span>
          {" · max "}
          <span className={FIGURE}>{maxLag(lag.max)}</span>
        </>
      )}
      {" · "}
      {unknown}
      {oldestAnchor && (
        <>
          {" · oldest anchor "}
          <span className="font-mono">{oldestAnchor.sha.slice(0, 7)}</span>
          {oldestAnchor.ageMs !== null && `, ${anchorAge(oldestAnchor.ageMs)}`}
          {` (${oldestAnchor.pages} Page${oldestAnchor.pages === 1 ? "" : "s"})`}
        </>
      )}
    </>
  );
}

/**
 * The Area Pages, apart (ADR-0048). Only the maximum Lag is shown: a handful
 * of Areas makes a poor distribution, and the point of the row is to say how
 * much of the churn the headline leaves out, not to rank the Areas.
 */
function AreasLine({ areas }: { areas: FreshnessFigures }) {
  if (areas.citingPages === 0) return <>No Area Page cites code.</>;
  const { lag } = areas;
  return (
    <>
      {attentionFigures(areas, "Area Page")}
      {". Lag "}
      {lag.max !== null &&
        (lag.max.commits === 0 ? (
          <>
            <span className={FIGURE}>0</span> on every measured Area ·{" "}
          </>
        ) : (
          <>
            max <span className={FIGURE}>{maxLag(lag.max)}</span>
            {" · "}
          </>
        ))}
      <span className={FIGURE}>{lag.unknown}</span> Unknown. Counted apart from content
      Pages, because an Area cites its whole subsystem.
    </>
  );
}

function CountedAtLine({
  trunk,
  headSha,
}: {
  trunk: TrunkBasisReading | null;
  headSha: string | null;
}) {
  if (!trunk) {
    return <>No Trunk history CodeWiki can read here, so no Lag can be measured.</>;
  }
  // The basis ref, not the trunk's name: the tip is the Tracking ref's
  // whenever the basis is, and a stale local main never held it.
  return (
    <>
      <span className="font-mono text-foreground">
        {trunk.ref}@{abbreviateTip(trunk.tip, headSha)}
      </span>
      {trunk.tracking &&
        ` · ${describeTrackingComparison(trunk.trunk, trunk.tracking, trunk.measuredAt)}`}
    </>
  );
}

function maxLag(max: { commits: number; spanMs: number }): string {
  return formatLag({ kind: "known", commits: max.commits, spanMs: max.spanMs, anchoredAt: null });
}

function anchorAge(ageMs: number): string {
  const span = formatSpan(ageMs);
  return span === "today" ? "the same day as the tip" : `${span} before the tip`;
}
