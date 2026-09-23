import type { RefStatus } from "@/lib/drift/classify";
import {
  REPAIR_ACTIONS,
  describeOriginComparison,
  type TrunkTip,
  type WikiFreshnessSummary,
} from "@/lib/wiki/freshness-summary";
import { formatLag, formatSpan } from "@/lib/wiki/lag";

/** Loudest first, matching the dashboard chips beneath the strip. */
const DRIFT_ORDER: readonly RefStatus[] = ["broken", "stale", "unknown", "fresh"];

const TERM = "text-[10px] font-semibold uppercase tracking-wider";
const FIGURE = "font-medium tabular-nums text-foreground";

/**
 * The drift dashboard's wiki-wide freshness summary (ADR-0041, amended
 * 2026-09-23): how many citing Pages need attention, the Lag distribution with
 * its span, and the trunk tip the numbers were measured at.
 *
 * Renders only what `summarizeWikiFreshness` decided; the rules that keep it
 * honest (Pages citing nothing left out, Unknown never 0, percentiles not
 * sums) live there. A definition list rather than one run-on sentence, so a
 * screen reader hears each figure under its own label and each row wraps on
 * its own at phone width.
 */
export function FreshnessSummaryStrip({
  summary,
  trunk,
}: {
  summary: WikiFreshnessSummary;
  trunk: TrunkTip | null;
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
          <LagLine summary={summary} />
        </dd>
        <dt className={TERM}>Measured at</dt>
        <dd>
          <MeasuredLine trunk={trunk} />
        </dd>
      </dl>
    </section>
  );
}

function AttentionLine({ summary }: { summary: WikiFreshnessSummary }) {
  const leftOut =
    summary.citingNothing > 0
      ? `${summary.citingNothing} Page${summary.citingNothing === 1 ? "" : "s"} citing ` +
        `nothing ${summary.citingNothing === 1 ? "is" : "are"} left out.`
      : null;
  if (summary.citingPages === 0) {
    return <>No Page cites code yet, so there is nothing to measure.{leftOut && ` ${leftOut}`}</>;
  }
  const drift = DRIFT_ORDER.filter((state) => summary.byDrift[state] > 0).map(
    (state) => `${summary.byDrift[state]} ${state}`,
  );
  const actions = REPAIR_ACTIONS.filter((action) => summary.byAction[action] > 0).map(
    (action) => `${summary.byAction[action]} ${action}`,
  );
  return (
    <>
      <span className={FIGURE}>
        {summary.needAttention} of {summary.citingPages}
      </span>
      {` citing Page${summary.citingPages === 1 ? "" : "s"} `}
      {summary.needAttention === 1 ? "needs" : "need"} attention
      {drift.length > 0 && ` — ${drift.join(" · ")}`}
      {actions.length > 0 && `; suggested ${actions.join(" · ")}`}
      {leftOut && `. ${leftOut}`}
    </>
  );
}

function LagLine({ summary }: { summary: WikiFreshnessSummary }) {
  const { lag, oldestAnchor } = summary;
  if (summary.citingPages === 0) return <>Nothing to measure.</>;
  const unknown = (
    <>
      <span className={FIGURE}>{lag.unknown}</span> Unknown
    </>
  );
  if (lag.max === null) {
    return (
      <>
        {unknown}: no citing Page&apos;s anchor could be placed on the trunk, so no
        figure can be claimed.
      </>
    );
  }
  const max = formatLag({
    kind: "known",
    commits: lag.max.commits,
    spanMs: lag.max.spanMs,
    anchoredAt: null,
  });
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
          <span className={FIGURE}>{max}</span>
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

function MeasuredLine({ trunk }: { trunk: TrunkTip | null }) {
  if (!trunk) {
    return <>No Trunk history CodeWiki can read here, so no Lag can be measured.</>;
  }
  return (
    <>
      <span className="font-mono text-foreground">
        {trunk.trunk}@{trunk.tip.slice(0, 7)}
      </span>
      {trunk.origin && ` · ${describeOriginComparison(trunk.trunk, trunk.origin)}`}
    </>
  );
}

function anchorAge(ageMs: number): string {
  const span = formatSpan(ageMs);
  return span === "today" ? "the same day as the tip" : `${span} before the tip`;
}
