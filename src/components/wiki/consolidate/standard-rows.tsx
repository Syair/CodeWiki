"use client";

/**
 * The reviewable body of Standard Consolidation: the accumulation status bar,
 * the merge and re-parent lists, and the row annotations a reviewer has to
 * notice before approving — the judge's endorsement or objection, and the
 * shelf transition a move would cause.
 *
 * Pure presentation. Selection, transport, and the judge run in the workflow
 * shell; nothing here knows how a row becomes a write.
 */

import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Combine,
  FolderTree,
  GitMerge,
  Workflow,
} from "lucide-react";
import type { ConsolidationStatus, MergeStateCharts } from "@/lib/wiki/consolidation/consolidate";
import type { CandidateVerdict } from "@/lib/wiki/consolidation/consolidate-judge";
import { percent as pct } from "@/lib/format";
import { mergeKey, reparentKey, type Data } from "./standard-proposal";
import { actionButtonVariants } from "@/components/ui/button";

function StatusBar({ status }: { status: ConsolidationStatus }) {
  return (
    <div className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border border-border bg-muted/20 px-4 py-2.5 text-xs">
      <span>
        <span className="font-medium">{status.currentCount}</span>{" "}
        <span className="text-muted-foreground">pages</span>
      </span>
      <span>
        <span className="font-medium">{status.sinceCount}</span>{" "}
        <span className="text-muted-foreground">
          added since last consolidation{status.baseline === null ? " (no baseline yet)" : ""}
        </span>
      </span>
      <span
        className={`ml-auto rounded-full px-2 py-0.5 font-medium ${
          status.due
            ? "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-100"
            : "bg-muted text-muted-foreground"
        }`}
      >
        {status.due ? "Consolidation due" : "Not due"}
      </span>
    </div>
  );
}

export function LoadedView({
  data,
  selected,
  verdicts,
  judgeBar,
  onToggle,
  onApply,
  onDismiss,
}: {
  data: Data;
  selected: Set<string>;
  verdicts: Map<string, CandidateVerdict> | null;
  judgeBar: React.ReactNode;
  onToggle: (key: string) => void;
  onApply: () => void;
  onDismiss: () => void;
}) {
  const { merges, reparents } = data.proposal;
  const empty = merges.length === 0 && reparents.length === 0;
  const selectedCount =
    merges.filter((m) => selected.has(mergeKey(m))).length +
    reparents.filter((r) => selected.has(reparentKey(r))).length;

  return (
    <>
      <StatusBar status={data.status} />

      {!empty && judgeBar}

      {empty ? (
        <div className="rounded-md border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
          Nothing to consolidate right now — no duplicate pages or content pages with
          a suitable parent were found.
        </div>
      ) : (
        <div className="space-y-6">
          {merges.length > 0 && (
            <section>
              <h2 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                <GitMerge className="size-3.5" /> Merge ({merges.length})
              </h2>
              <ul className="space-y-2">
                {merges.map((m) => {
                  const key = mergeKey(m);
                  const verdict = verdicts?.get(key) ?? null;
                  return (
                    <li key={key}>
                      <Row checked={selected.has(key)} onToggle={() => onToggle(key)} score={m.score}>
                        <span className="font-medium">{m.dissolve.title}</span>
                        <ArrowRight className="mx-1 inline size-3 text-muted-foreground" />
                        <span className="font-medium">{m.keep.title}</span>
                        <span className="ml-1 text-muted-foreground">
                          · {m.sharedRefs.length} shared reference
                          {m.sharedRefs.length === 1 ? "" : "s"}
                        </span>
                        {verdict?.verdict === "endorse" && <EndorsedMark />}
                        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                          {m.keep.purpose}
                        </span>
                        {m.crossCategory && m.dissolveCategory && m.keepCategory && (
                          <CategoryTransition
                            from={m.dissolveCategory.title}
                            to={m.keepCategory.title}
                            verb="Folds content out of"
                          />
                        )}
                        {m.stateCharts && <MergeStateChartsNote charts={m.stateCharts} />}
                        {verdict?.verdict === "flag" && <FlagNote reason={verdict.reason} />}
                      </Row>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {reparents.length > 0 && (
            <section>
              <h2 className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                <FolderTree className="size-3.5" /> Re-parent ({reparents.length})
              </h2>
              {reparents.some((r) => r.currentParent !== null) && (
                <p className="mb-2 text-xs text-muted-foreground">
                  Existing-parent moves show the current and proposed parent. They
                  are surfaced only when the proposed parent has materially better
                  reference coverage.
                </p>
              )}
              {reparents.some((r) => !r.confident) && (
                <p className="mb-2 text-xs text-muted-foreground">
                  Checked rows are high-confidence matches. Unchecked rows are
                  weaker suggestions ranked by overlap — review and tick the
                  ones that belong before applying.
                </p>
              )}
              <ul className="space-y-2">
                {reparents.map((r) => {
                  const key = reparentKey(r);
                  const verdict = verdicts?.get(key) ?? null;
                  return (
                    <li key={key}>
                      <Row checked={selected.has(key)} onToggle={() => onToggle(key)} score={r.score}>
                        <span className="font-medium">{r.page.title}</span>{" "}
                        {r.currentParent ? (
                          <>
                            <span className="text-muted-foreground">from</span>{" "}
                            <span className="font-medium">{r.currentParent.title}</span>
                            <ArrowRight className="mx-1 inline size-3 text-muted-foreground" />
                            <span className="font-medium">{r.newParent.title}</span>
                            <span className="ml-1 text-muted-foreground">
                              · {pct(r.improvement)} better fit
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="text-muted-foreground">under</span>{" "}
                            <span className="font-medium">{r.newParent.title}</span>
                          </>
                        )}
                        {!r.confident && (
                          <span className="ml-1 text-muted-foreground">· suggested</span>
                        )}
                        {verdict?.verdict === "endorse" && <EndorsedMark />}
                        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                          {r.newParent.purpose}
                        </span>
                        {r.categoryChanged && r.currentCategory && r.newCategory && (
                          <CategoryTransition
                            from={r.currentCategory.title}
                            to={r.newCategory.title}
                            verb="Moves out of"
                          />
                        )}
                        {verdict?.verdict === "flag" && <FlagNote reason={verdict.reason} />}
                      </Row>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          <div className="flex items-center justify-between border-t border-border pt-4">
            <button
              onClick={onDismiss}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              Dismiss — mark consolidated
            </button>
            <button
              onClick={onApply}
              disabled={selectedCount === 0}
              className={actionButtonVariants()}
            >
              <Combine className="size-3.5" />
              Apply {selectedCount} selected
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function Row({
  checked,
  onToggle,
  score,
  children,
}: {
  checked: boolean;
  onToggle: () => void;
  score: number;
  children: React.ReactNode;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-md border border-border px-3 py-2.5 text-sm transition-colors hover:bg-muted/40">
      <input
        type="checkbox"
        checked={checked}
        onChange={onToggle}
        className="mt-0.5 size-4 shrink-0 accent-primary"
      />
      <span className="min-w-0 flex-1">{children}</span>
      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
        {pct(score)}
      </span>
    </label>
  );
}

/** Subtle inline check on a row the judge endorsed. */
function EndorsedMark() {
  return (
    <CheckCircle2
      className="ml-1.5 inline size-3 text-emerald-600 dark:text-emerald-400"
      aria-label="Endorsed by the Agent"
    />
  );
}

/**
 * The shelf-transition warning: a move (or merge) that changes which Category
 * a page's content lives under is the change a reviewer most needs to notice,
 * so it renders as its own amber line, not a suffix on the fit percentage.
 */
function CategoryTransition({ from, to, verb }: { from: string; to: string; verb: string }) {
  return (
    <span className="mt-1 flex items-center gap-1 text-xs font-medium text-amber-700 dark:text-amber-400">
      <FolderTree className="size-3 shrink-0" aria-hidden="true" />
      {verb} <span className="font-semibold">{from}</span>
      <ArrowRight className="size-3 shrink-0" aria-hidden="true" />
      <span className="font-semibold">{to}</span>
    </span>
  );
}

/** The judge's objection on a flagged row — the reason it was un-checked. */
function FlagNote({ reason }: { reason?: string }) {
  return (
    <span className="mt-1 flex items-start gap-1 text-xs font-medium text-amber-700 dark:text-amber-400">
      <AlertCircle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
      <span>Review flagged: {reason ?? "no reason given"}</span>
    </span>
  );
}

/**
 * The State charts a merge moves into the kept Page, and the Features that
 * link each, since a Feature's link follows the chart to its new Page; or why
 * the merge cannot move them, which is the refusal applying it would answer.
 */
function MergeStateChartsNote({ charts }: { charts: MergeStateCharts }) {
  if (charts.blocked) {
    return (
      <span data-merge-state-charts="blocked" className="mt-1 flex items-start gap-1 text-xs font-medium text-amber-700 dark:text-amber-400">
        <AlertCircle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
        <span>Applying this merge would be refused: {charts.blocked}</span>
      </span>
    );
  }
  return (
    <span data-merge-state-charts="moves" className="mt-1 block text-xs text-muted-foreground">
      {charts.charts.map((chart) => (
        <span key={chart.chartId} className="flex items-start gap-1">
          <Workflow className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
          <span>
            Moves the State chart <span className="font-medium text-foreground">{chart.task}</span> into the kept Page
            {chart.linkedBy.length > 0 && (
              <>
                {" "}· linked by {chart.linkedBy.join(", ")}
              </>
            )}
          </span>
        </span>
      ))}
    </span>
  );
}
