"use client";

import { useId, useState } from "react";
import {
  AlertTriangle,
  Unlink,
  ChevronDown,
  FileCheck2,
  Info,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import type { CitationRef } from "@/components/mdx";
import type { DriftReport, RefDrift } from "@/lib/drift/check";
import { referenceDisplayLabel, type Reference } from "@/lib/wiki/page/schema";
import {
  mayRefresh,
  type FreshnessVerdict,
  type RepairAction,
} from "@/lib/wiki/freshness/freshness-verdict";
import { describeLag, formatLag, type PageLag } from "@/lib/wiki/freshness/lag";
import { freshnessAnchor } from "@/lib/wiki/placement/placement-summary";
import { Button } from "@/components/ui/button";
import {
  CHECKOUT_BEHIND_DOT,
  CHECKOUT_BEHIND_LABEL,
  HUMAN_ONLY_AFTER_FETCH,
  REMEDY_NAME,
  REMEDY_STEP,
  REPAIR_ACTION_LABEL,
  STATE_DOT,
} from "./vocab";
import { RepairPanel } from "./repair-panel";

const TONE_CLASS: Record<FreshnessVerdict["tone"], string> = {
  none: "border-border bg-muted/40 text-muted-foreground",
  note: "border-border bg-muted/40 text-muted-foreground",
  warning:
    "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100",
  alert:
    "border-rose-300 bg-rose-50 text-rose-900 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-100",
};

/**
 * The button each recommendation gets. Every one opens the Page's freshness
 * dialog, which holds all the actions; the label names the one recommended.
 * Investigate has none: the Details toggle is its button.
 */
const RECOMMENDED_BUTTON: Record<
  Exclude<RepairAction, "investigate">,
  { label: string; icon: typeof RefreshCw }
> = {
  refresh: { label: REPAIR_ACTION_LABEL.refresh, icon: RefreshCw },
  regenerate: { label: `${REPAIR_ACTION_LABEL.regenerate}…`, icon: RotateCcw },
  revalidate: { label: `${REPAIR_ACTION_LABEL.revalidate}…`, icon: FileCheck2 },
};

/**
 * The Page freshness banner (CONTEXT.md "Freshness", ADR-0041) — the primary
 * surface, because this is where trust is spent.
 *
 * Every word it renders comes from the shared {@link FreshnessVerdict}: the
 * headline, the reason, which action is recommended, and which remain
 * available. The banner decides nothing itself, which is the point — the drift
 * dashboard reads the same verdict, so the two can no longer suggest different
 * repairs for the same Page. `tone` decides whether this is a warning with an
 * action or a muted note: ADR-0041's Fresh-with-Lag row is "still true, maybe
 * incomplete", which is information rather than a problem.
 *
 * The recommendation is advisory. The alternates render beside it, so a
 * threshold set badly in `policy.json` costs a poor suggestion, never a
 * blocked repair. The one exception is not a threshold: under a **Checkout
 * remedy** (ADR-0059) this checkout is older than the Page's evidence, or its
 * history does not reach it, so it cannot judge the Page. The banner then
 * offers no stamping action and no repair, and the verdict's reason names the
 * remedy; the reader's own pull or fetch clears it, so no Page is stranded.
 *
 * Fetch-then-confirm is the remedy no checkout move may clear, since missing
 * evidence may never have been on the trunk. Its stamping actions are a
 * human's (`humanOnly`), and the banner lists them as such, never as "also
 * available": one button opens the dialog that offers them and takes the
 * human's Missing-evidence confirmation, and a Broken Page keeps its repair
 * panel, whose Location stamp is confirmed the same way.
 */
export function DriftBanner({
  slug,
  drift,
  verdict,
  basis,
  trunk = null,
  identityError = null,
  stamps,
  onRegenerate,
  onOpenRef,
}: {
  slug: string;
  drift: DriftReport;
  verdict: FreshnessVerdict;
  /**
   * The Trunk basis Lag was counted on, `<ref>@<sha>` (ADR-0059); null
   * without one. Every Lag figure names it.
   */
  basis: string | null;
  /**
   * The trunk the Page's evidence is judged against, which a Missing-evidence
   * confirmation from the repair panel names; null without one.
   */
  trunk?: string | null;
  /**
   * The clone's one `code.root` configuration error (ADR-0059:27), naming
   * `CODEWIKI_TARGET` and the recorded root, which the verdict's reason words
   * only in general; null in the code repository this wiki documents.
   */
  identityError?: string | null;
  /**
   * The Page's generation and Revalidation stamps. The Anchor row names the
   * Freshness anchor they resolve to — the commit Lag counts from — so it
   * cannot disagree with the Lag row beside it (ADR-0041, 2026-09-22).
   */
  stamps: { generated_at_sha: string | null; verified_at_sha?: string | null };
  onRegenerate: () => void;
  onOpenRef: (ref: CitationRef) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const anchor = freshnessAnchor(stamps);
  const revalidated = anchor !== null && anchor === stamps.verified_at_sha;
  // Several banners can share a page (one per Page render is the norm, but the
  // reader mounts them per route), so the controlled id has to be per-instance.
  const detailsId = useId();
  const broken = drift.refs.filter((r) => r.status === "broken");
  const stale = drift.refs.filter((r) => r.status === "stale");
  // A Checkout-behind Reference reads status unknown but was never compared:
  // listed apart, so it cannot pass for one Drift compared and could not
  // decide (ADR-0059).
  const newer = drift.refs.filter((r) => r.notCompared);
  const unknown = drift.refs.filter((r) => r.status === "unknown" && !r.notCompared);
  const fresh = drift.refs.filter((r) => r.status === "fresh");
  const isBroken = drift.state === "broken";
  const muted = verdict.tone === "note" || verdict.tone === "none";
  // Under a remedy the verdict already recommends and offers nothing to
  // stamp with; the banner gates on the remedy too, so no stamping button can
  // ever sit beside a reason that says this checkout cannot write the Page.
  // Fetch-then-confirm's human-only actions are the one opening: this banner
  // is read by a person, who may confirm the missing evidence (ADR-0059).
  const remedy = verdict.remedy;
  const humanOnly = remedy === "fetch-then-confirm" ? verdict.humanOnly : [];
  const recommended =
    !remedy && verdict.recommended && verdict.recommended !== "investigate"
      ? RECOMMENDED_BUTTON[verdict.recommended]
      : null;
  // Refresh beside another recommendation only where the verdict says it can
  // run; under a remedy it offers none.
  const refreshAlternate = verdict.recommended !== "refresh" && mayRefresh(verdict);

  return (
    <div className={`mb-6 rounded-lg border px-4 py-3 text-sm ${TONE_CLASS[verdict.tone]}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-current/10">
          {isBroken ? (
            <Unlink className="size-4" />
          ) : muted ? (
            <Info className="size-4" />
          ) : (
            <AlertTriangle className="size-4" />
          )}
        </span>
        <p className="min-w-0 flex-1">
          <span className="font-medium">{verdict.headline}.</span>{" "}
          {verdict.reason}
        </p>
        {recommended && (
          // A note stays muted: its recommendation is an outline, not a call
          // to action (ADR-0041's "still true, maybe incomplete").
          <Button variant={muted ? "outline" : "default"} size="sm" onClick={onRegenerate}>
            <recommended.icon className="size-3" />
            {recommended.label}
          </Button>
        )}
        {refreshAlternate && (
          <Button variant={muted ? "ghost" : "outline"} size="sm" onClick={onRegenerate}>
            <RefreshCw className="size-3" />
            Refresh
          </Button>
        )}
        {humanOnly.length > 0 && (
          // One button for all of them: each would open the same dialog, which
          // offers every human-only action and takes the confirmation. It
          // names what is confirmed, not where to fetch: the reason beside it
          // and the refusal the dialog shows word the fetch for this clone.
          <Button variant="outline" size="sm" onClick={onRegenerate}>
            <ShieldCheck className="size-3" />
            Confirm missing evidence…
          </Button>
        )}
        <Button
          type="button"
          variant={verdict.recommended === "investigate" ? "default" : "ghost"}
          size="sm"
          // The chevron rotation is the only thing that said "expanded", which
          // is nothing at all to a screen reader.
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded((v) => !v)}
        >
          {isBroken ? "Investigate" : "Details"}
          <ChevronDown
            aria-hidden="true"
            className={`size-3 transition-transform ${expanded ? "rotate-180" : ""}`}
          />
        </Button>
      </div>
      {expanded && (
        <div id={detailsId} className="mt-3 space-y-4 border-t border-current/15 pt-3">
          {/* The tooltip ADR-0041 asks for, decomposed: this badge now carries
              several indicators at once, so the parts have to be readable. */}
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
            <dt className="font-semibold uppercase tracking-wider opacity-70">Drift</dt>
            <dd>{verdict.drift}</dd>
            <dt className="font-semibold uppercase tracking-wider opacity-70">Lag</dt>
            <dd>
              <LagValue lag={verdict.lag} basis={basis} underRemedy={remedy !== null} />
            </dd>
            <dt className="font-semibold uppercase tracking-wider opacity-70">Anchor</dt>
            <dd>
              {anchor === null ? (
                "none"
              ) : (
                <>
                  {revalidated ? "verified at " : "generated at "}
                  <span className="font-mono">{anchor}</span>
                </>
              )}
            </dd>
            <dt className="font-semibold uppercase tracking-wider opacity-70">Suggested</dt>
            <dd>
              {remedy === "fetch-then-confirm" && humanOnly.length > 0 ? (
                // Nothing is offered to an Unattended run or the Live endpoint,
                // yet a human may act: listed as theirs, after the main
                // checkout's fetch, never as "also available". Each of those
                // actions runs an Agent once the human confirms, so the line
                // names what is withheld, a write without that confirmation,
                // rather than every Agent.
                <>
                  {verdict.recommended && `${verdict.recommended}; `}
                  {REMEDY_NAME[remedy]}
                  <span className="opacity-70"> — no write without a human&apos;s confirmation</span>
                  <span className="mt-0.5 block">
                    {HUMAN_ONLY_AFTER_FETCH}: {humanOnly.join(", ")}
                  </span>
                </>
              ) : remedy ? (
                // Never "nothing": under a remedy something is asked of the
                // reader, just not of this Page. Named, not re-worded: the
                // reason above already ends with the remedy's instruction.
                <>
                  {verdict.recommended && `${verdict.recommended}; `}
                  {REMEDY_STEP[remedy]}
                  <span className="opacity-70"> — no write is offered until then</span>
                </>
              ) : (
                <>
                  {verdict.recommended ?? "nothing"}
                  {verdict.alternates.length > 0 && (
                    <span className="opacity-70">
                      {" "}
                      — {verdict.alternates.join(", ")} also available
                    </span>
                  )}
                </>
              )}
            </dd>
          </dl>
          {broken.length > 0 && (
            <RefGroup
              label="Broken"
              hint="the cited code no longer resolves — click to see where it last lived"
              dotClass={STATE_DOT.broken}
              refs={broken}
              onOpenRef={onOpenRef}
            />
          )}
          {stale.length > 0 && (
            <RefGroup
              label="Changed"
              hint={`still resolves, but the code moved or changed since ${revalidated ? "it was verified" : "generation"}`}
              dotClass={STATE_DOT.stale}
              refs={stale}
              onOpenRef={onOpenRef}
            />
          )}
          {newer.length > 0 && (
            <RefGroup
              label={CHECKOUT_BEHIND_LABEL}
              hint="not compared: this checkout's working tree predates their evidence"
              dotClass={CHECKOUT_BEHIND_DOT}
              refs={newer}
              onOpenRef={onOpenRef}
            />
          )}
          {unknown.length > 0 && (
            <RefGroup
              label="Unknown"
              hint="couldn't be checked against the current tree"
              dotClass={STATE_DOT.unknown}
              refs={unknown}
              onOpenRef={onOpenRef}
            />
          )}
          {fresh.length > 0 && (
            <p className="text-[11px] opacity-70">
              {fresh.length} other reference{fresh.length === 1 ? "" : "s"} still
              resolve{fresh.length === 1 ? "s" : ""} cleanly.
            </p>
          )}
          {verdict.wrongRepository && identityError && (
            <p className="text-[11px]">{identityError}</p>
          )}
          {/* Accepting a repair re-points an anchor, a write on this Page, and
              repair proposes nothing for a Checkout-behind Reference, so the
              panel waits for pull or fetch full history like every other
              write. Under fetch-then-confirm it stays: a person accepts a
              repair, and its refusal takes their confirmation. A clone that
              failed the code.root check has every write refused, and its
              broken citations may never have been this Page's code. */}
          {isBroken &&
            (verdict.wrongRepository ? (
              <p className="text-[11px] opacity-70">
                Repair is offered once CodeWiki reads the code repository this wiki documents.
              </p>
            ) : remedy && remedy !== "fetch-then-confirm" ? (
              <p className="text-[11px] opacity-70">
                Repair is offered once this checkout can judge the Page.
              </p>
            ) : (
              <RepairPanel slug={slug} trunk={trunk} />
            ))}
        </div>
      )}
    </div>
  );
}

/**
 * Lag for the Details grid. A known Lag names the Trunk basis it was counted
 * on, since every figure carries `<ref>@<sha>` (ADR-0059). An unknown one says
 * why in Lag's own words: the verdict's reason quotes them only when Lag
 * decided the recommendation, and "Lag unknown" alone gives the reader
 * nothing to act on. Under a Checkout remedy those words never ask for a
 * Revalidation or regeneration (`describeLag`): the row sits under a
 * Suggested line that offers no write until the remedy is done.
 */
function LagValue({
  lag,
  basis,
  underRemedy,
}: {
  lag: PageLag;
  basis: string | null;
  underRemedy: boolean;
}) {
  if (lag.kind === "unknown") return <>{describeLag(lag, { underRemedy })}</>;
  return (
    <>
      {formatLag(lag)}
      {basis && (
        <span className="opacity-70">
          , counted at <span className="font-mono">{basis}</span>
        </span>
      )}
    </>
  );
}

/**
 * One status bucket inside the expanded drift banner. The header carries the
 * count and a plain-English meaning so the rows below don't have to repeat it;
 * each row opens the cited source.
 */
function RefGroup({
  label,
  hint,
  dotClass,
  refs,
  onOpenRef,
}: {
  label: string;
  hint: string;
  dotClass: string;
  refs: RefDrift[];
  onOpenRef: (ref: CitationRef) => void;
}) {
  return (
    <div>
      <p className="flex flex-wrap items-baseline gap-x-1.5 text-[11px] font-semibold uppercase tracking-wider">
        <span className={`size-1.5 self-center rounded-full ${dotClass}`} />
        {label}
        <span className="opacity-60">· {refs.length}</span>
        <span className="font-normal normal-case tracking-normal opacity-70">
          — {hint}
        </span>
      </p>
      <ul className="mt-1.5 space-y-1 pl-3">
        {refs.map((r, i) => (
          <li key={i}>
            <button
              onClick={() => onOpenRef(refToCitation(r.ref))}
              className="block max-w-full truncate text-left font-mono text-xs hover:underline"
              title={`Open source · ${referenceDisplayLabel(r.ref)}`}
            >
              {referenceDisplayLabel(r.ref)}
            </button>
            <p className="text-[11px] opacity-75">{r.reason}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A drift **Reference** as the citation-modal's open target. */
function refToCitation(ref: Reference): CitationRef {
  if (ref.kind === "symbol") return { path: ref.path, symbol: ref.symbol };
  if (ref.kind === "lines") return { path: ref.path, lines: ref.lines };
  return { path: ref.path };
}
