import { REPAIR_ACTIONS } from "@/lib/wiki/freshness/freshness-verdict";
import { LABEL_SHA_LENGTH } from "@/lib/wiki/placement/placement-summary";
import {
  describeTrackingComparison,
  type FreshnessFigures,
  type TrunkBasisReading,
  type WikiFreshnessSummary,
} from "@/lib/wiki/freshness/freshness-summary";
import { formatLag, formatSpan, type LagUnknownCause } from "@/lib/wiki/freshness/lag";
import type { CheckoutRemedy } from "@/lib/wiki/placement/placement-summary";
import { LAG_UNKNOWN_CAUSE_NAME, REF_STATUS_LOUDEST_FIRST, REMEDY_NAME } from "./vocab";

/** Loudest first, matching the dashboard chips beneath the strip. */
const DRIFT_ORDER = REF_STATUS_LOUDEST_FIRST;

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
 * It names the **Trunk basis** by its label, `<ref>@<sha>` (ADR-0059), with
 * what qualifies it: a local basis's unpushed commits, and facts such as a
 * clone with no local trunk, or a Wiki repository clone that cannot verify,
 * or has not recorded, its code identity (ADR-0059:27).
 */
export function FreshnessSummaryStrip({
  summary,
  trunk,
  basisFailure = null,
}: {
  summary: WikiFreshnessSummary;
  trunk: TrunkBasisReading | null;
  /**
   * Why no Trunk basis could be counted on, in Lag's own words; null when
   * there is one, or nothing said why.
   */
  basisFailure?: string | null;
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
        <dt className={TERM}>Areas</dt>
        <dd>
          <AreasLine areas={summary.areas} />
        </dd>
        <dt className={TERM}>Lag counted at</dt>
        <dd>
          <CountedAtLine trunk={trunk} failure={basisFailure} />
        </dd>
      </dl>
    </section>
  );
}

/**
 * "147 of 201 citing content Pages need attention — 55 broken; suggested …",
 * then the Pages waiting on a Checkout remedy, each remedy only when some
 * Page waits on it. Those are counted apart (ADR-0059): their verdict
 * recommends nothing because this checkout cannot judge them, so they are
 * not in the attention count unless Broken, and folding them in would read a
 * stale checkout as a wiki needing work. So are the Pages read in a clone
 * that failed the wiki's `code.root` check (ADR-0059:27), which join no
 * attention count at all; the "Lag counted at" row names the error.
 */
function attentionFigures(figures: FreshnessFigures, noun: string) {
  const drift = DRIFT_ORDER.filter((state) => figures.byDrift[state] > 0).map(
    (state) => `${figures.byDrift[state]} ${state}`,
  );
  const actions = REPAIR_ACTIONS.filter((action) => figures.byAction[action] > 0).map(
    (action) => `${figures.byAction[action]} ${action}`,
  );
  const remedies = (Object.keys(REMEDY_NAME) as CheckoutRemedy[]).filter(
    (remedy) => figures.byRemedy[remedy] > 0,
  );
  const waiting = remedies.reduce((sum, remedy) => sum + figures.byRemedy[remedy], 0);
  return (
    <>
      <span className={FIGURE}>
        {figures.needAttention} of {figures.citingPages}
      </span>
      {` citing ${noun}${figures.citingPages === 1 ? "" : "s"} `}
      {figures.needAttention === 1 ? "needs" : "need"} attention
      {drift.length > 0 && ` — ${drift.join(" · ")}`}
      {actions.length > 0 && `; suggested ${actions.join(" · ")}`}
      {waiting > 0 &&
        `. ${waiting} ${waiting === 1 ? "waits" : "wait"} on a Checkout remedy: ` +
          remedies
            .map((remedy) => `${figures.byRemedy[remedy]} ${REMEDY_NAME[remedy]}`)
            .join(" · ")}
      {figures.wrongRepository > 0 &&
        `. ${figures.wrongRepository} cannot be judged in this clone, which failed ` +
          `the wiki's code.root check`}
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

/**
 * Unknown Lag as a count, split by cause. The causes ask different things of
 * the reader: an anchor off the trunk asks for a Revalidation, while no trunk,
 * an old git or a shallow clone ask for nothing any Page can do, so one
 * undivided count would send a reader to fix Pages that are fine.
 */
function UnknownLag({ lag }: { lag: FreshnessFigures["lag"] }) {
  const causes = (Object.keys(LAG_UNKNOWN_CAUSE_NAME) as LagUnknownCause[]).flatMap((cause) => {
    const count = lag.unknownByCause[cause] ?? 0;
    return count > 0 ? [`${count} ${LAG_UNKNOWN_CAUSE_NAME[cause]}`] : [];
  });
  return (
    <>
      <span className={FIGURE}>{lag.unknown}</span> Unknown
      {causes.length > 0 && ` (${causes.join(", ")})`}
    </>
  );
}

function LagLine({ summary }: { summary: WikiFreshnessSummary }) {
  const { lag, oldestAnchor } = summary;
  if (summary.citingPages === 0) return <>Nothing to measure.</>;
  const unknown = <UnknownLag lag={lag} />;
  if (lag.max === null) {
    // Every Page is Unknown, and its causes say why: no Trunk history, a git
    // or a clone that cannot read it, or anchors off it.
    return <>{unknown}, so no figure can be claimed.</>;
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
          <span className="font-mono">{oldestAnchor.sha.slice(0, LABEL_SHA_LENGTH)}</span>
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
      <UnknownLag lag={lag} />. Counted apart from content Pages, because an Area cites its
      whole subsystem.
    </>
  );
}

/**
 * Without a basis, the reason it could not be read, in Lag's own words: a
 * `CODEWIKI_TRUNK_REMOTE` naming a remote this clone lacks, a git too old, a
 * treeless clone to re-clone. Each asks something different of the reader,
 * and "no Trunk history" alone would send one with a mistyped variable
 * looking for history that is there.
 */
function CountedAtLine({
  trunk,
  failure,
}: {
  trunk: TrunkBasisReading | null;
  failure: string | null;
}) {
  if (!trunk) {
    return <>{failure ?? "No Trunk history CodeWiki can read here, so no Lag can be measured."}</>;
  }
  // A clone of another repository (code.root, ADR-0059:27): one
  // configuration error, in place of a label naming that repository's trunk
  // and everything that would qualify it.
  if (trunk.identityError) return <>{trunk.identityError}</>;
  // The basis label names the ref that held the tip, not the trunk: the tip
  // is the Tracking ref's whenever the basis is, and a stale local main never
  // held it. A local basis carries its unpushed count (ADR-0059): commits
  // only this clone can count Lag on.
  const unpushed =
    trunk.unpushed !== null && trunk.unpushed > 0
      ? ` (${trunk.unpushed} unpushed commit${trunk.unpushed === 1 ? "" : "s"})`
      : "";
  return (
    <>
      <span className="font-mono text-foreground">{trunk.label}</span>
      {unpushed}
      {trunk.facts.map((fact) => ` · ${fact}`).join("")}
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
