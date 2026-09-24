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
} from "lucide-react";
import type { CitationRef } from "@/components/mdx";
import type { DriftReport, RefDrift } from "@/lib/drift";
import type { Reference } from "@/lib/wiki/schema";
import type { FreshnessVerdict, RepairAction } from "@/lib/wiki/freshness-verdict";
import { formatLag, freshnessAnchor } from "@/lib/wiki/lag";
import { Button } from "@/components/ui/button";
import { STATE_DOT, refLabel } from "./vocab";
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
  refresh: { label: "Refresh", icon: RefreshCw },
  regenerate: { label: "Regenerate…", icon: RotateCcw },
  revalidate: { label: "Revalidate…", icon: FileCheck2 },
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
 * blocked repair.
 */
export function DriftBanner({
  slug,
  drift,
  verdict,
  stamps,
  onRegenerate,
  onOpenRef,
}: {
  slug: string;
  drift: DriftReport;
  verdict: FreshnessVerdict;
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
  const unknown = drift.refs.filter((r) => r.status === "unknown");
  const fresh = drift.refs.filter((r) => r.status === "fresh");
  const isBroken = drift.state === "broken";
  const muted = verdict.tone === "note" || verdict.tone === "none";
  const recommended =
    verdict.recommended && verdict.recommended !== "investigate"
      ? RECOMMENDED_BUTTON[verdict.recommended]
      : null;
  // Refresh as an alternate only with evidence to send it: a Refresh Agent is
  // shown only the Stale References, and without one it would be paid to
  // answer "unchanged" beside a reason that says Refresh cannot help.
  const refreshAlternate =
    verdict.recommended !== "refresh" &&
    verdict.alternates.includes("refresh") &&
    stale.length > 0;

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
            <dd>{formatLag(verdict.lag)}</dd>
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
              {verdict.recommended ?? "nothing"}
              {verdict.alternates.length > 0 && (
                <span className="opacity-70">
                  {" "}
                  — {verdict.alternates.join(", ")} also available
                </span>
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
          {isBroken && <RepairPanel slug={slug} />}
        </div>
      )}
    </div>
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
              title={`Open source · ${refLabel(r.ref)}`}
            >
              {refLabel(r.ref)}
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
